export function performanceDiagnosticsEnabled(search: string): boolean {
  return new URLSearchParams(search).get('debug') === 'perf';
}

const WINDOW_MS = 5_000;
const MAX_SAMPLES = 600;

export interface FrameTiming {
  callbackMs: number;
  callbackDelayMs: number;
}

interface FrameSample {
  time: number;
  interval: number | null;
  drawMs: number;
  callbackMs: number | null;
  callbackDelayMs: number | null;
}

interface WorstFrame extends FrameSample {
  interval: number;
  atMs: number;
  previousDrawMs: number;
  previousCallbackMs: number | null;
}

interface StartupMeasurements {
  elapsedMs: number;
  intervals: number;
  frameMax: number | null;
  drawMax: number | null;
  callbackMax: number | null;
  callbackDelayMax: number | null;
  timerDelayMax: number | null;
  snapshotGapMax: number | null;
}

function emptyStartup(): StartupMeasurements {
  return {
    elapsedMs: 0, intervals: 0, frameMax: null, drawMax: null,
    callbackMax: null, callbackDelayMax: null, timerDelayMax: null, snapshotGapMax: null,
  };
}

function maximum(previous: number | null, value: number | null): number | null {
  if (value === null) return previous;
  return previous === null ? value : Math.max(previous, value);
}

function append<T extends { time: number }>(samples: T[], sample: T): void {
  samples.push(sample);
  while (samples.length > MAX_SAMPLES || samples[0]!.time < sample.time - WINDOW_MS) {
    samples.shift();
  }
}

function p95(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((left, right) => left - right);
  return values[Math.ceil(values.length * 0.95) - 1]!;
}

/** Only collects while playing; pausing leaves the last live measurements on screen. */
export class PerformanceStats {
  private frames: FrameSample[] = [];
  private touches: { time: number; delayMs: number }[] = [];
  private timers: { time: number; delayMs: number }[] = [];
  private simulations: { time: number; tick: number; interval: number | null }[] = [];
  private previousFrame: FrameSample | null = null;
  private previousSimulation: number | null = null;
  private startup = emptyStartup();
  private worstFrame: WorstFrame | null = null;
  private elapsedMs = 0;
  private lastActiveAt = 0;
  private running = false;

  recordFrame(time: number, drawMs: number, running: boolean, timing?: FrameTiming): void {
    this.running = running;
    if (!running) {
      this.previousFrame = null;
      this.previousSimulation = null;
      return;
    }
    const previous = this.previousFrame;
    const interval = previous === null ? null : Math.max(0, time - previous.time);
    const sample: FrameSample = {
      time, drawMs, interval,
      callbackMs: timing?.callbackMs ?? null,
      callbackDelayMs: timing ? Math.max(0, timing.callbackDelayMs) : null,
    };
    this.elapsedMs += interval ?? 0;
    if (this.startup.elapsedMs < WINDOW_MS) {
      this.startup.elapsedMs += interval ?? 0;
      if (interval !== null && interval > 0) this.startup.intervals++;
      this.startup.frameMax = maximum(this.startup.frameMax, interval);
      this.startup.drawMax = maximum(this.startup.drawMax, drawMs);
      this.startup.callbackMax = maximum(this.startup.callbackMax, sample.callbackMs);
      this.startup.callbackDelayMax = maximum(this.startup.callbackDelayMax, sample.callbackDelayMs);
    }
    if (previous && interval !== null && interval > (this.worstFrame?.interval ?? 0)) {
      this.worstFrame = {
        ...sample, interval, atMs: this.elapsedMs,
        previousDrawMs: previous.drawMs, previousCallbackMs: previous.callbackMs,
      };
    }
    append(this.frames, sample);
    this.previousFrame = sample;
    this.lastActiveAt = time;
  }

