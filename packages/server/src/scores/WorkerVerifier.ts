import { Worker, type WorkerOptions } from 'node:worker_threads';
import type { MatchConfig } from '@neonfall/core/game';
import type { RunVerifier, VerifiedInput, VerifyResult } from './verify';

export interface VerifyWorkerRequest extends VerifiedInput {
  id: number;
  config: MatchConfig;
  requireFinished: boolean;
  budgetMs: number;
}

export type VerifyWorkerReply = { id: number; result: VerifyResult } | { id: number; error: string };

/** The subset of a worker this verifier uses, so tests can substitute one. */
export interface VerifyWorkerHandle {
  postMessage(message: VerifyWorkerRequest): void;
  on(event: 'message', listener: (message: VerifyWorkerReply) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
  unref(): void;
}

export interface WorkerVerifierOptions {
  entry: string | URL;
  /** CPU-time budget the worker charges a run of this length. */
  budgetMs: (totalTicks: number) => number;
  /**
   * Wall-clock ceiling as a multiple of the CPU budget. A starved shard's wall clock runs several times
   * ahead of the replay's CPU work, so only a worker far past this is presumed stuck and replaced.
   */
  wallFactor?: number;
  /** Extra wall time past `budget x wallFactor` before the worker is presumed stuck. */
  graceMs?: number;
  /** A short replay the worker repeats to stay compiled and resident; omitted means no warm-up. */
  warmUp?: () => WarmUpRun;
  /** How often an idle worker repeats the warm-up replay. */
  keepWarmMs?: number;
  workerOptions?: WorkerOptions;
  createWorker?: (entry: string | URL, options: WorkerOptions) => VerifyWorkerHandle;
}

export interface WarmUpRun extends VerifiedInput {
  config: MatchConfig;
}

export class VerifierCrashed extends Error {
  constructor(reason: string) {
    super(`Score verifier stopped: ${reason}`);
    this.name = 'VerifierCrashed';
  }
}

interface PendingJob {
  resolve: (result: VerifyResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Replays runs in one long-lived worker thread. The `VerificationQueue` in front of it still
 * admits one job at a time; the worker only moves that work off the event loop that serves rooms.
 * `start()` boots and warms the worker ahead of the first upload, and an idle worker repeats a tiny
 * replay so a swapping shard does not page its code and heap out between uploads.
 */
export class WorkerVerifier implements RunVerifier {
  private readonly options: WorkerVerifierOptions;
  private worker: VerifyWorkerHandle | null = null;
  private readonly pending = new Map<number, PendingJob>();
  private nextId = 0;
  private disposed = false;
  private keepWarm: ReturnType<typeof setInterval> | null = null;
  private warmUpRun: WarmUpRun | null = null;

  constructor(options: WorkerVerifierOptions) {
    this.options = options;
  }

  /** Boots the worker now, warms it once and keeps it warm while idle. */
  start(): void {
    if (this.disposed || this.keepWarm) return;
    this.warmUpNow();
    const every = this.options.keepWarmMs;
    if (every && this.options.warmUp) {
      this.keepWarm = setInterval(() => this.warmUpNow(), every);
      this.keepWarm.unref();
    }
  }

  verify(config: MatchConfig, submission: VerifiedInput, requireFinished: boolean): Promise<VerifyResult> {
    if (this.disposed) return Promise.reject(new VerifierCrashed('disposed'));
    const budgetMs = this.options.budgetMs(submission.totalTicks);
    const id = ++this.nextId;
    let worker: VerifyWorkerHandle;
    try {
      worker = this.ensureWorker();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new VerifierCrashed('start failed'));
    }
    return new Promise<VerifyResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        // The worker checks its own CPU deadline; missing the wall ceiling means it is stuck.
        this.pending.delete(id);
        resolve({ ok: false, code: 'SCORE_VERIFY_TIMEOUT' });
        this.replaceWorker('stuck');
      }, budgetMs * (this.options.wallFactor ?? 1) + (this.options.graceMs ?? 5_000));
      this.pending.set(id, { resolve, reject, timer });
      worker.postMessage({ id, config, frames: submission.frames, totalTicks: submission.totalTicks, requireFinished, budgetMs });
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.keepWarm) clearInterval(this.keepWarm);
    this.keepWarm = null;
    this.failAll('disposed');
    const worker = this.worker;
    this.worker = null;
    await worker?.terminate();
  }

  /** Warm-up replies have no pending entry, so they settle nothing; a busy worker needs no warming. */
  private warmUpNow(): void {
    if (this.disposed || !this.options.warmUp || this.pending.size > 0) return;
    try {
      const worker = this.ensureWorker();
      this.warmUpRun ??= this.options.warmUp();
      const run = this.warmUpRun;
      worker.postMessage({
        id: ++this.nextId, config: run.config, frames: run.frames, totalTicks: run.totalTicks,
        requireFinished: false, budgetMs: this.options.budgetMs(run.totalTicks),
      });
    } catch {
      // A failed warm-up start leaves the next real job to start the worker and report its failure.
    }
  }

  private ensureWorker(): VerifyWorkerHandle {
    if (this.worker) return this.worker;
    const options: WorkerOptions = { ...this.options.workerOptions };
    const worker = (this.options.createWorker ?? ((entry, workerOptions) => new Worker(entry, workerOptions)))(
      this.options.entry, options,
    );
    worker.unref();
    worker.on('message', (message) => {
      // A replaced worker's late reply must never settle a job sent to its successor.
      if (this.worker !== worker) return;
      const job = this.pending.get(message.id);
      if (!job) return;
      this.pending.delete(message.id);
      clearTimeout(job.timer);
      if ('result' in message) job.resolve(message.result);
      else job.reject(new VerifierCrashed(message.error));
    });
    worker.on('error', (error) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.failAll(error.name);
    });
    worker.on('exit', (code) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.failAll(`exit ${code}`);
    });
    this.worker = worker;
    return worker;
  }

  private replaceWorker(reason: string): void {
    const worker = this.worker;
    this.worker = null;
    this.failAll(reason);
    void worker?.terminate().catch(() => undefined);
  }

  private failAll(reason: string): void {
    for (const [id, job] of this.pending) {
      this.pending.delete(id);
      clearTimeout(job.timer);
      job.reject(new VerifierCrashed(reason));
    }
  }
}
