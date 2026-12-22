import { describe, expect, it } from 'vitest';
import type { GameEvent } from '@neonfall/core/engine/events';
import type { TSpin } from '@neonfall/core/engine/scoring';
import { clearTracker } from './verify';

function clear(rows: number, tSpin: TSpin, combo: number, playerId = 'p1'): GameEvent {
  return { kind: 'lineClear', playerId, rows: Array.from({ length: rows }, (_, row) => 39 - row), tSpin, backToBack: false, combo, perfectClear: false };
}

function track(events: GameEvent[]) {
  const tracker = clearTracker();
  for (const event of events) tracker.add(event);
  return tracker.result();
}

describe('profile clear counts', () => {
  it('chains full T-spin clears across pieces that clear nothing', () => {
    // Combo 0 marks the first clear after a non-clearing piece, which keeps the chain alive.
    expect(track([clear(2, 'full', 0), clear(1, 'full', 0), clear(2, 'full', 1)]))
      .toMatchObject({ tSpinClears: 3, tSpinChain: 3 });
  });

  it.each([['an ordinary clear', 'none'], ['a mini T-spin', 'mini']] as const)('restarts the chain after %s', (_label, tSpin) => {
    expect(track([clear(2, 'full', 0), clear(2, 'full', 0), clear(1, tSpin, 0), clear(1, 'full', 0)]))
      .toMatchObject({ tSpinClears: 3, tSpinChain: 2 });
  });

  it('ignores a teammate on a shared well for the chain but not for the clear streak', () => {
    expect(track([clear(2, 'full', 0), clear(1, 'none', 1, 'p2'), clear(1, 'full', 2), clear(4, 'full', 0, 'p2')]))
      .toEqual({ tSpinClears: 2, tSpinChain: 2, clearStreakLines: 4 });
  });

  it('counts the clear streak by lines until a piece clears nothing', () => {
    expect(track([clear(1, 'none', 0), clear(4, 'none', 1), clear(2, 'none', 2), clear(3, 'none', 0)]))
      .toEqual({ tSpinClears: 0, tSpinChain: 0, clearStreakLines: 7 });
  });

  it('ignores every other event', () => {
    expect(track([{ kind: 'lock', playerId: 'p1', cells: [] }, { kind: 'levelUp', playerId: null, level: 2 }]))
      .toEqual({ tSpinClears: 0, tSpinChain: 0, clearStreakLines: 0 });
  });
});
