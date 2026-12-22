import type { BoardSnapshot } from '@neonfall/core/engine/snapshot';

/** The heartbeat starts once the stack reaches this many rows from the top of the visible well. */
export const DANGER_ROWS = 5;
const MIN_BPM = 70;
const MAX_BPM = 170;

/**
 * How close the locked stack is to the top: 0 below the danger rows, then one fifth more for each
 * row closer, and 1 once it reaches the top visible row or the hidden rows above it.
 */
export function dangerLevel(board: Pick<BoardSnapshot, 'dimensions' | 'cells'>): number {
  const { width, visibleTop } = board.dimensions;
  const first = board.cells.findIndex((cell) => cell !== 0);
  if (first < 0) return 0;
  const rowsFromTop = Math.floor(first / width) - visibleTop;
  return Math.min(1, Math.max(0, (DANGER_ROWS - rowsFromTop) / DANGER_ROWS));
}

/** Tempo for a danger level: 0 when safe, from 70 BPM on the fifth row to 170 at the top. */
export function heartbeatBpm(danger: number): number {
  if (danger <= 0) return 0;
  const first = 1 / DANGER_ROWS;
  return Math.round(MIN_BPM + (MAX_BPM - MIN_BPM) * (danger - first) / (1 - first));
}
