import type { BoardSnapshot } from '@neonfall/core/engine/snapshot';
import type { GameEvent } from '@neonfall/core/engine/events';

/** Anything that moves locked cells after the lock, so its coordinates no longer describe the stack. */
const RESHAPING: ReadonlySet<GameEvent['kind']> = new Set(['lineClear', 'garbage', 'cosmicImpact', 'powerFired']);

/**
 * Whether a lock in these events left a new covered hole: a piece cell with an empty cell below it,
 * in a column that had nothing above the piece. Reads only the public board after the events.
 */
export function createsHole(board: Pick<BoardSnapshot, 'dimensions' | 'cells'>, events: readonly GameEvent[]): boolean {
  if (events.some((event) => RESHAPING.has(event.kind))) return false;
  const { width, height } = board.dimensions;
  const filled = (x: number, y: number): boolean => board.cells[y * width + x] !== 0;
  return events.some((event) => {
    if (event.kind !== 'lock' || !event.cells.every((cell) => filled(cell.x, cell.y))) return false;
    const piece = new Set(event.cells.map((cell) => cell.y * width + cell.x));
    return event.cells.some((cell) => {
      const below = cell.y + 1;
      if (below >= height || filled(cell.x, below)) return false;
      for (let y = 0; y < cell.y; y++) {
        if (filled(cell.x, y) && !piece.has(y * width + cell.x)) return false;
      }
      return true;
    });
  });
}
