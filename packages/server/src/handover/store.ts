import type { Container } from '@azure/cosmos';
import { cosmosAttempt, retryCosmos, type CosmosCallOptions } from '../cosmosRetry';

export interface HandoverRecord<T = unknown> {
  id: string;
  leaderboardId: string;
  value: T;
  expiresAt?: number;
  ttl?: number;
  _etag?: string;
}

export interface HandoverStore {
  read<T>(partition: string, id: string): Promise<HandoverRecord<T> | null>;
  create<T>(record: HandoverRecord<T>): Promise<string>;
  replace<T>(record: HandoverRecord<T>, etag: string): Promise<string>;
}

export class HandoverConflict extends Error {
  constructor() {
    super('Handover record changed concurrently.');
    this.name = 'HandoverConflict';
  }
}

/** A per-process store for local development and deterministic state-machine tests. */
export class MemoryHandoverStore implements HandoverStore {
  private readonly records = new Map<string, HandoverRecord>();
  private nextEtag = 1;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async read<T>(partition: string, id: string): Promise<HandoverRecord<T> | null> {
    const key = this.key(partition, id);
    const record = this.records.get(key);
    if (!record || (record.expiresAt !== undefined && record.expiresAt <= this.now())) {
      this.records.delete(key);
      return null;
    }
    return cloneRecord(record) as HandoverRecord<T>;
  }

  async create<T>(record: HandoverRecord<T>): Promise<string> {
    const key = this.key(record.leaderboardId, record.id);
    const current = this.records.get(key);
    if (current && (current.expiresAt === undefined || current.expiresAt > this.now())) throw new HandoverConflict();
    const stored = this.withEtag(record);
    this.records.set(key, stored);
    return stored._etag!;
  }

  async replace<T>(record: HandoverRecord<T>, etag: string): Promise<string> {
    const key = this.key(record.leaderboardId, record.id);
    const current = this.records.get(key);
    if (!current || current._etag !== etag ||
        (current.expiresAt !== undefined && current.expiresAt <= this.now())) throw new HandoverConflict();
    const stored = this.withEtag(record);
    this.records.set(key, stored);
    return stored._etag!;
  }

  private withEtag<T>(record: HandoverRecord<T>): HandoverRecord {
    return { ...cloneRecord(record), _etag: String(this.nextEtag++) };
  }

  private key(partition: string, id: string): string {
    return `${partition}\n${id}`;
  }
}

export interface HandoverCosmosItemResponse<T> {
  resource?: T;
}

export interface HandoverCosmosContainer {
  read(options?: CosmosCallOptions): Promise<{ resource?: { defaultTtl?: number } }>;
  item(id: string, partition: string): {
    read<T>(options?: CosmosCallOptions): Promise<HandoverCosmosItemResponse<T>>;
    replace<T>(record: T, options: { accessCondition: { type: 'IfMatch'; condition: string }; abortSignal?: AbortSignal }): Promise<HandoverCosmosItemResponse<T>>;
  };
  items: {
    create<T>(record: T, options?: CosmosCallOptions): Promise<HandoverCosmosItemResponse<T>>;
  };
}

/** Uses the existing scores container but never its ranking store, budgets, or trim path. */
export class CosmosHandoverStore implements HandoverStore {
  private readonly container: HandoverCosmosContainer;
  private readonly now: () => number;
  private ready: Promise<void> | null = null;

  constructor(container: Container | HandoverCosmosContainer, now: () => number = Date.now) {
    this.container = container as HandoverCosmosContainer;
    this.now = now;
  }

  async read<T>(partition: string, id: string): Promise<HandoverRecord<T> | null> {
    await this.requireReady();
    try {
      const record = (await retryCosmos((options) => this.container.item(id, partition).read<HandoverRecord<T>>(options),
        { label: 'handover.read' })).resource;
      if (!record || record.leaderboardId !== partition || record.id !== id ||
          (record.expiresAt !== undefined && record.expiresAt <= this.now())) return null;
      return record;
    } catch (error) {
      if (statusCode(error) === 404) return null;
      throw error;
    }
  }

  async create<T>(record: HandoverRecord<T>): Promise<string> {
    await this.requireReady();
    try {
      const document = this.withTtl(record);
      const result = await cosmosAttempt((options) => this.container.items.create(document, options));
      return etagOf(result.resource);
    } catch (error) {
      if (Number(statusCode(error)) === 409) throw new HandoverConflict();
      throw error;
    }
  }

  async replace<T>(record: HandoverRecord<T>, etag: string): Promise<string> {
    await this.requireReady();
    try {
      const document = this.withTtl(record);
      const result = await cosmosAttempt((options) => this.container.item(record.id, record.leaderboardId).replace(
        document, { accessCondition: { type: 'IfMatch', condition: etag }, ...options },
      ));
      return etagOf(result.resource);
    } catch (error) {
      if ([404, 412].includes(Number(statusCode(error)))) throw new HandoverConflict();
      throw error;
    }
  }

  private requireReady(): Promise<void> {
    this.ready ??= retryCosmos((options) => this.container.read(options), { label: 'handover.container' }).then(({ resource }) => {
      if (resource?.defaultTtl !== -1) throw new Error('Handover requires item TTL on the existing container.');
    }).catch((error: unknown) => { this.ready = null; throw error; });
    return this.ready;
  }

  private withTtl<T>(record: HandoverRecord<T>): HandoverRecord<T> {
    const { ttl: _oldTtl, ...withoutTtl } = record;
    if (record.expiresAt === undefined) return withoutTtl;
    const seconds = Math.ceil((record.expiresAt - this.now()) / 1000);
    if (!Number.isSafeInteger(record.expiresAt) || seconds <= 0 || seconds > 3600) {
      throw new Error('Handover checkpoint must expire within one hour.');
    }
    return { ...withoutTtl, ttl: seconds };
  }
}

function cloneRecord(record: HandoverRecord): HandoverRecord {
  return JSON.parse(JSON.stringify(record)) as HandoverRecord;
}

function statusCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

function etagOf(record: HandoverRecord | undefined): string {
  if (!record || typeof record._etag !== 'string' || record._etag.length === 0) {
    throw new Error('Missing handover record version.');
  }
  return record._etag;
}