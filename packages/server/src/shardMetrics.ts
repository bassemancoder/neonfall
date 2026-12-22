import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createIntervalClock, type Clock } from '@neonfall/core/host/clock';
import { blocking } from './blocking';

export type IntervalObserver = (elapsedMs: number, discardedMs: number) => void;

/** A timer firing this late means the event loop stalled every room on the shard. */
const SLOW_INTERVAL_MS = 50;

const round = (value: number, digits = 1): number => Number(value.toFixed(digits));

/** Always-on, per-minute shard health; counting only, so room ticks stay as cheap as before. */
export class ShardMetrics {
  private readonly loop = monitorEventLoopDelay({ resolution: 20 });
  private cpu = process.cpuUsage();
  private since = performance.now();
  private ticks = 0;
  private intervals = 0;
  private slowIntervals = 0;
  private clampedIntervals = 0;
  private roomMs = 0;
  private discardedMs = 0;
  private disposed = false;

  constructor() {
    this.loop.enable();
  }

  readonly observeInterval: IntervalObserver = (elapsedMs, discardedMs) => {
    this.intervals++;
    this.roomMs += elapsedMs;
    if (elapsedMs >= SLOW_INTERVAL_MS) this.slowIntervals++;
    if (discardedMs > 0) this.clampedIntervals++;
    this.discardedMs += discardedMs;
  };

  createClock(base: (observe: IntervalObserver) => Clock = (observe) => createIntervalClock(undefined, observe)): Clock {
    const clock = base(this.observeInterval);
    return {
      get running() { return clock.running; },
      start: (onTick) => clock.start(() => {
        this.ticks++;
        blocking.measure('roomTick', onTick);
      }),
      stop: () => clock.stop(),
    };
  }

  /** The figures since the previous drain, then a fresh window. */
  drain() {
    const now = performance.now();
    const cpu = process.cpuUsage(this.cpu);
    const wallMs = Math.max(1, now - this.since);
    const roomSeconds = this.roomMs / 1000;
    const snapshot = {
      cpuPercent: round(((cpu.user + cpu.system) / 1000 / wallMs) * 100),
      eventLoop: {
        p50Ms: this.loop.count ? round(this.loop.percentile(50) / 1e6) : 0,
        p99Ms: this.loop.count ? round(this.loop.percentile(99) / 1e6) : 0,
        maxMs: this.loop.count ? round(this.loop.max / 1e6) : 0,
      },
      clock: {
        ticks: this.ticks,
        roomSeconds: round(roomSeconds),
        tickRate: roomSeconds > 0 ? round(this.ticks / roomSeconds, 2) : null,
        intervals: this.intervals,
        slowIntervals: this.slowIntervals,
        clampedIntervals: this.clampedIntervals,
        discardedMs: Math.round(this.discardedMs),
      },
    };
    this.loop.reset();
    this.cpu = process.cpuUsage();
    this.since = now;
    this.ticks = this.intervals = this.slowIntervals = this.clampedIntervals = 0;
    this.roomMs = this.discardedMs = 0;
    return snapshot;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.loop.disable();
  }
}
