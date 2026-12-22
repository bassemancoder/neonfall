import { describe, expect, it } from 'vitest';
import { absoluteCells, createGrid, dropDistance, type Grid } from '../engine/board';
import { EXTENDED_BOARD } from '../engine/constants';
import type { PieceType } from '../engine/pieces';
import { createRng } from '../engine/rng';
import { coopMatchConfig, createMatch } from '../game';
import { boardFeatures } from './evaluate';
import { HeuristicBot } from './HeuristicBot';
import { spawnPose } from './placement';
import { botProfile } from './profiles';
import { choosePlacement, overlapWith, rankPlacements, type SearchRequest } from './search';
import type { BotDifficulty } from './types';

const { width, height } = EXTENDED_BOARD;

function request(
  difficulty: BotDifficulty,
  ghosts: ReadonlySet<number>,
  options: { grid?: Grid; activeType?: PieceType } = {},
): SearchRequest {
  const grid = options.grid ?? createGrid(EXTENDED_BOARD);
  const activeType = options.activeType ?? 'T';

  return {
    cells: grid.cells,
    dimensions: grid.dimensions,
    activeType,
    activePose: spawnPose(activeType, grid, 0, 2),
    holdCandidate: null,
    holdEmpty: true,
    holdLocked: false,
    preview: ['I', 'O'],
    lane: 0,
    laneCount: 2,
    ghosts,
    profile: botProfile(difficulty, 'coop', 'marathon'),
  };
}

/** The cells another pilot's piece would come to rest in, along the floor. */
function floorGhost(columns: number[], rows = 1): Set<number> {
  const cells = new Set<number>();
  for (let y = height - rows; y < height; y++) {
    for (const x of columns) cells.add(y * width + x);
  }
  return cells;
}

/** Four full rows with a single open column: a well worth a four-line clear to whoever fills it. */
function notchedWell(column: number): { grid: Grid; ghosts: Set<number> } {
  const grid = createGrid(EXTENDED_BOARD);
  for (let y = height - 4; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x !== column) grid.cells[y * width + x] = 1;
    }
  }
  return { grid, ghosts: floorGhost([column], 4) };
}

describe('leaving another pilot their landing spot', () => {
  it.each(['normal', 'hard', 'ace'] as const)('%s gives up a four-line clear rather than take a reserved well', (difficulty) => {
    const { grid, ghosts } = notchedWell(6);

    const polite = choosePlacement(request(difficulty, ghosts, { grid, activeType: 'I' }));
    expect(polite).not.toBeNull();
    expect(overlapWith(polite as NonNullable<typeof polite>, width, ghosts)).toBe(0);
  });

  it('takes that same well when nobody has called it', () => {
    const { grid } = notchedWell(6);
    const greedy = choosePlacement(request('ace', new Set(), { grid, activeType: 'I' }));

    // Proves the well really is the prize, so refusing it above was a decision, not luck.
    expect(greedy).not.toBeNull();
    expect(overlapWith(greedy as NonNullable<typeof greedy>, width, notchedWell(6).ghosts)).toBe(4);
  });

  it('never aims at a reserved cell, wherever it sits', () => {
    for (const difficulty of ['normal', 'hard', 'ace'] as const) {
      for (let left = 0; left + 4 <= width; left++) {
        const ghosts = floorGhost([left, left + 1, left + 2, left + 3]);
        const chosen = choosePlacement(request(difficulty, ghosts), createRng(left));

        expect(chosen).not.toBeNull();
        expect(overlapWith(chosen as NonNullable<typeof chosen>, width, ghosts)).toBe(0);
      }
    }
  });

  it.each(['normal', 'hard', 'ace'] as const)('%s excludes reserved placements, not merely scores them worse', (difficulty) => {
    const ranked = rankPlacements(request(difficulty, floorGhost([8, 9, 10, 11])));

    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked.every((entry) => entry.overlap === 0)).toBe(true);
  });

  it.each(['normal', 'hard', 'ace'] as const)('%s still lands somewhere when every option is reserved', (difficulty) => {
    const everywhere = new Set<number>();
    for (let y = height - 4; y < height; y++) {
      for (let x = 0; x < width; x++) everywhere.add(y * width + x);
    }

    expect(choosePlacement(request(difficulty, everywhere))).not.toBeNull();
  });

  it('keeps the normal pace and lookahead while respecting teammates', () => {
    expect(botProfile('easy', 'coop', 'marathon').avoidGhosts).toBe(false);
    expect(botProfile('normal', 'coop', 'marathon')).toMatchObject({
      avoidGhosts: true, reactionTicks: 36, moveIntervalTicks: 10, lookahead: 1, beamWidth: 6,
    });
    expect(botProfile('hard', 'coop', 'marathon').avoidGhosts).toBe(true);
    expect(botProfile('ace', 'coop', 'marathon').avoidGhosts).toBe(true);
  });

  it('is free to use the whole well, not just its own half', () => {
    const ranked = rankPlacements(request('ace', floorGhost([0, 1, 2, 3])));
    const columns = ranked.map((entry) => entry.placement.x);

    // Lane 0 spawns on the left, yet the far side of a wide board stays on the table.
    expect(Math.max(...columns)).toBeGreaterThan(width / 2);
  });
});

