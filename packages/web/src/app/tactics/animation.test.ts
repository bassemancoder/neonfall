import { describe, expect, it } from 'vitest';
import { absoluteCells, cellIndex, packCell, type Grid } from '@neonfall/core/engine/board';
import { PIECE_CELL_VALUE, type PieceType } from '@neonfall/core/engine/pieces';
import {
  applyTacticsTurn, createTacticsState, tacticsPlacements, TACTICS_ANIMATION_MS, type TacticsState, type TacticsTurn,
} from '@neonfall/core/engine/tactics';
import type { TacticsAnimatedCell } from '@/render/TacticsRenderer';
import { tacticsAnimation } from './animation';

const CONFIG = { seed: 1234, players: 2, piecesPerPlayer: 10 };

function withBoard(market: PieceType[], build: (fill: (y: number, xs: number[], owner: number) => void) => void): TacticsState {
  const state = createTacticsState(CONFIG);
  const grid: Grid = { dimensions: state.grid.dimensions, cells: new Uint8Array(state.grid.cells) };
  build((y, xs, owner) => {
    for (const x of xs) grid.cells[cellIndex(grid.dimensions, x, y)] = packCell(PIECE_CELL_VALUE.O, owner + 1);
  });
  return { ...state, grid, market };
}

function landing(state: TacticsState, type: PieceType, cells: string[]) {
  const key = (list: string[]) => [...list].sort().join(' ');
  return tacticsPlacements(state.grid, type).find((placement) =>
    key(absoluteCells(placement.piece.type, placement.piece.rotation, placement.piece.x, placement.piece.y)
      .map(({ x, y }) => `${x},${y}`)) === key(cells))!;
}

function play(state: TacticsState, path: TacticsTurn['path'], burn = false) {
  const result = applyTacticsTurn(state, { turn: state.turn, pick: 0, fromHold: false, path, ...(burn ? { burn: true } : {}) });
  if (!result.ok) throw new Error(result.reason);
  return result;
}

const shown = (cells: readonly TacticsAnimatedCell[]) =>
  cells.filter((cell) => cell.alpha > 0 && cell.scale > 0).map(({ x, y, packed }) => `${x},${y},${packed}`).sort();

function gridCells(grid: Grid): string[] {
  const { width, height, visibleTop } = grid.dimensions;
  const cells: string[] = [];
  for (let y = visibleTop; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const packed = grid.cells[cellIndex(grid.dimensions, x, y)] as number;
      if (packed !== 0) cells.push(`${x},${y},${packed}`);
    }
  }
  return cells.sort();
}

