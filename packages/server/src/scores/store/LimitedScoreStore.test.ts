import { describe, expect, it, vi } from 'vitest';
import { LimitedScoreStore } from './LimitedScoreStore';
import { MemoryScoreStore, type ScoreMetadata } from './ScoreStore';

const solo = { gameMode: 'marathon' as const, scope: 'solo' as const };
const coop = { gameMode: 'marathon' as const, scope: 'coopStandard' as const };
const entry: ScoreMetadata = {
  playerCount: 1,
  source: 'local', controlType: 'unknown',
  playerId: 'private-device', name: 'Ada', country: 'XX', score: 100, lines: 1,
  level: 1, elapsedTicks: 100, piecesPlaced: 1, createdAt: 1,
};

describe('shared database operation limits', () => {
  it('shares write tokens across solo and co-op boards, then refills', async () => {
    let now = 1_000;
    const raw = new MemoryScoreStore();
    const put = vi.spyOn(raw, 'put');
    const store = new LimitedScoreStore(raw, {
      maxConcurrent: 4,
      reads: { capacity: 3, refillMs: 1_000 },
      writes: { capacity: 2, refillMs: 5_000 },
      now: () => now,
    });

    await store.put(solo, entry);
    await store.put(coop, entry);
    await expect(store.put(solo, { ...entry, playerId: 'another-device' })).rejects.toThrow('busy');
    expect(put).toHaveBeenCalledTimes(2);
    now += 5_000;
    await store.put(coop, entry);
    expect(put).toHaveBeenCalledTimes(3);
  });

  it('bounds reads across every board without using write tokens', async () => {
    const raw = new MemoryScoreStore();
    const top = vi.spyOn(raw, 'top');
    const store = new LimitedScoreStore(raw, {
      maxConcurrent: 4,
      reads: { capacity: 2, refillMs: 1_000 },
      writes: { capacity: 1, refillMs: 5_000 },
      now: () => 1_000,
    });

    await store.top(solo);
    await store.leader(coop, 'unavailable');
    await expect(store.top(solo)).rejects.toThrow('busy');
    expect(top).toHaveBeenCalledTimes(1);
    await expect(store.put(coop, entry)).resolves.toBe('written');
  });

  it('rejects excess concurrent work without queueing it or spending a token', async () => {
    let release: (rows: ScoreMetadata[]) => void = () => {};
    const top = vi.fn(() => new Promise<ScoreMetadata[]>((resolve) => { release = resolve; }));
    const put = vi.fn(async () => 'written' as const);
    const store = new LimitedScoreStore({ top, put, leader: async () => null, deleteOwner: async () => 0 }, {
      maxConcurrent: 1,
      reads: { capacity: 1, refillMs: 1_000 },
      writes: { capacity: 1, refillMs: 5_000 },
      now: () => 1_000,
    });

    const running = store.top(solo);
    await expect(store.put(coop, entry)).rejects.toThrow('busy');
    expect(put).not.toHaveBeenCalled();
    release([]);
    await running;
    await store.put(coop, entry);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('releases concurrency after failures but still charges failed operations', async () => {
    const top = vi.fn<() => Promise<ScoreMetadata[]>>().mockRejectedValue(new Error('offline'));
    const put = vi.fn(async () => 'written' as const);
    const store = new LimitedScoreStore({ top, put, leader: async () => null, deleteOwner: async () => 0 }, {
      maxConcurrent: 1,
      reads: { capacity: 1, refillMs: 1_000 },
      writes: { capacity: 1, refillMs: 5_000 },
      now: () => 1_000,
    });

    await expect(store.top(solo)).rejects.toThrow('offline');
    await expect(store.top(solo)).rejects.toThrow('busy');
    expect(top).toHaveBeenCalledTimes(1);
    await expect(store.put(coop, entry)).resolves.toBe('written');
  });
});