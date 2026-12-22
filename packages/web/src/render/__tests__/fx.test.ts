import { describe, expect, it } from 'vitest';
import type { GameEvent } from '@neonfall/core/engine/events';
import { fxFromEvents } from '../fx';

describe('effect mapping', () => {
  it('produces nothing for events with no visual meaning', () => {
    expect(
      fxFromEvents([
        { kind: 'move', playerId: 'p1' },
        { kind: 'spawn', playerId: 'p1', piece: 'T' },
      ]),
    ).toEqual([]);
  });

  it('turns a hard drop into a trail and a shake', () => {
    const fx = fxFromEvents([
      { kind: 'hardDrop', playerId: 'p1', distance: 10, cells: [{ x: 4, y: 30 }] },
    ]);
    expect(fx.map((f) => f.kind)).toEqual(['trail', 'shake']);
  });

  it('does not shake when the piece was already resting', () => {
    expect(
      fxFromEvents([{ kind: 'hardDrop', playerId: 'p1', distance: 0, cells: [] }]),
    ).toEqual([]);
  });

  it('scales shake with the number of rows cleared', () => {
    const single = fxFromEvents([clear(1)]).find((f) => f.kind === 'shake');
    const fourLines = fxFromEvents([clear(4)]).find((f) => f.kind === 'shake');

    expect(single?.kind).toBe('shake');
    expect(fourLines?.kind).toBe('shake');
    if (single?.kind === 'shake' && fourLines?.kind === 'shake') {
      expect(fourLines.magnitude).toBeGreaterThan(single.magnitude);
    }
  });

  it('adds a pulse only when a combo or back-to-back is live', () => {
    expect(fxFromEvents([clear(1)]).some((f) => f.kind === 'pulse')).toBe(false);
    expect(fxFromEvents([clear(1, { combo: 3 })]).some((f) => f.kind === 'pulse')).toBe(true);
    expect(fxFromEvents([clear(4, { backToBack: true })]).some((f) => f.kind === 'pulse')).toBe(
      true,
    );
  });

  it('caps shake magnitude so long drops stay readable', () => {
    const fx = fxFromEvents([
      { kind: 'hardDrop', playerId: 'p1', distance: 40, cells: [] },
    ]);
    const shake = fx.find((f) => f.kind === 'shake');
    if (shake?.kind === 'shake') expect(shake.magnitude).toBeLessThanOrEqual(9);
  });

  it('emits a level surge on level up', () => {
    expect(fxFromEvents([{ kind: 'levelUp', playerId: null, level: 3 }])).toEqual([
      { kind: 'levelSurge', level: 3 },
    ]);
  });
});

function clear(
  lines: number,
  overrides: { combo?: number; backToBack?: boolean; perfectClear?: boolean } = {},
): GameEvent {
  return {
    kind: 'lineClear',
    playerId: 'p1',
    rows: Array.from({ length: lines }, (_, i) => 39 - i),
    tSpin: 'none',
    backToBack: overrides.backToBack ?? false,
    combo: overrides.combo ?? 0,
    perfectClear: overrides.perfectClear ?? false,
  };
}
