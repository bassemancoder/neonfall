import { describe, expect, it } from 'vitest';
import { RateLimiter } from './rateLimit';

describe('bounded caller rate limits', () => {
  it('reports the next token delay without consuming or refilling tokens', () => {
    let now = 0;
    const limiter = new RateLimiter({ capacity: 2, refillMs: 20_000, now: () => now });
    expect(limiter.retryAfterMs('player')).toBe(0);
    expect(limiter.size).toBe(0);
    expect(limiter.take('player')).toBe(true);
    expect(limiter.take('player')).toBe(true);
    now = 5_000;
    expect(limiter.retryAfterMs('player')).toBe(15_000);
    expect(limiter.retryAfterMs('player')).toBe(15_000);
    expect(limiter.take('player')).toBe(false);
    now = 20_000;
    expect(limiter.retryAfterMs('player')).toBe(0);
    expect(limiter.take('player')).toBe(true);
    expect(limiter.take('player')).toBe(false);
  });

  it('does not evict exhausted identities to make room for new ones', () => {
    let now = 0;
    const limiter = new RateLimiter({ capacity: 1, refillMs: 1_000, maxKeys: 2, now: () => now });

    expect(limiter.take('first')).toBe(true);
    expect(limiter.take('second')).toBe(true);
    expect(limiter.take('third')).toBe(false);
    expect(limiter.take('first')).toBe(false);
    expect(limiter.size).toBe(2);

    now = 1_000;
    limiter.sweep();
    expect(limiter.size).toBe(0);
    expect(limiter.take('third')).toBe(true);
  });
});