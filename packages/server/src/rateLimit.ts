export interface RateLimitOptions {
  /** Requests allowed in a burst. */
  capacity: number;
  /** How long one token takes to come back. */
  refillMs: number;
  now: () => number;
  maxKeys?: number;
}

interface Bucket {
  tokens: number;
  updated: number;
}

/**
 * A token bucket per caller. Cheap enough to sit in front of everything else, which is
 * the point: it turns away a flood before any of the expensive work is reached.
 */
export class RateLimiter {
  private readonly options: RateLimitOptions;
  private readonly buckets = new Map<string, Bucket>();

  constructor(options: RateLimitOptions) {
    this.options = options;
  }

  take(key: string): boolean {
    const { capacity, refillMs, now } = this.options;
    const at = now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= (this.options.maxKeys ?? 10_000)) return false;
      bucket = { tokens: capacity, updated: at };
    }

    const refilled = Math.floor((at - bucket.updated) / refillMs);
    if (refilled > 0) {
      bucket.tokens = Math.min(capacity, bucket.tokens + refilled);
      bucket.updated = at;
    }

    if (bucket.tokens <= 0) {
      this.buckets.set(key, bucket);
      return false;
    }

    bucket.tokens--;
    this.buckets.set(key, bucket);
    return true;
  }

  /** Buckets are only kept while they are short of tokens, so the map cannot grow forever. */
  sweep(): void {
    const { capacity, refillMs, now } = this.options;
    const idleFor = capacity * refillMs;
    const at = now();

    for (const [key, bucket] of this.buckets) {
      if (at - bucket.updated >= idleFor) this.buckets.delete(key);
    }
  }

  get size(): number {
    return this.buckets.size;
  }

  retryAfterMs(key: string): number {
    const bucket = this.buckets.get(key);
    if (!bucket) return this.buckets.size >= (this.options.maxKeys ?? 10_000)
      ? this.options.capacity * this.options.refillMs : 0;
    if (bucket.tokens > 0) return 0;
    return Math.max(0, bucket.updated + this.options.refillMs - this.options.now());
  }
}
