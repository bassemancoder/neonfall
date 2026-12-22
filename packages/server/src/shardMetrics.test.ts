import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Clock } from '@neonfall/core/host/clock';
import { startAccountsSummary } from './accountsSummary';
import { captureLogs } from './log';
import { ShardMetrics, type IntervalObserver } from './shardMetrics';

describe('shard metrics', () => {
  it('counts ticks and room clock intervals, then starts a fresh window on each drain', () => {
    const metrics = new ShardMetrics();
    let observe: IntervalObserver = () => {};
    let tick: () => void = () => {};
    const base: Clock = { running: false, start: (onTick) => { tick = onTick; }, stop: () => {} };
    let ticked = 0;
    const clock = metrics.createClock((observer) => { observe = observer; return base; });
    clock.start(() => { ticked++; });
    for (let index = 0; index < 120; index++) tick();
    observe(1000, 0);
    observe(600, 350);
    observe(400, 0);

    const snapshot = metrics.drain();
    expect(ticked).toBe(120);
    expect(snapshot.clock).toEqual({
      ticks: 120, roomSeconds: 2, tickRate: 60, intervals: 3, slowIntervals: 3, clampedIntervals: 1, discardedMs: 350,
    });
    expect(snapshot.cpuPercent).toBeGreaterThanOrEqual(0);
    expect(snapshot.eventLoop).toEqual({ p50Ms: expect.any(Number), p99Ms: expect.any(Number), maxMs: expect.any(Number) });

    expect(metrics.drain().clock).toEqual({
      ticks: 0, roomSeconds: 0, tickRate: null, intervals: 0, slowIntervals: 0, clampedIntervals: 0, discardedMs: 0,
    });
    metrics.dispose();
    metrics.dispose();
  });
});

describe('accounts summary', () => {
  afterEach(() => vi.useRealTimers());

  it('logs the count on each interval only while active, and survives a failed read', async () => {
    vi.useFakeTimers();
    const logs = captureLogs('info');
    let active = true;
    const count = vi.fn<() => Promise<number>>().mockResolvedValueOnce(12).mockRejectedValueOnce(new Error('busy')).mockResolvedValue(13);
    const stop = startAccountsSummary({ intervalMs: 1000, count, active: () => active });
    try {
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(1000);
      active = false;
      await vi.advanceTimersByTimeAsync(1000);
      active = true;
      await vi.advanceTimersByTimeAsync(1000);
      stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(count).toHaveBeenCalledTimes(3);
      expect(logs.records.map(({ event, accounts }) => [event, accounts])).toEqual([
        ['accountsSummary', 12], ['accountsSummaryFailed', undefined], ['accountsSummary', 13],
      ]);
    } finally {
      logs.restore();
      stop();
    }
  });
});
