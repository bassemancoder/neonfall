import { isBlocked, type Grid } from './board';
import type { Rotation } from './pieces';

export type TSpin = 'none' | 'mini' | 'full';

/** Corner offsets within the T piece's 3x3 bounding box. */
const CORNERS = [
  { x: 0, y: 0 },
  { x: 2, y: 0 },
  { x: 0, y: 2 },
  { x: 2, y: 2 },
] as const;

/** Indices into CORNERS for the two corners the T's flat edge faces. */
const FRONT_CORNERS: Record<Rotation, readonly [number, number]> = {
  0: [0, 1],
  1: [1, 3],
  2: [2, 3],
  3: [0, 2],
};

/**
 * Three-corner rule. `kickIndex` promotes a mini to a full T-spin when the piece
 * only fitted via the final kick offset, which is the standard TST/fin exception.
 */
export function detectTSpin(
  grid: Grid,
  rotation: Rotation,
  x: number,
  y: number,
  rotatedLast: boolean,
  kickIndex: number,
): TSpin {
  if (!rotatedLast) return 'none';

  const blocked = CORNERS.map((corner) => isBlocked(grid, x + corner.x, y + corner.y));
  const blockedCount = blocked.filter(Boolean).length;
  if (blockedCount < 3) return 'none';

  const [a, b] = FRONT_CORNERS[rotation];
  if (blocked[a] && blocked[b]) return 'full';
  return kickIndex === 4 ? 'full' : 'mini';
}

const BASE_SCORE: Record<TSpin, readonly number[]> = {
  none: [0, 100, 300, 500, 800],
  mini: [100, 200, 400, 400, 400],
  full: [400, 800, 1200, 1600, 1600],
};

const PERFECT_CLEAR_SCORE: readonly number[] = [0, 800, 1200, 1800, 2000];

/**
 * A piece fills four rows at most, but garbage can complete rows that sit unnoticed until
 * the next lock, so more than four can go at once. The tables stop at four, and reading
 * past the end used to hand back undefined and turn the score into NaN for the rest of the
 * match. Anything beyond four lines is paid as a four-line clear.
 */
function rowIndex(lines: number, table: readonly number[]): number {
  return Math.min(Math.max(lines, 0), table.length - 1);
}

/** Four-line clears and any line-clearing T-spin keep a back-to-back chain alive. */
export function isDifficult(lines: number, tSpin: TSpin): boolean {
  if (lines === 0) return false;
  return lines === 4 || tSpin !== 'none';
}

export interface ClearOutcome {
  lines: number;
  tSpin: TSpin;
  perfectClear: boolean;
  combo: number;
  backToBack: boolean;
  level: number;
}

export function scoreClear(outcome: ClearOutcome): number {
  const { lines, tSpin, perfectClear, combo, backToBack, level } = outcome;

  const base = BASE_SCORE[tSpin];
  let score = (base[rowIndex(lines, base)] as number) * level;
  if (backToBack && isDifficult(lines, tSpin)) score = Math.floor(score * 1.5);
  if (perfectClear) {
    score += (PERFECT_CLEAR_SCORE[rowIndex(lines, PERFECT_CLEAR_SCORE)] as number) * level;
  }
  if (combo > 0 && lines > 0) score += 50 * combo * level;

  return score;
}

export const SOFT_DROP_POINTS_PER_CELL = 1;
export const HARD_DROP_POINTS_PER_CELL = 2;
