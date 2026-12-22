import { log, type LogFields } from './log';

/** Counters drained into one summary line a minute, so busy paths never log per event. */
export class TrafficCounters {
  private counts = new Map<string, number>();

  add(key: string, amount = 1): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + amount);
  }

  drain(): Record<string, number> {
    const drained = Object.fromEntries([...this.counts].sort(([a], [b]) => a.localeCompare(b)));
    this.counts.clear();
    return drained;
  }
}

export const traffic = new TrafficCounters();

export function startTrafficSummary(options: {
  intervalMs: number;
  gauges: () => LogFields;
  counters?: TrafficCounters;
}): () => void {
  const counters = options.counters ?? traffic;
  const timer = setInterval(() => {
    const memory = process.memoryUsage();
    log.info('trafficSummary', {
      intervalSeconds: Math.round(options.intervalMs / 1000),
      counts: counters.drain(),
      rssMb: Math.round(memory.rss / 1_048_576),
      heapUsedMb: Math.round(memory.heapUsed / 1_048_576),
      ...options.gauges(),
    });
  }, options.intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
