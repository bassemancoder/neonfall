import { monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks';
import type { BotDifficulty } from '@neonfall/core/engine/bots';
import { createIntervalClock, type Clock } from '@neonfall/core/host/clock';
import { log } from './log';

const SAMPLE_LIMIT = 1_024;
const REPORT_INTERVAL_MS = 10_000;

export interface PerformanceLoad {
  rooms: number;
  playing: number;
  humans: number;
  spectators: number;
  bots: Record<BotDifficulty, number>;
}

export type StoreObserver = (operation: 'read' | 'write', status: 'ok' | 'error' | 'busy', durationMs: number) => void;
export type VerificationObserver = (phase: 'queued' | 'started' | 'finished' | 'rejected', depth: number, durationMs: number) => void;

export class Samples {
  private readonly values: number[] = [];
  private count = 0;
  private total = 0;
  private maximum = 0;

  add(value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    this.values[this.count % SAMPLE_LIMIT] = value;
    this.count++;
    this.total += value;
    this.maximum = Math.max(this.maximum, value);
  }

  snapshot() {
    const sorted = [...this.values].sort((left, right) => left - right);
    return {
      count: this.count,
      sampled: sorted.length,
      totalMs: this.total,
      maxMs: this.maximum,
      p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0,
      p99Ms: sorted[Math.ceil(sorted.length * 0.99) - 1] ?? 0,
    };
  }
}

export class ServerPerformance {
  private readonly load: () => PerformanceLoad;
  private readonly loop = monitorEventLoopDelay({ resolution: 20 });
  private readonly startedAt = performance.now();
  private readonly startedCpu = process.cpuUsage();
  private readonly ticks = new Samples();
  private readonly intervals = new Samples();
  private readonly garbageCollection = new Samples();
  private readonly gcObserver = new PerformanceObserver((list) => {
    if (this.disposed) return;
    for (const entry of list.getEntries()) this.garbageCollection.add(entry.duration);
  });
  private readonly verificationWait = new Samples();
  private readonly verificationRun = new Samples();
  private readonly store = {
    read: { durations: new Samples(), busy: 0, errors: 0 },
    write: { durations: new Samples(), busy: 0, errors: 0 },
  };
  private clampedIntervals = 0;
  private discardedMs = 0;
  private queueDepth = 0;
  private activeVerification = 0;
  private rejectedVerifications = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(load: () => PerformanceLoad) {
    this.load = load;
    this.loop.enable();
    this.gcObserver.observe({ entryTypes: ['gc'] });
  }

  readonly observeStore: StoreObserver = (operation, status, durationMs) => {
    if (this.disposed) return;
    const store = this.store[operation];
    if (status === 'busy') store.busy++;
    else {
      store.durations.add(durationMs);
      if (status === 'error') store.errors++;
    }
  };

  readonly observeVerification: VerificationObserver = (phase, depth, durationMs) => {
    if (this.disposed) return;
    this.queueDepth = depth;
    if (phase === 'started') {
      this.activeVerification = 1;
      this.verificationWait.add(durationMs);
    } else if (phase === 'finished') {
      this.activeVerification = 0;
      this.verificationRun.add(durationMs);
    } else if (phase === 'rejected') this.rejectedVerifications++;
  };

  createClock(observe?: (elapsedMs: number, discardedMs: number) => void): Clock {
    const clock = createIntervalClock(undefined, (elapsedMs, discardedMs) => {
      observe?.(elapsedMs, discardedMs);
      if (this.disposed) return;
      this.intervals.add(elapsedMs);
      if (discardedMs > 0) this.clampedIntervals++;
      this.discardedMs += discardedMs;
    });
    return {
      get running() { return clock.running; },
      start: (onTick) => {
        clock.start(() => {
          const startedAt = performance.now();
          try { onTick(); } finally {
            if (!this.disposed) this.ticks.add(performance.now() - startedAt);
          }
        });
      },
      stop() { clock.stop(); },
    };
  }

  snapshot() {
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage(this.startedCpu);
    return {
      kind: 'neonfallPerformance',
      elapsedMs: performance.now() - this.startedAt,
      load: this.load(),
      eventLoop: {
        p95Ms: this.loop.count ? this.loop.percentile(95) / 1e6 : 0,
        p99Ms: this.loop.count ? this.loop.percentile(99) / 1e6 : 0,
        maxMs: this.loop.max / 1e6,
      },
      ticks: this.ticks.snapshot(),
      intervals: this.intervals.snapshot(),
      clampedIntervals: this.clampedIntervals,
      discardedMs: this.discardedMs,
      verification: {
        depth: this.queueDepth, active: this.activeVerification, rejected: this.rejectedVerifications,
        wait: this.verificationWait.snapshot(), run: this.verificationRun.snapshot(),
      },
      store: {
        read: { ...this.store.read.durations.snapshot(), busy: this.store.read.busy, errors: this.store.read.errors },
        write: { ...this.store.write.durations.snapshot(), busy: this.store.write.busy, errors: this.store.write.errors },
      },
      memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed },
      cpu: { userMs: cpu.user / 1_000, systemMs: cpu.system / 1_000 },
      garbageCollection: this.garbageCollection.snapshot(),
    };
  }

  start(report: (snapshot: ReturnType<ServerPerformance['snapshot']>) => void = (snapshot) => log.info('performanceSnapshot', snapshot)): void {
    if (this.disposed || this.timer) return;
    this.timer = setInterval(() => report(this.snapshot()), REPORT_INTERVAL_MS);
    this.timer.unref();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.loop.disable();
    this.gcObserver.disconnect();
  }
}