describe('normal steering on a changing stack', () => {
  it.each([false, true].flatMap((reuseBuffer) => [false, true].map((cosmic) => ({ reuseBuffer, cosmic }))))(
    'replans a hole-making landing (reuse buffer: $reuseBuffer, Cosmic single pilot: $cosmic)', ({ reuseBuffer, cosmic }) => {
    const gameMode = cosmic ? 'cosmic' : 'marathon';
    const matchMode = cosmic ? 'versus' : 'coop';
    const profile = botProfile('normal', matchMode, gameMode);
    const board = createMatch(coopMatchConfig({
      gameMode, seed: 11, playerCount: 2, extended: true,
    })).snapshot().boards[0];
    const pilot = board.pilots[0];
    const teammate = board.pilots[1];
    pilot.active = { ...pilot.active!, type: 'O', ...spawnPose('O', board, 0, 2) };
    pilot.holdLocked = true;
    pilot.next = [{ type: 'I', power: null }, { type: 'O', power: null }];
    teammate.active = { ...teammate.active!, type: 'O', rotation: 0, x: width - 3 };
    teammate.ghostY = teammate.active.y + dropDistance(board, 'O', 0, teammate.active.x, teammate.active.y);
    const ghosts = new Set(cosmic ? [] : absoluteCells('O', 0, teammate.active.x, teammate.ghostY)
      .map((cell) => cell.y * width + cell.x));
    if (cosmic) {
      board.pilots = [pilot];
      board.players = board.players.slice(0, 1);
    }
    const rng = createRng(1);
    const planned: SearchRequest = { ...request('normal', ghosts, { grid: board, activeType: 'O' }),
      activePose: pilot.active, laneCount: board.pilots.length, profile };
    const initial = choosePlacement(planned, rng)!;
    expect(initial).not.toBeNull();
    const bot = new HeuristicBot({ playerId: pilot.playerId, seat: 0, difficulty: 'normal', rng: createRng(1) });
    let tick = 0;
    const observe = () => bot.observe({ tick: ++tick, matchMode, gameMode, board, pilot, opponents: [] });

    for (let attempt = 0; attempt < 500 && pilot.active.x !== initial.x; attempt++) {
      const actions = observe();
      expect(actions).not.toContain('hardDrop');
      if (actions.includes('moveLeft')) pilot.active.x--;
      if (actions.includes('moveRight')) pilot.active.x++;
    }
    expect(pilot.active.x).toBe(initial.x);
    expect(tick).toBeGreaterThan(profile.reactionTicks);

    const landingCells = absoluteCells('O', initial.rotation, initial.x, initial.y);
    const column = Math.min(...landingCells.map((cell) => cell.x));
    const stack = new Uint8Array(board.cells);
    for (let row = height - 3; row < height; row++) stack[row * width + column] = 1;
    const foot = column === 0 ? column + 1 : column - 1;
    stack[(height - 1) * width + foot] = 1;
    if (reuseBuffer) board.cells.set(stack);
    else board.cells = stack;
    const holesAfter = (placement: NonNullable<ReturnType<typeof choosePlacement>>) => {
      const cells = new Uint8Array(stack);
      const landedY = pilot.active!.y + dropDistance(board, 'O', placement.rotation, placement.x, pilot.active!.y);
      for (const cell of absoluteCells('O', placement.rotation, placement.x, landedY)) {
        cells[cell.y * width + cell.x] = 1;
      }
      return boardFeatures(cells, board.dimensions).holes;
    };
    const fresh = choosePlacement({
      ...planned, cells: board.cells,
      activePose: pilot.active,
    }, rng)!;
    expect(boardFeatures(stack, board.dimensions).holes).toBe(0);
    expect(holesAfter(initial)).toBeGreaterThan(0);
    expect(fresh.x).not.toBe(initial.x);
    expect(holesAfter(fresh)).toBe(0);

    let actions = observe();
    for (let attempt = 0; attempt < profile.moveIntervalTicks && actions.length === 0; attempt++) actions = observe();
    expect(actions).toEqual([fresh.x < initial.x ? 'moveLeft' : 'moveRight']);
  });
});