  recordSimulation(time: number, tick: number): void {
    if (!this.running) return;
    const interval = this.previousSimulation === null ? null : Math.max(0, time - this.previousSimulation);
    if (this.previousSimulation === null) this.simulations = [];
    append(this.simulations, { time, tick, interval });
    this.previousSimulation = time;
    if (this.startup.elapsedMs < WINDOW_MS) {
      this.startup.snapshotGapMax = maximum(this.startup.snapshotGapMax, interval);
    }
  }

  recordTimer(time: number, delayMs: number): void {
    if (!this.running) return;
    delayMs = Math.max(0, delayMs);
    append(this.timers, { time, delayMs });
    if (this.startup.elapsedMs < WINDOW_MS) {
      this.startup.timerDelayMax = maximum(this.startup.timerDelayMax, delayMs);
    }
  }

  recordTouch(time: number, eventTime: number, timeOrigin: number): void {
    if (!this.running) return;
    // Older event implementations report epoch time rather than time since navigation.
    const timestamp = eventTime >= timeOrigin ? eventTime - timeOrigin : eventTime;
    append(this.touches, { time, delayMs: Math.max(0, time - timestamp) });
  }

  reset(): void {
    this.frames = [];
    this.touches = [];
    this.timers = [];
    this.simulations = [];
    this.previousFrame = null;
    this.previousSimulation = null;
    this.startup = emptyStartup();
    this.worstFrame = null;
    this.elapsedMs = 0;
    this.lastActiveAt = 0;
    this.running = false;
  }

  snapshot() {
    const cutoff = this.lastActiveAt - WINDOW_MS;
    const intervals = this.frames.flatMap((frame) =>
      frame.interval !== null && frame.interval > 0 ? [frame.interval] : [],
    );
    const touches = this.touches.filter((sample) => sample.time >= cutoff);
    const timers = this.timers.filter((sample) => sample.time >= cutoff);
    const simulations = this.simulations.filter((sample) => sample.time >= cutoff);
    const callbackTimes = this.frames.flatMap((frame) => frame.callbackMs === null ? [] : [frame.callbackMs]);
    const callbackDelays = this.frames.flatMap((frame) => frame.callbackDelayMs === null ? [] : [frame.callbackDelayMs]);
    const snapshotGaps = simulations.flatMap((sample) => sample.interval === null ? [] : [sample.interval]);
    const first = simulations[0];
    const last = simulations.at(-1);
    return {
      running: this.running,
      frames: this.frames.length,
      touches: touches.length,
      fps: intervals.length > 0
        ? 1000 * intervals.length / intervals.reduce((total, interval) => total + interval, 0)
        : null,
      frameP95: p95([...intervals]),
      frameMax: intervals.length > 0 ? Math.max(...intervals) : null,
      slowPercent: intervals.length > 0
        ? 100 * intervals.filter((interval) => interval > 1000 / 30).length / intervals.length
        : null,
      drawP95: p95(this.frames.map((frame) => frame.drawMs)),
      callbackP95: p95(callbackTimes),
      callbackMax: callbackTimes.length > 0 ? Math.max(...callbackTimes) : null,
      callbackDelayMax: callbackDelays.length > 0 ? Math.max(...callbackDelays) : null,
      timerDelayMax: timers.length > 0 ? Math.max(...timers.map((sample) => sample.delayMs)) : null,
      snapshotGapMax: snapshotGaps.length > 0 ? Math.max(...snapshotGaps) : null,
      touchP95: p95(touches.map((sample) => sample.delayMs)),
      simulationHz: first && last && last.time > first.time
        ? 1000 * (last.tick - first.tick) / (last.time - first.time)
        : null,
      startup: {
        ...this.startup,
        complete: this.startup.elapsedMs >= WINDOW_MS,
        fps: this.startup.elapsedMs > 0 ? 1000 * this.startup.intervals / this.startup.elapsedMs : null,
      },
      worstFrame: this.worstFrame === null ? null : { ...this.worstFrame },
    };
  }
}
