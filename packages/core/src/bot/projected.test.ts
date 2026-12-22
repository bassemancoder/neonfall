import { describe, expect, it } from 'vitest';
import type { InputAction } from '../engine/actions';
import { absoluteCells, createGrid, type Grid } from '../engine/board';
import { STANDARD_BOARD } from '../engine/constants';
import { createGameMode } from '../engine/modes';
import { PIECE_TYPES, type PieceType } from '../engine/pieces';
import { tickBoard } from '../engine/reducer';
import { createRng } from '../engine/rng';
import { toBoardSnapshot } from '../engine/snapshot';
import { createBoardState, type BoardState } from '../engine/state';
import { LOCK_DELAY_TICKS } from '../engine/timing';
import { HeuristicBot } from './HeuristicBot';
import { placementCells, reachablePlacements, spawnPose, type Placement } from './placement';
import { botProfile } from './profiles';
import { choosePlacement } from './search';
import type { BotDifficulty } from './types';

const FLOOR = STANDARD_BOARD.height - 1;
const WIDTH = STANDARD_BOARD.width;

/** A floor row with one open cell: no flat piece fills it, a single projected cube does. */
function pinhole(column = 4): Grid {
  const grid = createGrid(STANDARD_BOARD);
  for (let x = 0; x < WIDTH; x++) if (x !== column) grid.cells[FLOOR * WIDTH + x] = 1;
  return grid;
}

function landing(placement: Placement): string {
  return placementCells(placement)
    .map((cell) => (placement.y + cell.y) * WIDTH + placement.x + cell.x)
    .sort((a, b) => a - b)
    .join(',');
}

function drive(grid: Grid, type: PieceType, difficulty: BotDifficulty): { state: BoardState; inputs: InputAction[] } {
  let state = createBoardState({
    mode: createGameMode('marathon'), seed: 11, seats: [{ playerId: 'p1' }], blockGeometry: 'projected3d',
  });
  state.grid = grid;
  state.pilots[0]!.active = { type, ...spawnPose(type, grid, 0, 1), projectedOrientation: 0 };
  state.pilots[0]!.holdLocked = true;
  const bot = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty, rng: createRng(1) });
  const inputs: InputAction[] = [];
  for (let tick = 0; tick < 2400 && state.pilots[0]!.stats.piecesPlaced === 0; tick++) {
    const board = { ...toBoardSnapshot(state), boardId: 'b1', players: [{ id: 'p1', name: 'Bot', seat: 0 }] };
    board.pilots[0]!.next = [];
    const actions = bot.observe({ tick, matchMode: 'versus', gameMode: 'marathon', board, pilot: board.pilots[0]!, opponents: [] });
    inputs.push(...actions);
    state = tickBoard(state, [{ playerId: 'p1', actions }]).state;
  }
  return { state, inputs };
}

describe('projected bot search', () => {
  it('finds a single projected cube that no flat landing can match', () => {
    const grid = pinhole();
    const from = spawnPose('I', grid, 0, 1, true);
    const projected = reachablePlacements(grid, 'I', from, false, false, 1, 0, 'srs', false, true);
    const flat = reachablePlacements(grid, 'I', spawnPose('I', grid, 0, 1));
    const hole = String(FLOOR * WIDTH + 4);
    expect(flat.map(landing)).not.toContain(hole);
    expect(projected.map(landing)).toContain(hole);
    expect(projected.every((placement) => placement.orientation !== undefined)).toBe(true);
  });

  it.each(PIECE_TYPES)('keeps every flat %s landing among its projected landings', (type) => {
    const grid = createGrid(STANDARD_BOARD);
    for (const [x, height] of [[0, 3], [1, 1], [2, 4], [5, 2], [7, 5], [9, 1]] as const) {
      for (let row = 0; row < height; row++) grid.cells[(FLOOR - row) * WIDTH + x] = 1;
    }
    const projected = new Set(reachablePlacements(
      grid, type, spawnPose(type, grid, 0, 1, true), false, true, 1, 0, 'srs', false, true,
    ).map(landing));
    for (const placement of reachablePlacements(grid, type, spawnPose(type, grid, 0, 1), false, true)) {
      expect(projected).toContain(landing(placement));
    }
  });

  it('only keeps the landing in place once the lock clock leaves no time to turn', () => {
    const grid = createGrid(STANDARD_BOARD);
    const from = { rotation: 0 as const, x: 3, y: FLOOR - 1, orientation: 0 };
    const placements = reachablePlacements(grid, 'T', from, false, false, 16, LOCK_DELAY_TICKS - 1, 'srs', false, true);
    expect(placements).toEqual([{ type: 'T', rotation: 0, orientation: 0, x: 3, y: FLOOR - 1, fromHold: false }]);
  });

  it('chooses the projected cube that completes the row', () => {
    const grid = pinhole(6);
    const chosen = choosePlacement({
      tilt: true, cells: grid.cells, dimensions: grid.dimensions, activeType: 'I',
      activePose: spawnPose('I', grid, 0, 1, true), holdCandidate: null, holdEmpty: true, holdLocked: true,
      preview: [], lane: 0, laneCount: 1, ghosts: new Set(), profile: botProfile('normal', 'versus', 'marathon'),
    });
    expect(chosen && landing(chosen)).toBe(String(FLOOR * WIDTH + 6));
  });
});

describe('projected bot steering', () => {
  it.each(['normal', 'hard', 'ace'] as const)('Tilts a %s CPU into the row it planned to clear', (difficulty) => {
    const { state, inputs } = drive(pinhole(7), 'I', difficulty);
    expect(inputs).toContain('tilt');
    expect(state.pilots[0]!.stats.piecesPlaced).toBe(1);
    expect(state.pilots[0]!.stats.lines).toBe(1);
    // A flat I would leave three cells standing; only the single cube empties the well.
    expect(state.grid.cells.every((cell) => cell === 0)).toBe(true);
  });

  it('keeps an Easy CPU flat', () => {
    const { state, inputs } = drive(pinhole(7), 'I', 'easy');
    expect(inputs).not.toContain('tilt');
    expect(state.pilots[0]!.stats.piecesPlaced).toBe(1);
  });

  it('round-trips a projected target through a checkpoint and rejects an impossible facing', () => {
    const bot = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty: 'hard', rng: createRng(1) });
    const target = { type: 'L', rotation: 1, orientation: 7, x: 4, y: 30, fromHold: false };
    const checkpoint = { ...bot.checkpoint(), target };
    bot.restoreCheckpoint(checkpoint);
    expect(bot.checkpoint().target).toEqual(target);
    expect(() => bot.restoreCheckpoint({ ...checkpoint, target: { ...target, orientation: 24 } })).toThrow();
  });

  it('tilted footprints never leave the well', () => {
    const grid = pinhole();
    for (const type of PIECE_TYPES) {
      for (const placement of reachablePlacements(
        grid, type, spawnPose(type, grid, 0, 1, true), false, false, 1, 0, 'srs', false, true,
      )) {
        for (const cell of absoluteCells(type, placement.rotation, placement.x, placement.y, placement.orientation)) {
          expect(cell.x).toBeGreaterThanOrEqual(0);
          expect(cell.x).toBeLessThan(WIDTH);
          expect(cell.y).toBeLessThanOrEqual(FLOOR);
        }
      }
    }
  });
});