describe('tacticsAnimation', () => {
  it('plays nothing for a turn that only locks a piece', () => {
    const state = createTacticsState(CONFIG);
    expect(tacticsAnimation(state.grid, play(state, []).outcome)).toBeNull();
  });

  it('flashes cleared rows over the locked piece, then settles into the final board', () => {
    const state = withBoard(['I', 'O', 'T'], (fill) => {
      fill(29, [0, 1, 2, 3, 4, 5], 1);
      fill(28, [0], 1);
    });
    const { state: next, outcome } = play(state, ['right', 'right', 'right']);
    const animation = tacticsAnimation(state.grid, outcome)!;
    expect(animation.duration).toBe(TACTICS_ANIMATION_MS);

    const start = animation.frame(0);
    expect(start).toHaveLength(11);
    expect(start.filter((cell) => cell.glow === 'flash').map((cell) => cell.y)).toEqual(new Array(10).fill(29));
    expect(start.find((cell) => cell.y === 28)).toMatchObject({ x: 0, glow: null, alpha: 1 });

    const falling = animation.frame(TACTICS_ANIMATION_MS * 0.875);
    expect(falling).toHaveLength(1);
    expect(falling[0]!.y).toBeGreaterThan(28);
    expect(falling[0]!.y).toBeLessThan(29);
    // The block settling into the cleared row carries its arrow while it moves, and only then.
    expect(falling[0]!.arrow).toBe('down');
    expect(start.some((cell) => cell.arrow)).toBe(false);
    expect(animation.frame(TACTICS_ANIMATION_MS).some((cell) => cell.arrow)).toBe(false);
    expect(shown(animation.frame(TACTICS_ANIMATION_MS))).toEqual(gridCells(next.grid));
  });

  it('burns the piece and its neighbours, then drops what sat above them', () => {
    const state = withBoard(['O', 'I', 'T'], (fill) => {
      fill(29, [0], 1);
      fill(28, [0], 1);
      fill(27, [0], 0);
    });
    const landed = landing(state, 'O', ['1,28', '2,28', '1,29', '2,29']);
    const { state: next, outcome } = play(state, landed.path, true);
    expect(outcome.burned).toEqual([{ x: 0, y: 28 }, { x: 0, y: 29 }]);
    const animation = tacticsAnimation(state.grid, outcome)!;
    expect(animation.duration).toBe(TACTICS_ANIMATION_MS);

    const start = animation.frame(0);
    expect(start.filter((cell) => cell.glow === 'burn').map(({ x, y }) => `${x},${y}`).sort())
      .toEqual(['0,28', '0,29', '1,28', '1,29', '2,28', '2,29']);
    expect(start.filter((cell) => cell.glow === null)).toEqual([expect.objectContaining({ x: 0, y: 27, arrow: 'down' })]);
    expect(start.filter((cell) => cell.glow === 'burn').some((cell) => cell.arrow)).toBe(false);

    const fall = animation.frame(animation.duration * 0.75);
    expect(fall).toHaveLength(1);
    expect(fall[0]!.y).toBeGreaterThan(27);
    expect(fall[0]!.y).toBeLessThan(29);
    expect(fall[0]!.arrow).toBe('down');
    expect(animation.frame(TACTICS_ANIMATION_MS).some((cell) => cell.arrow)).toBe(false);
    expect(shown(animation.frame(TACTICS_ANIMATION_MS))).toEqual(gridCells(next.grid));
  });

  it('stretches the stages it has over the same length when nothing falls', () => {
    const empty = createTacticsState(CONFIG);
    const burnt = tacticsAnimation(empty.grid, play(empty, [], true).outcome)!;
    expect(burnt.duration).toBe(TACTICS_ANIMATION_MS);
    expect(burnt.frame(TACTICS_ANIMATION_MS * 0.9).every((cell) => cell.glow === 'burn')).toBe(true);
    expect(burnt.frame(burnt.duration)).toEqual([]);

    const state = withBoard(['I', 'O', 'T'], (fill) => fill(29, [0, 1, 2, 3, 4, 5], 1));
    const cleared = tacticsAnimation(state.grid, play(state, ['right', 'right', 'right']).outcome)!;
    expect(cleared.duration).toBe(TACTICS_ANIMATION_MS);
    expect(cleared.frame(0).filter((cell) => cell.glow === 'flash')).toHaveLength(10);
    expect(cleared.frame(cleared.duration)).toEqual([]);
  });

  it('plays the rows a burn completes after the fall', () => {
    const state = withBoard(['O', 'I', 'T'], (fill) => {
      fill(29, [1, 2, 3, 4, 5, 6, 7, 8, 9], 1);
      fill(28, [1], 1);
      fill(27, [0], 1);
      fill(26, [0], 1);
      fill(25, [0], 0);
      fill(24, [9], 1);
    });
    const landed = landing(state, 'O', ['1,26', '2,26', '1,27', '2,27']);
    const { state: next, outcome } = play(state, landed.path, true);
    expect(outcome.clearedRows).toEqual([29]);
    const animation = tacticsAnimation(state.grid, outcome)!;
    expect(animation.duration).toBe(TACTICS_ANIMATION_MS);

    expect(animation.frame(animation.duration * 0.6).filter((cell) => cell.glow === 'flash')).toHaveLength(10);
    expect(shown(animation.frame(TACTICS_ANIMATION_MS))).toEqual(gridCells(next.grid));
  });

  it('slides the shoved rows, knocks the wall block out, then drops what lost its support', () => {
    const state = withBoard(['O', 'I', 'T'], (fill) => {
      fill(27, [5], 1);
      fill(28, [0, 1, 2, 5, 6], 1);
      fill(29, [0, 1, 2, 6], 1);
    });
    const landed = landing(state, 'O', ['3,28', '4,28', '3,29', '4,29']);
    const result = applyTacticsTurn(state, { turn: state.turn, pick: 0, fromHold: false, path: landed.path, blow: true });
    if (!result.ok) throw new Error(result.reason);
    const animation = tacticsAnimation(state.grid, result.outcome)!;
    expect(animation.duration).toBe(TACTICS_ANIMATION_MS);

    const start = animation.frame(0);
    expect(start.filter((cell) => cell.glow === 'blow').map(({ x, y }) => `${x},${y}`).sort())
      .toEqual(['0,28', '0,29', '3,28', '3,29', '4,28', '4,29']);
    const sliding = animation.frame(TACTICS_ANIMATION_MS * 0.2);
    const knocked = sliding.filter((cell) => cell.glow === 'blow' && cell.alpha < 1);
    expect(knocked.every((cell) => cell.x < 0)).toBe(true);
    expect(sliding.some((cell) => cell.y === 28 && cell.x > 5 && cell.x < 6)).toBe(true);
    // Every block on the move points where it is going: the left run and the knocked wall block left,
    // the right run right, and the block left without support down.
    const arrows = (frame: readonly TacticsAnimatedCell[]) =>
      frame.filter((cell) => cell.arrow).map((cell) => `${Math.round(cell.y)}:${cell.arrow}`).sort();
    expect(knocked.every((cell) => cell.arrow === 'left')).toBe(true);
    expect(arrows(sliding)).toEqual(['27:down', '28:left', '28:left', '28:left', '28:right', '28:right', '29:left', '29:left', '29:left']);
    const dropping = animation.frame(TACTICS_ANIMATION_MS * 0.75);
    expect(dropping.filter((cell) => cell.arrow).every((cell) => cell.arrow === 'down')).toBe(true);
    expect(dropping.some((cell) => cell.arrow === 'down')).toBe(true);
    expect(animation.frame(TACTICS_ANIMATION_MS).some((cell) => cell.arrow)).toBe(false);
    expect(shown(animation.frame(TACTICS_ANIMATION_MS))).toEqual(gridCells(result.state.grid));
  });
});
