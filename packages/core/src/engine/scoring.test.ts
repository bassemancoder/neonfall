import { describe, expect, it } from 'vitest';
import { cellIndex, createGrid, type Grid } from './board';
import { STANDARD_BOARD } from './constants';
import { attackLines } from './garbage';
import { detectTSpin, isDifficult, scoreClear } from './scoring';

/**
 * T at rotation 2 (pointing down) with its box origin at (3, 37) occupies
 * (4,39), (3,38), (4,38), (5,38). Its four corners are (3,37), (5,37), (3,39), (5,39),
 * and the two "front" corners for this rotation are the bottom pair.
 */
const BOX_X = 3;
const BOX_Y = 37;

function boardWithCorners(corners: Array<[number, number]>): Grid {
  const grid = createGrid(STANDARD_BOARD);
  for (const [x, y] of corners) grid.cells[cellIndex(grid.dimensions, x, y)] = 1;
  return grid;
}

describe('T-spin detection', () => {
  it('requires the last action to be a rotation', () => {
    const board = boardWithCorners([
      [3, 39],
      [5, 39],
      [3, 37],
    ]);
    expect(detectTSpin(board, 2, BOX_X, BOX_Y, false, 0)).toBe('none');
  });

  it('requires at least three occupied corners', () => {
    const board = boardWithCorners([
      [3, 39],
      [5, 39],
    ]);
    expect(detectTSpin(board, 2, BOX_X, BOX_Y, true, 0)).toBe('none');
  });

  it('reports a full T-spin when both front corners are occupied', () => {
    const board = boardWithCorners([
      [3, 39],
      [5, 39],
      [3, 37],
    ]);
    expect(detectTSpin(board, 2, BOX_X, BOX_Y, true, 0)).toBe('full');
  });

  it('reports a mini when only one front corner is occupied', () => {
    const board = boardWithCorners([
      [3, 37],
      [5, 37],
      [3, 39],
    ]);
    expect(detectTSpin(board, 2, BOX_X, BOX_Y, true, 0)).toBe('mini');
  });

  it('promotes a mini to a full T-spin when the final kick was used', () => {
    const board = boardWithCorners([
      [3, 37],
      [5, 37],
      [3, 39],
    ]);
    expect(detectTSpin(board, 2, BOX_X, BOX_Y, true, 4)).toBe('full');
  });

  it('uses the top corners as the front pair at spawn rotation', () => {
    const board = boardWithCorners([
      [3, 37],
      [5, 37],
      [3, 39],
    ]);
    expect(detectTSpin(board, 0, BOX_X, BOX_Y, true, 0)).toBe('full');
  });
});

describe('back-to-back classification', () => {
  it('counts four-line clears and line-clearing T-spins as difficult', () => {
    expect(isDifficult(4, 'none')).toBe(true);
    expect(isDifficult(1, 'full')).toBe(true);
    expect(isDifficult(1, 'mini')).toBe(true);
  });

  it('excludes small ordinary clears and spins that cleared nothing', () => {
    expect(isDifficult(1, 'none')).toBe(false);
    expect(isDifficult(3, 'none')).toBe(false);
    expect(isDifficult(0, 'full')).toBe(false);
  });
});

describe('scoring', () => {
  /*
   * Garbage can complete rows that go unnoticed until the next lock, so a clear is not
   * capped at the four a piece can fill. Reading past the table handed back undefined and
   * poisoned the score for the rest of the match.
   */
  it('pays a clear larger than four lines rather than turning the score to NaN', () => {
    const outcome = {
      tSpin: 'none' as const,
      perfectClear: false,
      combo: 0,
      backToBack: false,
      level: 1,
    };
    const fourLines = scoreClear({ ...outcome, lines: 4 });

    for (const lines of [5, 6, 9]) {
      const score = scoreClear({ ...outcome, lines });
      expect(Number.isFinite(score)).toBe(true);
      expect(score).toBe(fourLines);
    }
  });

  it('pays a perfect clear larger than four lines the same way', () => {
    const score = scoreClear({
      lines: 6,
      tSpin: 'none',
      perfectClear: true,
      combo: 0,
      backToBack: false,
      level: 1,
    });
    expect(Number.isFinite(score)).toBe(true);
  });

  it('sends a finite attack for a clear larger than four lines', () => {
    for (const lines of [4, 5, 8]) {
      expect(Number.isFinite(attackLines(lines, 'none', 0, false, false))).toBe(true);
    }
    expect(attackLines(6, 'none', 0, false, false)).toBe(attackLines(4, 'none', 0, false, false));
  });

  const base = { perfectClear: false, combo: 0, backToBack: false, level: 1 } as const;

  it('awards guideline values for ordinary clears', () => {
    expect(scoreClear({ ...base, lines: 1, tSpin: 'none' })).toBe(100);
    expect(scoreClear({ ...base, lines: 2, tSpin: 'none' })).toBe(300);
    expect(scoreClear({ ...base, lines: 3, tSpin: 'none' })).toBe(500);
    expect(scoreClear({ ...base, lines: 4, tSpin: 'none' })).toBe(800);
  });

  it('scales with level', () => {
    expect(scoreClear({ ...base, lines: 4, tSpin: 'none', level: 5 })).toBe(4000);
  });

  it('applies the back-to-back multiplier only to difficult clears', () => {
    expect(scoreClear({ ...base, lines: 4, tSpin: 'none', backToBack: true })).toBe(1200);
    expect(scoreClear({ ...base, lines: 2, tSpin: 'none', backToBack: true })).toBe(300);
  });

  it('scores T-spins above ordinary clears', () => {
    expect(scoreClear({ ...base, lines: 0, tSpin: 'full' })).toBe(400);
    expect(scoreClear({ ...base, lines: 1, tSpin: 'full' })).toBe(800);
    expect(scoreClear({ ...base, lines: 2, tSpin: 'full' })).toBe(1200);
  });

  it('adds a combo bonus only from the second clear onward', () => {
    expect(scoreClear({ ...base, lines: 1, tSpin: 'none', combo: 0 })).toBe(100);
    expect(scoreClear({ ...base, lines: 1, tSpin: 'none', combo: 2 })).toBe(200);
  });

  it('adds a perfect clear bonus', () => {
    expect(scoreClear({ ...base, lines: 1, tSpin: 'none', perfectClear: true })).toBe(900);
  });
});
