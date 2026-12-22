import { cellIndex, createGrid, packCell } from '@neonfall/core/engine/board';
import { PIECE_CELL_VALUE } from '@neonfall/core/engine/pieces';
import {
  createTacticsState, TACTICS_BOARD, TACTICS_DANGER_ROWS, type TacticsAction, type TacticsState,
} from '@neonfall/core/engine/tactics';
import type { TacticsFrame } from '@/render/TacticsRenderer';
import {
  draftAwards, draftBlowPreview, draftBurnPreview, draftGhost, pieceCells, startDraft, type TacticsDraft,
} from '../../tactics/draft';
import { pieceLetter } from './diagrams';

/** The visible well, top to bottom: upper case is player 1's block, lower case player 2's. */
const ROWS = [
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '..........',
  '.........i',
  '......OO.i',
  'j.....OOzi',
  'jjj...TTzi',
] as const;

/** A mid-game moment on the real Tactics well: player 1's turn, with an L that would clear the bottom row. */
export function tourState(): TacticsState {
  const grid = createGrid(TACTICS_BOARD);
  const { visibleTop } = grid.dimensions;
  ROWS.forEach((row, y) => [...row].forEach((letter, x) => {
    if (letter === '.') return;
    const owner = letter === letter.toUpperCase() ? 1 : 2;
    grid.cells[cellIndex(grid.dimensions, x, visibleTop + y)] = packCell(PIECE_CELL_VALUE[pieceLetter(letter.toUpperCase())], owner);
  }));
  const base = createTacticsState({ seed: 7, players: 2, piecesPerPlayer: 10 });
  return { ...base, grid, market: ['L', 'S', 'O'], holds: ['I', 'T'], scores: [14, 9], heat: 2, pot: 6 };
}

export function tourDraft(state: TacticsState, action: TacticsAction = 'build'): TacticsDraft {
  const draft = startDraft(state, 0, false, action);
  if (!draft) throw new Error('The tour piece cannot enter');
  return draft;
}

/** What the board draws for that moment, built the way the game table builds it. */
export function tourFrame(action: TacticsAction = 'build'): TacticsFrame {
  const state = tourState();
  const draft = tourDraft(state, action);
  const burn = draftBurnPreview(state, draft);
  const blow = draftBlowPreview(state, draft);
  return {
    grid: state.grid,
    dangerRows: TACTICS_DANGER_ROWS,
    piece: { cells: pieceCells(draft.piece), type: draft.piece.type, seat: 0 },
    ghost: draftGhost(state, draft),
    burnTargets: burn?.targets ?? null,
    burnFalling: burn?.falling ?? null,
    blow,
  };
}

/** The points each score chip previews for the pictured drop. */
export function tourAwards(action: TacticsAction = 'build'): number[] {
  const state = tourState();
  return draftAwards(state, tourDraft(state, action));
}
