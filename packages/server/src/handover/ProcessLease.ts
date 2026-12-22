import { randomBytes } from 'node:crypto';
import { HandoverConflict, type HandoverStore } from './store';
import { errorFields, log } from '../log';
import { COSMOS_ATTEMPT_MS } from '../cosmosRetry';

/** Long enough for six 5-second renewal attempts after the 10-second renewal point. */
export const PROCESS_LEASE_MS = 45_000;
export const PROCESS_LEASE_WAIT_MS = 46_000;
export const PROCESS_LEASE_RENEW_MS = 10_000;
export const PROCESS_LEASE_POLL_MS = 5000;
export const PROCESS_LEASE_ATTEMPTS = 6;
const RETRY_PAUSE_MS = 250;

/**
 * `released` is written by a process giving its lease up on shutdown, after it has fenced itself, so
 * the next process of the same instance claims at once instead of waiting out the lease.
 */
type LeaseValue = { version: number; processId: string; released?: boolean };

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ProcessLease {
  private readonly store: HandoverStore;
  private readonly partition: string;
  private readonly id: string;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly processId = randomBytes(24).toString('hex');
  private etag: string | undefined;
  private deadline = 0;
  private renewAt = 0;
  private observation: { etag: string; at: number } | undefined;
  private pending: Promise<boolean> | undefined;
  private stopped = false;
  /** Start of the earliest write whose outcome is unknown: a timeout may still have landed it. */
  private uncertainSince: number | undefined;

  constructor(store: HandoverStore, partition: string, instance: string, now: () => number, sleep = defaultSleep) {
    this.store = store;
    this.partition = partition;
    this.id = `process:${instance}`;
    this.now = now;
    this.sleep = sleep;
  }

  get valid(): boolean {
    if (this.etag !== undefined && this.now() >= this.deadline) this.stopped = true;
    return !this.stopped && this.etag !== undefined;
  }

  get lost(): boolean {
    void this.valid;
    return this.stopped;
  }

  stop(): void {
    this.stopped = true;
  }

  /**
   * Gives the lease up on shutdown. The process is fenced first, so it can never act after a successor
   * claims; the conditional write then marks the record released. Any failure (a renewal that landed in
   * between, a store error) only means the next process waits out the lease as before.
   */
  async release(): Promise<boolean> {
    while (this.pending) await this.pending;
    if (!this.valid) {
      this.stop();
      return false;
    }
    const etag = this.etag!;
    this.stop();
    try {
      await this.store.replace({
        id: this.id, leaderboardId: this.partition,
        value: { version: 1, processId: this.processId, released: true },
      }, etag);
      log.info('processLeaseReleased', { partition: this.partition });
      return true;
    } catch (error) {
      log.warn('processLeaseReleaseFailed', { partition: this.partition, ...errorFields(error) });
      return false;
    }
  }

  maintain(allowCreate = true): Promise<boolean> {
    if (this.pending) return this.pending;
    this.pending = this.maintainOnce(allowCreate).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async maintainOnce(allowCreate: boolean): Promise<boolean> {
    if (this.lost) return false;
    if (this.valid && this.now() < this.renewAt) return true;
    const renewing = this.etag !== undefined;
    let startedAt = this.now();
    const previousDeadline = this.deadline;
    const record = {
      id: this.id, leaderboardId: this.partition,
      value: { version: 1, processId: this.processId },
    };
    try {
      let etag: string;
      if (renewing) {
        ({ etag, startedAt } = await this.renew(record, previousDeadline));
      } else {
        const current = await this.store.read<LeaseValue>(this.partition, this.id);
        if (this.stopped) return false;
        if (current) {
          if (!current._etag) throw new Error('Process lease has no ETag.');
          if (current.value?.version !== 1 || typeof current.value.processId !== 'string' ||
            !/^[a-f0-9]{48}$/.test(current.value.processId) ||
            (current.value.released !== undefined && current.value.released !== true)) return false;
          if (current.value.processId === this.processId && this.uncertainSince !== undefined) {
            // An earlier acquisition timed out but landed; it cannot have landed before that attempt began.
            etag = current._etag;
            startedAt = this.uncertainSince;
          } else if (current.value.released === true) {
            // The holder fenced itself before releasing; the ETag still lets only one competing restart win.
            etag = await this.write(() => this.store.replace(record, current._etag!));
          } else {
            if (this.observation?.etag !== current._etag) {
              this.observation = { etag: current._etag, at: this.now() };
              return false;
            }
            if (this.now() - this.observation.at < PROCESS_LEASE_WAIT_MS) return false;
            etag = await this.write(() => this.store.replace(record, current._etag!));
          }
        } else {
          if (!allowCreate) return false;
          etag = await this.write(() => this.store.create(record));
        }
      }
      this.uncertainSince = undefined;
      if (this.stopped || this.now() >= startedAt + PROCESS_LEASE_MS ||
          (renewing && this.now() >= previousDeadline)) {
        if (!this.stopped) log.error('processLeaseExpired', { renewing, elapsedMs: Math.round(this.now() - startedAt) });
        this.stop();
        return false;
      }
      if (!renewing) log.info('processLeaseAcquired', { partition: this.partition });
      this.etag = etag;
      this.deadline = startedAt + PROCESS_LEASE_MS;
      this.renewAt = startedAt + PROCESS_LEASE_RENEW_MS;
      return true;
    } catch (error) {
      if (error instanceof HandoverConflict) {
        if (renewing) {
          log.error('processLeaseConflict', { partition: this.partition });
          this.stop();
        } else this.observation = undefined;
      } else log.warn('processLeaseFailed', { renewing, ...errorFields(error) });
      this.renewAt = this.now() + 1000;
      return this.valid;
    }
  }

  /** Remembers when a write went unanswered, since it may still have been applied. */
  private async write(operation: () => Promise<string>): Promise<string> {
    const startedAt = this.now();
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof HandoverConflict)) this.uncertainSince ??= startedAt;
      throw error;
    }
  }

  /**
   * Renews with up to six attempts while another can still finish before the lease ends. Each store call
   * gives up after 5 seconds, so one stalled request no longer holds the renewal past the lease.
   */
  private async renew(record: { id: string; leaderboardId: string; value: LeaseValue }, deadline: number):
    Promise<{ etag: string; startedAt: number }> {
    for (let attempt = 1; ; attempt++) {
      const startedAt = this.now();
      try {
        return { etag: await this.store.replace(record, this.etag!), startedAt };
      } catch (error) {
        if (error instanceof HandoverConflict) {
          const landed = this.uncertainSince === undefined ? null : await this.ownWrite();
          if (landed) return { etag: landed, startedAt: this.uncertainSince! };
          throw error;
        }
        this.uncertainSince ??= startedAt;
        if (this.stopped || attempt >= PROCESS_LEASE_ATTEMPTS ||
          this.now() + RETRY_PAUSE_MS + COSMOS_ATTEMPT_MS >= deadline) throw error;
        log.warn('processLeaseRetry', { attempt, ...errorFields(error) });
        await this.sleep(RETRY_PAUSE_MS);
      }
    }
  }

  /** After a conflict that follows an unanswered write: the record still naming this process means that write landed. */
  private async ownWrite(): Promise<string | null> {
    const current = await this.store.read<LeaseValue>(this.partition, this.id);
    if (!current?._etag || current.value?.processId !== this.processId) return null;
    log.info('processLeaseWriteLanded', { partition: this.partition });
    return current._etag;
  }
}