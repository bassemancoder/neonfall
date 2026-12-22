import { describe, expect, it } from 'vitest';
import { StreakTracker, type StreakReading, type StreakStats } from './streakHeat';

interface Player {
  tick: number;
  pieces: number;
  lines: number;
  carry: number;
  combo: number;
  backToBack: boolean;
}

function player(): Player {
  return { tick: 0, pieces: 0, lines: 0, carry: 0, combo: -1, backToBack: false };
}

/** Plays `seconds` at a steady pace, observing at the 20Hz online snapshot cadence. */
function play(tracker: StreakTracker, state: Player, seconds: number, piecesPerSecond: number, linesPerPiece = 0.4): StreakReading[] {
  const readings: StreakReading[] = [];
  const end = state.tick + seconds * 60;
  let due = state.tick;
  while (state.tick < end) {
    state.tick += 3;
    while (piecesPerSecond > 0 && due + 60 / piecesPerSecond <= state.tick) {
      due += 60 / piecesPerSecond;
      state.pieces++;
      state.carry += linesPerPiece;
      if (state.carry >= 1) {
        state.lines++;
        state.carry--;
      }
    }
    if (piecesPerSecond === 0) due = state.tick;
    const stats: StreakStats = {
      piecesPlaced: state.pieces, lines: state.lines, combo: state.combo, backToBack: state.backToBack,
    };
    readings.push(tracker.observe('b1', state.tick, stats));
  }
  return readings;
}

const last = (readings: readonly StreakReading[]) => readings[readings.length - 1]!;

describe('StreakTracker', () => {
  it('stays cold for a steady, ordinary pace', () => {
    const tracker = new StreakTracker();
    const readings = play(tracker, player(), 40, 1, 0.35);
    expect(readings.every((reading) => reading.tier === 0)).toBe(true);
    expect(last(readings).heat).toBeLessThan(0.15);
  });

  it('heats up when a player speeds up against their own pace', () => {
    const tracker = new StreakTracker();
    const state = player();
    play(tracker, state, 30, 1, 0.35);
    const surge = play(tracker, state, 8, 1.8, 0.38);
    const warm = surge.findIndex((reading) => reading.tier >= 1);
    expect(warm).toBeGreaterThanOrEqual(0);
    expect(surge[warm]!.previousTier).toBe(0);
    expect(Math.max(...surge.map((reading) => reading.tier))).toBeGreaterThanOrEqual(2);
  });

  it('counts a fast pace as hot without a speed-up or warm-up', () => {
    const tracker = new StreakTracker();
    const readings = play(tracker, player(), 9, 3, 0.4);
    expect(last(readings).tier).toBeGreaterThanOrEqual(2);
  });

  it('adds combos and back-to-back chains, with hysteresis on the way down', () => {
    const tracker = new StreakTracker();
    const state = player();
    play(tracker, state, 12, 1, 0);
    state.combo = 6;
    state.backToBack = true;
    expect(last(play(tracker, state, 3, 1, 0)).tier).toBe(1);
    state.combo = 3;
    const settled = last(play(tracker, state, 15, 1, 0));
    expect(settled.heat).toBeLessThan(0.35);
    expect(settled.tier).toBe(1);
    state.backToBack = false;
    expect(last(play(tracker, state, 15, 1, 0)).tier).toBe(0);
  });

  it('cools off when no piece locks for three seconds', () => {
    const tracker = new StreakTracker();
    const state = player();
    const hot = last(play(tracker, state, 10, 3));
    expect(hot.tier).toBeGreaterThanOrEqual(2);
    const idle = play(tracker, state, 15, 0);
    expect(last(idle).tier).toBe(0);
    expect(last(idle).heat).toBeLessThan(0.05);
  });

  it('measures simulation ticks, so a repeated snapshot changes nothing', () => {
    const tracker = new StreakTracker();
    const state = player();
    const reading = last(play(tracker, state, 10, 3));
    const again = tracker.observe('b1', state.tick, {
      piecesPlaced: state.pieces, lines: state.lines, combo: -1, backToBack: false,
    });
    expect(again.heat).toBe(reading.heat);
    expect(again.previousTier).toBe(reading.tier);
  });

  it('goes cold on stop and forgets everything on reset or a rewound clock', () => {
    const tracker = new StreakTracker();
    const state = player();
    const hot = last(play(tracker, state, 10, 3));
    expect(tracker.stop('b1')).toBe(hot.tier);
    expect(tracker.heat('b1')).toBe(0);
    expect(tracker.tier('b1')).toBe(0);
    expect(tracker.stop('missing')).toBe(0);

    play(tracker, state, 10, 3);
    tracker.reset();
    expect(tracker.heat('b1')).toBe(0);

    play(tracker, state, 10, 3);
    const rewound = tracker.observe('b1', 60, { piecesPlaced: 0, lines: 0, combo: -1, backToBack: false });
    expect(rewound).toEqual({ heat: 0, tier: 0, previousTier: 0 });
  });

  it('tracks boards independently', () => {
    const tracker = new StreakTracker();
    play(tracker, player(), 10, 3);
    expect(tracker.tier('b1')).toBeGreaterThanOrEqual(2);
    expect(tracker.heat('b2')).toBe(0);
  });
});
