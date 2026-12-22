import { cellIndex, cloneGrid, createGrid, type Grid } from './board';
import { nextInt, type Rng } from './rng';
import { isDifficult, type TSpin } from './scoring';

/** Board value for a garbage cell; piece values occupy 1-7. */
export const GARBAGE_CELL = 8;

/**
 * Attack table for versus play. Classic versus ignores it; War routes the result to
 * the opposing boards.
 */
const BASE_ATTACK: Record<TSpin, readonly number[]> = {
  none: [0, 0, 1, 2, 4],
  mini: [0, 0, 1, 1, 1],
  full: [0, 2, 4, 6, 6],
};

const COMBO_BONUS: readonly number[] = [0, 0, 1, 1, 1, 2, 2, 3, 3, 4, 4, 4, 5];
const PERFECT_CLEAR_ATTACK = 10;

export function attackLines(
  lines: number,
  tSpin: TSpin,
  combo: number,
  backToBack: boolean,
  perfectClear: boolean,
): number {
  if (lines === 0) return 0;

  const base = BASE_ATTACK[tSpin];
  // Garbage can complete rows, so more than four can clear at once; four lines is the cap.
  let attack = base[Math.min(lines, base.length - 1)] as number;
  if (backToBack && isDifficult(lines, tSpin)) attack += 1;
  attack += COMBO_BONUS[Math.min(combo, COMBO_BONUS.length - 1)] as number;
  if (perfectClear) attack += PERFECT_CLEAR_ATTACK;

  return attack;
}

/**
 * Pushes the stack up and inserts garbage rows beneath it, all sharing one hole column.
 * The hole is drawn from a dedicated RNG so garbage never shifts the piece sequence.
 */
export function insertGarbage(grid: Grid, lines: number, rng: Rng): Grid {
  if (lines <= 0) return grid;

  const { width, height } = grid.dimensions;
  const rows = Math.min(lines, height);
  const next = createGrid(grid.dimensions);
  const hole = nextInt(rng, width);

  for (let y = 0; y < height - rows; y++) {
    for (let x = 0; x < width; x++) {
      next.cells[cellIndex(grid.dimensions, x, y)] = grid.cells[
        cellIndex(grid.dimensions, x, y + rows)
      ] as number;
    }
  }

  for (let y = height - rows; y < height; y++) {
    for (let x = 0; x < width; x++) {
      next.cells[cellIndex(grid.dimensions, x, y)] = x === hole ? 0 : GARBAGE_CELL;
    }
  }

  return next;
}

/** The highest row holding anything, or null on a bare board. */
function topOccupiedRow(grid: Grid): number | null {
  const { width, height } = grid.dimensions;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (grid.cells[cellIndex(grid.dimensions, x, y)] !== 0) return y;
    }
  }
  return null;
}

/**
 * Slides each of the topmost occupied rows one column left or right, wrapping. Every row
 * keeps its own cells, so none can fill or empty; what it opens is holes underneath.
 */
export function shakeTopRows(grid: Grid, rows: number, rng: Rng): Grid {
  const top = topOccupiedRow(grid);
  if (top === null) return grid;

  const { width, height } = grid.dimensions;
  const next = cloneGrid(grid);
  const last = Math.min(top + rows - 1, height - 1);

  for (let y = top; y <= last; y++) {
    const shift = nextInt(rng, 2) === 0 ? -1 : 1;
    for (let x = 0; x < width; x++) {
      const from = (x - shift + width) % width;
      next.cells[cellIndex(grid.dimensions, x, y)] = grid.cells[
        cellIndex(grid.dimensions, from, y)
      ] as number;
    }
  }
  return next;
}

/** The first occupied row in a column, or the floor when nothing is stacked there. */function columnTop(grid: Grid, x: number): number {
  const { height } = grid.dimensions;
  for (let y = 0; y < height; y++) {
    if (grid.cells[cellIndex(grid.dimensions, x, y)] !== 0) return y;
  }
  return height;
}

export interface OnTopResult {
  grid: Grid;
  /** True when a column could not take its share, which tops the board out. */
  overflowed: boolean;
}

/**
 * Rains loose cells onto the stack from above. Each settles on its own column, so the pile
 * follows whatever shape the board is already in rather than laying flat bars across it.
 * One column is spared per line, which is what stops a single well clearing the lot.
 */
export function dropOnTop(grid: Grid, lines: number, rng: Rng): OnTopResult {
  if (lines <= 0) return { grid, overflowed: false };

  const { width } = grid.dimensions;
  const next = cloneGrid(grid);
  let overflowed = false;

  const share = new Array<number>(width).fill(lines);
  for (let line = 0; line < lines; line++) share[nextInt(rng, width)] -= 1;

  for (let x = 0; x < width; x++) {
    const top = columnTop(grid, x);
    for (let i = 0; i < (share[x] as number); i++) {
      const y = top - 1 - i;
      if (y < 0) {
        overflowed = true;
        break;
      }
      next.cells[cellIndex(grid.dimensions, x, y)] = GARBAGE_CELL;
    }
  }

  return { grid: next, overflowed };
}
