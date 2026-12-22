import { describe, expect, it } from 'vitest';
import type { InputAction } from './actions';
import { absoluteCells, cellIndex, dropDistance } from './board';
import { EXTENDED_BOARD, STANDARD_BOARD } from './constants';
import { createGameMode } from './modes';
import { PIECE_TYPES, spawnPosition, type PieceType } from './pieces';
import { tickBoard } from './reducer';
import { createBoardState, type BoardState } from './state';
import { LOCK_DELAY_TICKS } from './timing';
import { active, advance, fillRow, pilotOfIndex, soloState, soloTick } from './__tests__/support';

const MARATHON = createGameMode('marathon');

function queued(type: PieceType): BoardState {
  const state = soloState(MARATHON, 42);
  pilotOfIndex(state).queue[0] = { type, power: null };
  return state;
}

function spawned(type: PieceType = 'T'): BoardState {
  return soloTick(queued(type)).state;
}

function expectDropPoints(state: BoardState, credit: number): BoardState {
  const pilot = pilotOfIndex(state);
  const piece = pilot.active!;
  const distance = dropDistance(state.grid, piece.type, piece.rotation, piece.x, piece.y);
  const result = soloTick(state, ['hardDrop']);
  const points = (distance + credit) * 2;
  expect(result.state.stats.score - state.stats.score).toBe(points);
  expect(pilotOfIndex(result.state).stats.score - pilot.stats.score).toBe(points);
  expect(result.events.find((event) => event.kind === 'hardDrop')).toMatchObject({ distance });
  return result.state;
}

describe('visible spawn lifecycle', () => {
  it.each(PIECE_TYPES)('spawns %s fully inside the first two visible rows without awarding points', (type) => {
    const state = spawned(type);
    const piece = active(state)!;
    const cells = absoluteCells(type, piece.rotation, piece.x, piece.y);
    expect(state.status).toBe('playing');
    expect(state.stats.score).toBe(0);
    expect(pilotOfIndex(state).stats.score).toBe(0);
    expect(Math.min(...cells.map((cell) => cell.y))).toBe(STANDARD_BOARD.visibleTop);
    expect(Math.max(...cells.map((cell) => cell.y))).toBeLessThanOrEqual(STANDARD_BOARD.visibleTop + 1);
  });

  it('leaves the original last-row spawn playable and steerable when the second row is occupied', () => {
    const state = queued('T');
    fillRow(state, STANDARD_BOARD.visibleTop + 1, [0]);
    const start = soloTick(state).state;
    expect(active(start)).toMatchObject(spawnPosition('T', STANDARD_BOARD));
    expect(start.status).toBe('playing');
    expect(pilotOfIndex(start).spawnDropRows).toBe(0);

    const moved = soloTick(start, ['moveLeft']).state;
    expect(active(moved)!.x).toBe(active(start)!.x - 1);
    expect(moved.status).toBe('playing');
    expectDropPoints(moved, 0);
  });

  it('keeps block-out when both positions are blocked', () => {
    const state = queued('T');
    fillRow(state, STANDARD_BOARD.visibleTop);
    fillRow(state, STANDARD_BOARD.visibleTop + 1);
    const result = soloTick(state);
    expect(result.state.endReason).toBe('blockOut');
    expect(pilotOfIndex(result.state).spawnDropRows).toBe(0);
    expect(result.state.stats.score).toBe(0);
  });

  it('keeps block-out when the original hidden entry is blocked but the lower position is clear', () => {
    const state = queued('T');
    const original = spawnPosition('T', STANDARD_BOARD);
    state.grid.cells[cellIndex(STANDARD_BOARD, original.x + 1, original.y)] = 1;
    expect(soloTick(state).state.endReason).toBe('blockOut');
  });

  it.each([0, 18])('uses visible entry after a line clear with %i explicit delay ticks', (delay) => {
    const state = queued('O');
    state.clearDelayTicks = delay;
    pilotOfIndex(state).queue[1] = { type: 'T', power: null };
    fillRow(state, STANDARD_BOARD.height - 1, [4, 5]);
    const cleared = soloTick(soloTick(state).state, ['hardDrop']).state;
    expect(cleared.stats.lines).toBe(1);
    expect(cleared.clearDelay).toBe(delay);
    const next = advance(cleared, delay);
    const piece = active(next)!;
    expect(piece).toMatchObject({ type: 'T', rotation: 0, y: STANDARD_BOARD.visibleTop });
    expect(pilotOfIndex(next).spawnDropRows).toBe(1);
  });

  it('does not treat another co-op pilot in the lower entry as settled blocks', () => {
    const state = createBoardState({
      mode: MARATHON,
      seed: 42,
      dimensions: EXTENDED_BOARD,
      seats: [{ playerId: 'p1' }, { playerId: 'p2' }],
    });
    const entry = spawnPosition('T', EXTENDED_BOARD, 1, 2);
    state.pilots[0].active = { type: 'T', rotation: 0, x: entry.x, y: entry.y + 1 };
    state.pilots[1].queue[0] = { type: 'T', power: null };
    const next = tickBoard(state).state;
    expect(next.status).toBe('playing');
    expect(next.pilots[1].active).toEqual(next.pilots[0].active);
    expect(next.pilots[1].spawnDropRows).toBe(1);
  });
});

