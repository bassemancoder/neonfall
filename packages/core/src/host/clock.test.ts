import { afterEach, describe, expect, it, vi } from 'vitest';
import { soloMatchConfig } from '../game';
import { createIntervalClock } from './clock';
import { MatchHost } from './MatchHost';
import { TICK_MS, type WorkerToMain } from './protocol';

describe('interval clock pulses', () => {
  afterEach(() => vi.restoreAllMocks());

  /** A worker timer that never fires, as a throttled one barely does; only pulses can advance time. */
  function starvedClock(stepMs?: number, observe?: (elapsedMs: number, discardedMs: number) => void) {
    let now = 1000;
    let fire: (() => void) | null = null;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void) => {
      fire = callback;
      return 1;
    }) as unknown as typeof setInterval);
    vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => { fire = null; });
    return {
      clock: createIntervalClock(stepMs, observe),
      elapse: (ms: number) => { now += ms; },
      fireTimer: () => {
        if (!fire) throw new Error('No interval is registered');
        fire();
      },
    };
  }

  it('runs exactly the ticks wall time owes, and nothing before start or after stop', () => {
    const { clock, elapse } = starvedClock(10);
    const onTick = vi.fn();
    clock.pulse!();
    clock.start(onTick);
    clock.pulse!();
    expect(onTick).not.toHaveBeenCalled();
    for (let frame = 0; frame < 60; frame++) {
      elapse(15);
      clock.pulse!();
    }
    expect(onTick).toHaveBeenCalledTimes(90);
    clock.pulse!();
    expect(onTick).toHaveBeenCalledTimes(90);
    elapse(1000);
    clock.pulse!();
    expect(onTick).toHaveBeenCalledTimes(115);
    clock.stop();
    elapse(1000);
    clock.pulse!();
    expect(onTick).toHaveBeenCalledTimes(115);
  });

  it('stops within a pulse when a tick stops the clock', () => {
    const { clock, elapse } = starvedClock(10);
    let ticks = 0;
    clock.start(() => { if (++ticks === 3) clock.stop(); });
    elapse(100);
    clock.pulse!();
    expect(ticks).toBe(3);
  });

  it('shares one budget between the timer and pulses, so neither adds ticks', () => {
    const observed: Array<[number, number]> = [];
    const { clock, elapse, fireTimer } = starvedClock(10, (elapsedMs, discardedMs) => observed.push([elapsedMs, discardedMs]));
    const onTick = vi.fn();
    clock.start(onTick);
    for (let step = 0; step < 20; step++) {
      elapse(7);
      if (step % 2 === 0) fireTimer();
      else clock.pulse!();
      const due = Math.floor((step + 1) * 7 / 10);
      expect(onTick, `after ${step % 2 === 0 ? 'timer' : 'pulse'} step ${step}`).toHaveBeenCalledTimes(due);
      clock.pulse!();
      fireTimer();
      expect(onTick).toHaveBeenCalledTimes(due);
    }
    expect(onTick).toHaveBeenCalledTimes(14);
    expect(observed.reduce((total, [elapsed]) => total + elapsed, 0)).toBe(140);
    expect(observed.every(([, discarded]) => discarded === 0)).toBe(true);
  });

  it('hands a restart from inside a tick to the new callback with a fresh budget', () => {
    const { clock, elapse } = starvedClock(10);
    const second = vi.fn();
    let first = 0;
    clock.start(() => {
      if (++first === 2) {
        clock.stop();
        clock.start(second);
      }
    });
    elapse(100);
    clock.pulse!();
    expect(first).toBe(2);
    expect(second).not.toHaveBeenCalled();
    elapse(30);
    clock.pulse!();
    expect(first).toBe(2);
    expect(second).toHaveBeenCalledTimes(3);
  });

  it('keeps a hosted match at full speed on frame pulses alone, and pauses ignore them', () => {
    const { clock, elapse } = starvedClock();
    const posted: WorkerToMain[] = [];
    const host = new MatchHost({ post: (message) => posted.push(message) }, clock);
    const tick = () => posted.filter((message) => message.type === 'snapshot').at(-1)!.snapshot.tick;
    host.handle({ type: 'start', config: soloMatchConfig({ gameMode: 'marathon', seed: 7 }) });
    for (let frame = 0; frame < 120; frame++) {
      elapse(TICK_MS);
      host.handle({ type: 'pulse' });
    }
    // Float rounding can leave the last tick a hair short of due.
    expect(tick()).toBeGreaterThanOrEqual(119);
    expect(tick()).toBeLessThanOrEqual(120);
    const paused = tick();
    host.handle({ type: 'pause' });
    elapse(1000);
    host.handle({ type: 'pulse' });
    expect(tick()).toBe(paused);
    host.dispose();
  });
});
