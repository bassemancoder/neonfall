import { RateLimiter, type RateLimitOptions } from '../../rateLimit';
import type { BoardKey, ScoreMetadata, ScoreRecord, ScoreStore, ScoreWriteResult } from './ScoreStore';
import type { StoreObserver } from '../../performance';
import { errorFields, log } from '../../log';
import { traffic } from '../../traffic';

export interface StoreLimits {
  maxConcurrent: number;
  reads: Pick<RateLimitOptions, 'capacity' | 'refillMs'>;
  writes: Pick<RateLimitOptions, 'capacity' | 'refillMs'>;
  now: () => number;
  observe?: StoreObserver;
}

export class LimitedScoreStore implements ScoreStore {
  private readonly store: ScoreStore;
  private readonly budget: ScoreStoreBudget;

  constructor(store: ScoreStore, limits: StoreLimits | ScoreStoreBudget) {
    this.store = store;
    this.budget = limits instanceof ScoreStoreBudget ? limits : new ScoreStoreBudget(limits);
  }

  top(board: BoardKey): Promise<ScoreMetadata[]> {
    return this.budget.run('read', () => this.store.top(board), 'scores.top');
  }

  leader(board: BoardKey, replayId: string): Promise<ScoreRecord | null> {
    return this.budget.run('read', () => this.store.leader(board, replayId), 'scores.leader');
  }

  put(board: BoardKey, entry: ScoreRecord): Promise<ScoreWriteResult> {
    return this.budget.run('write', () => this.store.put(board, entry), 'scores.put');
  }

  deleteOwner(playerId: string): Promise<number> {
    return this.budget.run('write', () => this.store.deleteOwner(playerId), 'scores.deleteOwner');
  }
}

export class ScoreStoreBudget {
  private readonly maxConcurrent: number;
  private readonly reads: RateLimiter;
  private readonly writes: RateLimiter;
  private active = 0;
  private readonly observe: StoreObserver | undefined;

  constructor(limits: StoreLimits) {
    this.maxConcurrent = limits.maxConcurrent;
    this.observe = limits.observe;
    this.reads = new RateLimiter({ ...limits.reads, now: limits.now });
    this.writes = new RateLimiter({ ...limits.writes, now: limits.now });
  }

  async run<Result>(operation: 'read' | 'write', task: () => Promise<Result>, name: string = operation): Promise<Result> {
    const limiter = operation === 'read' ? this.reads : this.writes;
    if (this.active >= this.maxConcurrent || !limiter.take('all')) {
      this.observe?.(operation, 'busy', 0);
      traffic.add(`store busy ${name}`);
      throw new Error('Leaderboard store busy');
    }

    const startedAt = this.observe ? performance.now() : 0;
    let status: 'ok' | 'error' = 'error';
    this.active++;
    try {
      const result = await task();
      status = 'ok';
      return result;
    } catch (error) {
      log.warn('storeOperationFailed', { operation: name, ...errorFields(error) });
      throw error;
    } finally {
      this.active--;
      this.observe?.(operation, status, performance.now() - startedAt);
    }
  }
}