describe('hard-drop spawn credit', () => {
  it.each(PIECE_TYPES)('preserves original straight-drop points for an immediate %s drop', (type) => {
    const start = spawned(type);
    const original = spawnPosition(type, STANDARD_BOARD);
    const originalDistance = dropDistance(start.grid, type, 0, original.x, original.y);
    expect(pilotOfIndex(start).spawnDropRows).toBe(type === 'I' ? 0 : 1);
    const dropped = expectDropPoints(start, type === 'I' ? 0 : 1);
    expect(dropped.stats.score).toBe(originalDistance * 2);
    expect(start.stats.score).toBe(0);
    expect(pilotOfIndex(start).spawnDropRows).toBe(type === 'I' ? 0 : 1);
  });

  it.each([
    ['moveLeft', 'moveRight'],
    ['rotateCw', 'rotateCcw'],
    ['softDropStart', 'softDropStop'],
  ] satisfies InputAction[][])('retains credit without downward movement: %j', (...actions) => {
    const start = spawned();
    const moved = soloTick(start, actions).state;
    expect(active(moved)!.y).toBe(active(start)!.y);
    expect(pilotOfIndex(moved).spawnDropRows).toBe(1);
    expectDropPoints(moved, 1);
  });

  it('cancels credit on the first gravity descent', () => {
    const start = spawned();
    const hovered = advance(start, 58);
    expect(active(hovered)!.y).toBe(active(start)!.y);
    expect(pilotOfIndex(hovered).spawnDropRows).toBe(1);
    const fallen = advance(hovered, 1);
    expect(active(fallen)!.y).toBe(active(start)!.y + 1);
    expect(pilotOfIndex(fallen).spawnDropRows).toBe(0);
    expectDropPoints(fallen, 0);
  });

  it.each(['S', 'Z', 'I'] as const)('preserves %s spawn credit and score through stable turns', (type) => {
    const start = spawned(type);
    const pilot = pilotOfIndex(start);
    pilot.config = { ...pilot.config, rotationMode: 'stable' };
    const credit = pilot.spawnDropRows;
    const baseline = expectDropPoints(start, credit).stats.score;
    for (const actions of [
      ['rotateCw', 'rotateCw'],
      ['rotateCcw', 'rotateCcw'],
      ['rotateFlip', 'rotateFlip'],
      ['rotateCw', 'rotateCw', 'rotateCw', 'rotateCw'],
    ] satisfies InputAction[][]) {
      const turned = soloTick(start, actions).state;
      expect(pilotOfIndex(turned).spawnDropRows).toBe(credit);
      expect(turned.stats.score).toBe(0);
      expect(expectDropPoints(turned, credit).stats.score).toBe(baseline);
    }
  });

  it('still clears stable-mode spawn credit on a real downward kick', () => {
    const start = spawned('Z');
    const pilot = pilotOfIndex(start);
    pilot.config = { ...pilot.config, rotationMode: 'stable' };
    const { x, y } = active(start)!;
    for (const [column, row] of [[x + 1, y + 2], [x, y + 1]] as const) {
      start.grid.cells[cellIndex(STANDARD_BOARD, column, row)] = 1;
    }
    const result = soloTick(start, ['rotateCw']);
    expect(result.events).toContainEqual({ kind: 'rotate', playerId: pilot.playerId, kicked: true });
    expect(active(result.state)!.y).toBe(y + 2);
    expect(pilotOfIndex(result.state).spawnDropRows).toBe(0);
    expectDropPoints(result.state, 0);
  });

  it('cancels credit on a successful direct soft drop', () => {
    const down = soloTick(spawned(), ['moveDown']).state;
    expect(pilotOfIndex(down).spawnDropRows).toBe(0);
    expect(down.stats.score).toBe(1);
    expectDropPoints(down, 0);
  });

  it('cancels credit when continuous soft drop actually descends, not just when enabled', () => {
    const start = spawned();
    const enabled = soloTick(start, ['softDropStart']).state;
    expect(active(enabled)!.y).toBe(active(start)!.y);
    expect(pilotOfIndex(enabled).spawnDropRows).toBe(1);
    const down = advance(enabled, 3);
    expect(active(down)!.y).toBeGreaterThan(active(start)!.y);
    expect(pilotOfIndex(down).spawnDropRows).toBe(0);
    expectDropPoints(down, 0);
  });

  it('retains credit after a blocked move and pays it once on a zero-distance hard drop', () => {
    const state = queued('T');
    fillRow(state, STANDARD_BOARD.visibleTop + 2, [0]);
    const start = soloTick(state).state;
    const blocked = soloTick(start, ['moveDown']).state;
    expect(active(blocked)!.y).toBe(active(start)!.y);
    expect(blocked.stats.score).toBe(0);
    expect(pilotOfIndex(blocked).ghostY).toBe(active(blocked)!.y);
    expect(pilotOfIndex(blocked).spawnDropRows).toBe(1);
    const dropped = expectDropPoints(blocked, 1);
    expect(dropped.stats.score).toBe(2);
    expect(dropped.endReason).toBe('blockOut');
    expect(soloTick(dropped, ['hardDrop']).state.stats.score).toBe(2);
  });

  it('does not award pending credit when a piece locks automatically', () => {
    const state = queued('T');
    fillRow(state, STANDARD_BOARD.visibleTop + 2, [0]);
    const start = soloTick(state).state;
    expect(pilotOfIndex(start).spawnDropRows).toBe(1);
    const locked = advance(start, LOCK_DELAY_TICKS);
    expect(locked.stats.piecesPlaced).toBe(1);
    expect(locked.stats.score).toBe(0);
    expect(pilotOfIndex(locked).spawnDropRows).toBe(0);
  });

  it('cancels credit on a downward kick', () => {
    const start = spawned();
    const { x, y } = active(start)!;
    // Non-descending 0->R kicks are blocked; only the down-and-left kick fits.
    for (const [cx, cy] of [[x + 1, y + 2], [x, y]] as const) {
      start.grid.cells[cellIndex(STANDARD_BOARD, cx, cy)] = 1;
    }
    const rotated = soloTick(start, ['rotateCw']).state;
    expect(active(rotated)).toMatchObject({ rotation: 1, x: x - 1, y: y + 2 });
    expect(pilotOfIndex(rotated).spawnDropRows).toBe(0);
    expectDropPoints(rotated, 0);
  });

  it('does not restore credit when an upward kick takes a descended piece above its spawn row', () => {
    const start = soloTick(spawned(), ['rotateCw', 'moveDown']).state;
    const { x, y } = active(start)!;
    // Only the upward R->0 kick fits after an earlier descent.
    for (const [cx, cy] of [[x, y + 1], [x + 3, y + 1], [x + 3, y + 2]] as const) {
      start.grid.cells[cellIndex(STANDARD_BOARD, cx, cy)] = 1;
    }
    const rotated = soloTick(start, ['rotateCcw']).state;
    expect(active(rotated)).toMatchObject({ rotation: 0, x, y: y - 2 });
    expect(pilotOfIndex(rotated).spawnDropRows).toBe(0);
  });

  it('recalculates credit on hold rather than accumulating or banking it', () => {
    const state = queued('T');
    pilotOfIndex(state).queue[1] = { type: 'O', power: null };
    const held = soloTick(soloTick(state).state, ['hold']).state;
    expect(active(held)!.type).toBe('O');
    expect(pilotOfIndex(held).spawnDropRows).toBe(1);
    expect(held.stats.score).toBe(0);
    const dropped = expectDropPoints(held, 1);
    const moved = soloTick(dropped, ['moveDown']).state;
    const swapped = soloTick(moved, ['hold']).state;
    expect(active(swapped)!.type).toBe('T');
    expect(pilotOfIndex(swapped).spawnDropRows).toBe(1);
    expectDropPoints(swapped, 1);
  });

  it('gives no credit when hold brings out an I', () => {
    const state = queued('T');
    pilotOfIndex(state).hold = 'I';
    const held = soloTick(soloTick(state).state, ['hold']).state;
    expect(active(held)!.type).toBe('I');
    expect(pilotOfIndex(held).spawnDropRows).toBe(0);
    expectDropPoints(held, 0);
  });

  it('re-evaluates a crowded fallback on hold', () => {
    const state = queued('I');
    pilotOfIndex(state).hold = 'T';
    fillRow(state, STANDARD_BOARD.visibleTop + 1, [0]);
    const held = soloTick(soloTick(state).state, ['hold']).state;
    expect(active(held)).toMatchObject({ type: 'T', ...spawnPosition('T', STANDARD_BOARD) });
    expect(pilotOfIndex(held).spawnDropRows).toBe(0);
  });

  it('starts each successive piece with only its own pending credit', () => {
    const state = queued('T');
    pilotOfIndex(state).queue[1] = { type: 'O', power: null };
    pilotOfIndex(state).queue[2] = { type: 'I', power: null };
    const first = soloTick(state).state;
    const second = expectDropPoints(first, 1);
    expect(active(second)!.type).toBe('O');
    expect(pilotOfIndex(second).spawnDropRows).toBe(1);
    const third = expectDropPoints(second, 1);
    expect(active(third)!.type).toBe('I');
    expect(pilotOfIndex(third).spawnDropRows).toBe(0);
    expectDropPoints(third, 0);
  });

  it('keeps credit and scoring independent for co-op pilots', () => {
    const state = createBoardState({
      mode: MARATHON,
      seed: 42,
      dimensions: EXTENDED_BOARD,
      seats: [{ playerId: 'p1' }, { playerId: 'p2' }],
    });
    for (const pilot of state.pilots) pilot.queue[0] = { type: 'T', power: null };
    const start = tickBoard(state).state;
    const down = tickBoard(start, [{ playerId: 'p1', actions: ['moveDown'] }]).state;
    expect(down.pilots.map((pilot) => pilot.spawnDropRows)).toEqual([0, 1]);
    const distances = down.pilots.map((pilot) => pilot.ghostY - pilot.active!.y);
    const dropped = tickBoard(down, [
      { playerId: 'p1', actions: ['hardDrop'] },
      { playerId: 'p2', actions: ['hardDrop'] },
    ]).state;
    expect(dropped.pilots.map((pilot) => pilot.stats.score)).toEqual([
      1 + distances[0]! * 2,
      (distances[1]! + 1) * 2,
    ]);
    expect(dropped.stats.score).toBe(dropped.pilots.reduce((sum, pilot) => sum + pilot.stats.score, 0));
  });
});
