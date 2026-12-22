import { log } from './log';

/** A single section or event-loop delay at least this long holds every room on the shard for 3+ frames. */
export const STALL_MS = 50;
/** How often the lag probe checks the event loop. */
const PROBE_MS = 50;
/** Stall log lines per minute window, so a struggling shard cannot flood the log budget. */
const MAX_STALL_LOGS = 20;

export interface BlockingSection {
  count: number;
  totalMs: number;
  maxMs: number;
  /** Runs at or above `STALL_MS`. */
  stalls: number;
}

export interface BlockingSummary {
  sections: Record<string, BlockingSection>;
  /** Event-loop delays at or above `STALL_MS` that no measured section explains. */
  unattributedStalls: number;
  /** Stall lines dropped by the per-window cap. */
  suppressedLogs: number;
}

const round = (value: number): number => Number(value.toFixed(1));

interface OpenSection {
  /** The slowest section that finished directly inside this one. */
  slowestChild: { label: string; ms: number } | null;
}

/**
 * Attributes main-thread time to named synchronous sections. Each measurement is two clock reads and
 * a map update; it never changes what the section does, so room ticks, simulation and determinism are
 * untouched. Sections may nest (a room tick contains bot planning, simulation and broadcast): every level
 * is counted, but a stall is logged once, by the outermost section, naming its slowest inner section.
 * A probe timer reports long event-loop delays that no section accounts for.
 */
export class BlockingMonitor {
  private sections = new Map<string, BlockingSection>();
  private unattributed = 0;
  private logged = 0;
  private suppressed = 0;
  /** End time of the most recent stalling section, for the probe's attribution. */
  private lastStallEnd = -Infinity;
  private lastStallMs = 0;
  private readonly open: OpenSection[] = [];
  private probe: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  /** Stall lines are written only by a started monitor, so unit tests never see stray timing logs. */
  private logging: boolean;

  constructor(now: () => number = () => performance.now(), options: { logStalls?: boolean } = {}) {
    this.now = now;
    this.logging = options.logStalls ?? false;
  }

  measure<T>(label: string, section: () => T): T {
    const started = this.now();
    const frame: OpenSection = { slowestChild: null };
    this.open.push(frame);
    try {
      return section();
    } finally {
      this.open.pop();
      const elapsedMs = this.now() - started;
      const parent = this.open.at(-1);
      if (parent && (!parent.slowestChild || elapsedMs > parent.slowestChild.ms)) parent.slowestChild = { label, ms: elapsedMs };
      this.count(label, elapsedMs, parent === undefined, frame.slowestChild);
    }
  }

  /** Records a section measured elsewhere, as an outermost section. */
  record(label: string, elapsedMs: number): void {
    this.count(label, elapsedMs, true, null);
  }

  private count(label: string, elapsedMs: number, outermost: boolean, slowestChild: OpenSection['slowestChild']): void {
    const section = this.sections.get(label) ?? { count: 0, totalMs: 0, maxMs: 0, stalls: 0 };
    section.count++;
    section.totalMs += elapsedMs;
    if (elapsedMs > section.maxMs) section.maxMs = elapsedMs;
    if (elapsedMs >= STALL_MS) {
      section.stalls++;
      if (outermost) {
        this.lastStallEnd = this.now();
        this.lastStallMs = elapsedMs;
        this.logStall('mainThreadStall', {
          section: label, durationMs: round(elapsedMs),
          ...(slowestChild ? { inside: slowestChild.label, insideMs: round(slowestChild.ms) } : {}),
        });
      }
    }
    this.sections.set(label, section);
  }

  /** Starts the lag probe: a late timer with no stalling section behind it is an unknown blocker. */
  start(context: () => Record<string, number | string> = () => ({})): void {
    if (this.probe) return;
    this.logging = true;
    let expected = this.now() + PROBE_MS;
    this.probe = setInterval(() => {
      const now = this.now();
      const lagMs = now - expected;
      expected = now + PROBE_MS;
      if (lagMs < STALL_MS) return;
      // A measured section that stalled inside this gap already explains (most of) it.
      const explained = this.lastStallEnd >= now - lagMs - PROBE_MS && this.lastStallMs >= lagMs * 0.5;
      if (explained) return;
      this.unattributed++;
      const memory = process.memoryUsage();
      this.logStall('unattributedStall', { lagMs: round(lagMs), heapUsedMb: Math.round(memory.heapUsed / 1_048_576), ...context() });
    }, PROBE_MS);
    this.probe.unref();
  }

  stop(): void {
    if (this.probe) clearInterval(this.probe);
    this.probe = null;
  }

  drain(): BlockingSummary {
    const sections = Object.fromEntries([...this.sections].sort(([a], [b]) => a.localeCompare(b)).map(([label, section]) => [label, {
      count: section.count, totalMs: round(section.totalMs), maxMs: round(section.maxMs), stalls: section.stalls,
    }]));
    const summary = { sections, unattributedStalls: this.unattributed, suppressedLogs: this.suppressed };
    this.sections = new Map();
    this.unattributed = this.logged = this.suppressed = 0;
    return summary;
  }

  private logStall(event: string, fields: Record<string, number | string>): void {
    if (!this.logging) return;
    if (this.logged >= MAX_STALL_LOGS) {
      this.suppressed++;
      return;
    }
    this.logged++;
    log.warn(event, fields);
  }
}

/** The shard's monitor; sections anywhere in the server report here, drained into `trafficSummary`. */
export const blocking = new BlockingMonitor();

export function measureBlocking<T>(label: string, section: () => T): T {
  return blocking.measure(label, section);
}
