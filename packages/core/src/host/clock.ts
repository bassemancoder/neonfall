import { TICK_MS } from './protocol';

export interface Clock {
  start(onTick: () => void): void;
  stop(): void;
  readonly running: boolean;
  /** Runs any ticks already due, for when the timer itself is being throttled. */
  pulse?(): void;
}

/**
 * The only place in the engine/worker layer allowed to read wall time.
 * An accumulator keeps the tick rate honest regardless of timer jitter, and the
 * elapsed clamp stops a suspended worker from unleashing a burst of catch-up ticks.
 */
const MAX_CATCH_UP_MS = 250;

export function createIntervalClock(
  stepMs = TICK_MS,
  observeInterval?: (elapsedMs: number, discardedMs: number) => void,
): Clock {
  let handle: ReturnType<typeof setInterval> | null = null;
  let tick: (() => void) | null = null;
  let last = 0;
  let accumulator = 0;

  const advance = () => {
    if (!tick) return;
    const now = performance.now();
    const elapsedMs = now - last;
    accumulator += Math.min(elapsedMs, MAX_CATCH_UP_MS);
    last = now;
    observeInterval?.(elapsedMs, Math.max(0, elapsedMs - MAX_CATCH_UP_MS));

    const onTick = tick;
    while (accumulator >= stepMs && tick === onTick) {
      accumulator -= stepMs;
      onTick();
    }
  };

  return {
    get running() {
      return handle !== null;
    },

    start(onTick: () => void) {
      if (handle !== null) return;
      last = performance.now();
      accumulator = 0;
      tick = onTick;
      handle = setInterval(advance, Math.max(1, Math.floor(stepMs / 2)));
    },

    stop() {
      if (handle === null) return;
      clearInterval(handle);
      handle = null;
      tick = null;
      accumulator = 0;
    },

    pulse: advance,
  };
}
