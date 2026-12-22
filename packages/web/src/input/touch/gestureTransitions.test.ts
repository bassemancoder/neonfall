import { describe, expect, it } from 'vitest';
import { cellAt, cellIndex, collides } from '@neonfall/core/engine/board';
import { createGameMode } from '@neonfall/core/engine/modes';
import { tickBoard } from '@neonfall/core/engine/reducer';
import { createBoardState } from '@neonfall/core/engine/state';
import { createGestureState, resolveGesture, type GestureFrame } from './gestureLogic';
import { DEFAULT_INPUT_SETTINGS as settings } from '../settings';

const COLUMN = 32;
const DOWN = settings.dragCellPixels * 3;

function gesture() {
  const state = createGestureState();
  const step = (frame: Partial<GestureFrame>) => resolveGesture(state, {
    first: false, last: false, mx: 0, my: 0, vy: 0, dy: 0, touches: 1, x: 200, y: 200,
    ...frame,
  }, settings, null, COLUMN);
  step({ first: true });
  return { state, step };
}

describe('downward-to-sideways touch steering', () => {
  it.each([-1, 1])('turns sideways at the selected row without lifting (%i)', (direction) => {
    const { state, step } = gesture();
    expect(step({ my: DOWN, dy: 1 })).toEqual(['moveDown', 'moveDown', 'moveDown']);
    const action = direction > 0 ? 'moveRight' : 'moveLeft';
    expect(step({ mx: direction * COLUMN * 2, my: DOWN })).toEqual([action, action]);
    expect(state.active).toBe(true);
    expect(state.axis).toBe('x');
    expect(step({ last: true, mx: direction * COLUMN * 2, my: DOWN })).toEqual([]);
  });

  it.each([-1, 1])('accumulates a gradual turn without carrying earlier downward drift (%i)', (direction) => {
    const { step } = gesture();
    for (let row = 1; row <= 3; row++) {
      expect(step({ mx: row * 8, my: settings.dragCellPixels * row, dy: 1 })).toEqual(['moveDown']);
    }
    const actions = [];
    for (let distance = 2; distance <= COLUMN; distance += 2) {
      actions.push(...step({ mx: 24 + direction * distance, my: DOWN }));
    }
    expect(actions).toEqual([direction > 0 ? 'moveRight' : 'moveLeft']);
  });

  it('does not steer from small sideways jitter while the finger rests after descending', () => {
    const { state, step } = gesture();
    step({ my: DOWN, dy: 1 });
    for (const mx of [2, -3, 4, -2, 0]) {
      expect(step({ mx, my: DOWN })).toEqual([]);
    }
    expect(state.axis).toBe('y');
  });

  it('keeps a diagonal descent vertical rather than accumulating sideways drift', () => {
    const { state, step } = gesture();
    for (let row = 1; row <= 6; row++) {
      expect(step({ mx: row * 12, my: settings.dragCellPixels * row, dy: 1 })).toEqual(['moveDown']);
    }
    expect(state.axis).toBe('y');
  });

  it('can still flick to hard drop after lowering and steering', () => {
    const { step } = gesture();
    step({ my: DOWN, dy: 1 });
    step({ mx: COLUMN * 2, my: DOWN });
    expect(step({ mx: COLUMN * 2 + 4, my: DOWN - 30, dy: -1, vy: 1 })).toEqual([]);
    expect(step({
      mx: COLUMN * 2 + 8, my: -settings.hardDropPixels - 10,
      dy: -1, vy: 1, last: true,
    })).toEqual(['hardDrop']);
  });

  it.each([-1, 1])('lowers the actual piece then tucks it beneath an overhang (%i)', (direction) => {
    const { step } = gesture();
    let board = createBoardState({
      mode: createGameMode('marathon'), seed: 1, seats: [{ playerId: 'p1' }],
    });
    board.pilots[0]!.active = { type: 'O', rotation: 0, x: 3, y: 25 };
    const roof = direction > 0 ? [6, 7] : [2, 3];
    for (const x of roof) board.grid.cells[cellIndex(board.grid.dimensions, x, 26)] = 8;
    for (let x = 2; x <= 7; x++) board.grid.cells[cellIndex(board.grid.dimensions, x, 30)] = 8;
    expect(collides(board.grid, 'O', 0, 3 + direction, 25)).toBe(true);

    board = tickBoard(board, [{ playerId: 'p1', actions: step({ my: DOWN, dy: 1 }) }]).state;
    expect(board.pilots[0]!.active).toMatchObject({ x: 3, y: 28 });
    board = tickBoard(board, [{
      playerId: 'p1', actions: step({ mx: direction * COLUMN * 2, my: DOWN }),
    }]).state;
    expect(board.pilots[0]!.active).toEqual({ type: 'O', rotation: 0, x: 3 + direction * 2, y: 28 });
    expect(board.stats.piecesPlaced).toBe(0);
    expect(board.stats.score).toBe(3);
    for (const x of roof) expect(cellAt(board.grid, x, 26)).toBe(8);
    expect(step({ last: true, mx: direction * COLUMN * 2, my: DOWN })).toEqual([]);
  });
});
