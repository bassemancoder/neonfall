import { afterEach, describe, expect, it, vi } from 'vitest';
import { PerformanceObserver } from 'node:perf_hooks';
import { ServerPerformance } from './performance';
import { LimitedScoreStore } from './scores/store/LimitedScoreStore';
import { MemoryScoreStore } from './scores/store/ScoreStore';
import { VerificationQueue } from './scores/verify';
import { CAPACITY_SCENARIOS, runCapacityScenario } from './benchmark';

const collectors = new Set<ServerPerformance>();
function metrics() {
  const collector = new ServerPerformance(() => ({
    rooms: 1, playing: 1, humans: 2, spectators: 1, bots: { easy: 0, normal: 0, hard: 2, ace: 0 },
  }));
  collectors.add(collector);
  return collector;
}

afterEach(() => {
  for (const collector of collectors) collector.dispose();
  collectors.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('bounded server performance measurements', () => {
  it('starts and disposes the GC observer with the opt-in collector', () => {
    const observe = vi.spyOn(PerformanceObserver.prototype, 'observe');
    const disconnect = vi.spyOn(PerformanceObserver.prototype, 'disconnect');
    const collector = metrics();
    expect(observe).toHaveBeenCalledExactlyOnceWith({ entryTypes: ['gc'] });
    expect(collector.snapshot().garbageCollection).toMatchObject({ count: 0, sampled: 0 });
    collector.dispose();
    collector.dispose();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('rejects unbounded workload parameters before starting rooms', async () => {
    const scenario = CAPACITY_SCENARIOS[0];
    for (const duration of [0, 30_001, NaN]) {
      await expect(runCapacityScenario(scenario, duration)).rejects.toThrow('bounded capacity');
    }
    await expect(runCapacityScenario({ ...scenario, rooms: 17 }, 100)).rejects.toThrow('bounded capacity');
  });

  it('drives and disposes real rooms with simulated inputs and a reconnect wave', async () => {
    const result = await runCapacityScenario({ ...CAPACITY_SCENARIOS[0], reconnect: true, spectators: 1 }, 300);
    expect(result.load).toMatchObject({ rooms: 1, playing: 1, humans: 2, spectators: 1 });
    expect(result.traffic).toMatchObject({ errors: 0, resumed: 3 });
    expect(result.traffic.snapshots).toBeGreaterThan(3);
    expect(result.ticks.count).toBeGreaterThan(0);
    expect(result.traffic.dispatchLatency.count).toBeGreaterThan(0);
  });

  it('observes real store admission, completion and failure without changing limits', async () => {
    const collector = metrics();
    const raw = new MemoryScoreStore();
    const store = new LimitedScoreStore(raw, {
      maxConcurrent: 1, reads: { capacity: 2, refillMs: 1_000 }, writes: { capacity: 1, refillMs: 1_000 },
      now: () => 0, observe: collector.observeStore,
    });
    const board = { gameMode: 'marathon' as const, scope: 'solo' as const };
    await store.top(board);
    vi.spyOn(raw, 'top').mockRejectedValueOnce(new Error('unavailable'));
    await expect(store.top(board)).rejects.toThrow('unavailable');
    await expect(store.top(board)).rejects.toThrow('busy');
    expect(collector.snapshot().store.read).toMatchObject({ count: 2, errors: 1, busy: 1 });
  });

  it('measures a serial bounded verification queue, including failure recovery', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const collector = metrics();
    const queue = new VerificationQueue(2, collector.observeVerification);
    let reject!: (reason: Error) => void;
    const first = queue.run(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    const second = queue.run(async () => { now += 7; return 'done'; });
    const results = Promise.allSettled([first, second]);
    expect(queue.run(async () => 'excess')).toBeNull();
    await Promise.resolve();
    expect(collector.snapshot().verification).toMatchObject({ depth: 2, active: 1, rejected: 1 });
    now = 20;
    reject(new Error('first failed'));
    expect((await results).map((result) => result.status)).toEqual(['rejected', 'fulfilled']);
    expect(collector.snapshot().verification).toMatchObject({
      depth: 0, active: 0, wait: { count: 2, totalMs: 20 }, run: { count: 2, totalMs: 27 },
    });
  });

  it('keeps bounded duration samples and aggregate operation outcomes', () => {
    const collector = metrics();
    for (let duration = 0; duration < 2_000; duration++) collector.observeStore('read', 'ok', duration);
    collector.observeStore('read', 'busy', 0);
    collector.observeStore('write', 'error', 25);
    const snapshot = collector.snapshot();
    expect(snapshot.store.read).toMatchObject({ count: 2_000, sampled: 1_024, maxMs: 1_999, busy: 1 });
    expect(snapshot.store.read.p95Ms).toBeGreaterThan(1_900);
    expect(snapshot.store.write).toMatchObject({ count: 1, errors: 1, totalMs: 25 });
    expect(snapshot.load).toMatchObject({ rooms: 1, humans: 2, bots: { hard: 2 } });
    expect(JSON.stringify(snapshot)).not.toMatch(/playerId|replayHash|resumeToken|nickname|account/);
  });

  it('distinguishes verification waiting, execution, depth and rejection', () => {
    const collector = metrics();
    collector.observeVerification('queued', 1, 0);
    collector.observeVerification('started', 1, 10);
    collector.observeVerification('rejected', 1, 0);
    expect(collector.snapshot().verification).toMatchObject({ depth: 1, active: 1, rejected: 1 });
    collector.observeVerification('finished', 0, 20);
    expect(collector.snapshot().verification).toMatchObject({
      depth: 0, active: 0, wait: { totalMs: 10 }, run: { totalMs: 20 },
    });
  });

  it('measures the real clock clamp and tick costs without altering the catch-up limit', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const collector = metrics();
    const clock = collector.createClock();
    let ticks = 0;
    clock.start(() => { ticks++; now += 2; });
    try {
      now = 1_000;
      vi.advanceTimersByTime(8);
      expect(ticks).toBeGreaterThanOrEqual(14);
      expect(ticks).toBeLessThanOrEqual(15);
      expect(collector.snapshot()).toMatchObject({
        clampedIntervals: 1, discardedMs: 750, ticks: { count: ticks, maxMs: 2 },
      });
      clock.stop();
      vi.advanceTimersByTime(100);
      expect(collector.snapshot().ticks.count).toBe(ticks);
    } finally { clock.stop(); }
  });

  it('does not report until started and stops reporting on disposal', () => {
    vi.useFakeTimers();
    const collector = metrics();
    const report = vi.fn();
    vi.advanceTimersByTime(10_000);
    expect(report).not.toHaveBeenCalled();
    collector.start(report);
    collector.start(report);
    vi.advanceTimersByTime(10_000);
    expect(report).toHaveBeenCalledTimes(1);
    collector.dispose();
    collector.observeStore('read', 'ok', 20);
    vi.advanceTimersByTime(10_000);
    expect(report).toHaveBeenCalledTimes(1);
    expect(collector.snapshot().store.read.count).toBe(0);
  });
});