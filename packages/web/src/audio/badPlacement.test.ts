import { describe, expect, it } from 'vitest';
import { boardDimensions } from '@neonfall/core/engine/constants';
import type { GameEvent } from '@neonfall/core/engine/events';
import type { Cell } from '@neonfall/core/engine/pieces';
import { createsHole } from './badPlacement';

/** Rows top to bottom; '#' is an older block, 'P' the piece that just locked. */
function scene(rows: readonly string[]) {
  const dimensions = boardDimensions(rows[0]!.length, rows.length, 0);
  const cells = new Uint8Array(dimensions.width * dimensions.height);
  const piece: Cell[] = [];
  rows.forEach((row, y) => [...row].forEach((mark, x) => {
    if (mark !== '.') cells[y * dimensions.width + x] = mark === 'P' ? 3 : 8;
    if (mark === 'P') piece.push({ x, y });
  }));
  const lock: GameEvent = { kind: 'lock', playerId: 'p1', cells: piece };
  return { board: { dimensions, cells }, lock };
}

describe('bad placement detection', () => {
  it('flags a piece left hanging over an empty cell', () => {
    const { board, lock } = scene(['....', 'PPP.', '.P..', '....']);
    expect(createsHole(board, [lock])).toBe(true);
    const ledge = scene(['....', '..PP', '#PP.', '##..']);
    expect(createsHole(ledge.board, [ledge.lock])).toBe(true);
  });

  it('accepts flat landings and pieces that rest on themselves', () => {
    for (const rows of [['....', '....', 'PP..', 'PP..'], ['.P..', '.P..', '.P..', '.P..'], ['....', '.PP.', 'PP#.', '###.']]) {
      const { board, lock } = scene(rows);
      expect(createsHole(board, [lock]), rows.join('/')).toBe(false);
    }
  });

  it('does not count a gap that was already covered, as when tucking under an overhang', () => {
    const { board, lock } = scene(['####', '.PPP', '....', '#...']);
    expect(createsHole(board, [lock])).toBe(false);
  });

  it('stays quiet when the stack moved after the lock or nothing locked', () => {
    const { board, lock } = scene(['....', 'PPP.', '.P..', '....']);
    const clear: GameEvent = {
      kind: 'lineClear', playerId: 'p1', rows: [3], tSpin: 'none', backToBack: false, combo: 0, perfectClear: false,
    };
    expect(createsHole(board, [lock, clear])).toBe(false);
    expect(createsHole(board, [lock, { kind: 'garbage', playerId: null, lines: 1 }])).toBe(false);
    expect(createsHole(board, [{ kind: 'lock', playerId: 'p1', cells: [{ x: 3, y: 3 }] }])).toBe(false);
    expect(createsHole(board, [{ kind: 'hold', playerId: 'p1', piece: 'T' }])).toBe(false);
  });
});
