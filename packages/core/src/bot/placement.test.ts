import { describe, expect, it } from 'vitest';
import { absoluteCells, collides, createGrid, dropDistance, findFullRows, lockCells, type Grid } from '../engine/board';
import { boardDimensions, EXTENDED_BOARD, STANDARD_BOARD } from '../engine/constants';
import { createGameMode } from '../engine/modes';
import { tickBoard } from '../engine/reducer';
import { createRng, type Rng } from '../engine/rng';
import { toBoardSnapshot } from '../engine/snapshot';
import { createBoardState } from '../engine/state';
import { LOCK_DELAY_TICKS } from '../engine/timing';
import { DEFAULT_GAME_CONFIG, type RotationMode } from '../engine/types';
import type { InputAction } from '../engine/actions';
import { PIECES, PIECE_TYPES, pieceCells, spawnPosition, type PieceType, type Rotation } from '../engine/pieces';
import type { BoardState } from '../engine/state';
import type { BotDifficulty } from './types';
import { boardFeatures } from './evaluate';
import { HeuristicBot } from './HeuristicBot';
import { poseAfterSpin, reachablePlacements, spawnPose, spinToward, type Placement } from './placement';
import { botProfile } from './profiles';
import { choosePlacement, type SearchRequest } from './search';

function emptyGrid(): Grid {
  return createGrid(STANDARD_BOARD);
}

/** Fills a row from the floor up, leaving the named columns open. */
function fillRow(grid: Grid, y: number, gaps: number[]): Grid {
  const next = { dimensions: grid.dimensions, cells: new Uint8Array(grid.cells) };
  for (let x = 0; x < grid.dimensions.width; x++) {
    if (!gaps.includes(x)) next.cells[y * grid.dimensions.width + x] = 1;
  }
  return next;
}

function slideWell(roofClearance = 2): Grid {
  const floor = STANDARD_BOARD.height - 1;
  let grid = fillRow(emptyGrid(), floor, [0, 1, 2, 3]);
  grid = fillRow(grid, floor - 1, [0, 1, 2, 3]);
  grid.cells[(floor - roofClearance) * STANDARD_BOARD.width] = 1;
  grid.cells[(floor - roofClearance) * STANDARD_BOARD.width + 1] = 1;
  return grid;
}

function spinWell(): Grid {
  const floor = STANDARD_BOARD.height - 1;
  let grid = fillRow(emptyGrid(), floor, [1]);
  grid = fillRow(grid, floor - 1, [0, 1, 2]);
  grid.cells[(floor - 2) * STANDARD_BOARD.width] = 1;
  return grid;
}

function positionKey(pose: { rotation: number; x: number; y: number }): string {
  return `${pose.rotation}:${pose.x}:${pose.y}`;
}

function spawnedState(grid: Grid, type: PieceType, laneCount = 1): BoardState {
  const state = createBoardState({
    mode: createGameMode('marathon'),
    seed: 11,
    dimensions: grid.dimensions,
    seats: Array.from({ length: laneCount }, (_, lane) => ({ playerId: `p${lane + 1}` })),
  });
  state.grid = grid;
  for (const pilot of state.pilots) pilot.queue[0] = { type, power: null };
  return tickBoard(state, []).state;
}

function verifyPath(grid: Grid, placement: Placement, rotationMode: RotationMode = 'srs'): void {
  let state = createBoardState({ mode: createGameMode('marathon'), seed: 11, seats: [{ playerId: 'p1' }] });
  state.pilots[0].config = { ...DEFAULT_GAME_CONFIG, rotationMode };
  state.grid = grid;
  state.pilots[0].active = { type: placement.type, ...spawnPose(placement.type, grid, 0, 1) };
  state.pilots[0].holdLocked = true;
  for (const step of placement.path ?? []) {
    expect(positionKey(state.pilots[0].active!)).toBe(positionKey(step.from));
    const actions: InputAction[] = step.action === 'moveDown'
      ? Array.from({ length: step.to.y - step.from.y }, () => 'moveDown' as const)
      : [step.action];
    state = tickBoard(state, [{ playerId: 'p1', actions }]).state;
    expect(positionKey(state.pilots[0].active!)).toBe(positionKey(step.to));
    expect(state.pilots[0].stats.piecesPlaced).toBe(0);
  }
  expect(positionKey(state.pilots[0].active!)).toBe(positionKey(placement));
  expect(collides(state.grid, placement.type, placement.rotation, placement.x, placement.y)).toBe(false);
  expect(dropDistance(state.grid, placement.type, placement.rotation, placement.x, placement.y)).toBe(0);
}

function driveManeuver(grid: Grid, type: PieceType, difficulty: BotDifficulty, options: {
  hold?: PieceType;
  rng?: Rng;
  afterInput?: (state: BoardState, actions: readonly InputAction[]) => void;
} = {}) {
  let state = createBoardState({ mode: createGameMode('marathon'), seed: 11, seats: [{ playerId: 'p1' }] });
  state.grid = grid;
  state.pilots[0].active = { type, ...spawnPose(type, grid, 0, 1) };
  state.pilots[0].holdLocked = options.hold === undefined;
  state.pilots[0].hold = options.hold ?? null;
  const bot = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty, rng: options.rng ?? createRng(1) });
  const inputs: InputAction[] = [];
  let finalPose = '';
  let finalLanding = '';
  let finalType: PieceType | null = null;
  for (let tick = 0; tick < 1200 && state.pilots[0].stats.piecesPlaced === 0; tick++) {
    const board = { ...toBoardSnapshot(state), boardId: 'b1', players: [{ id: 'p1', name: 'Bot', seat: 0 }] };
    board.pilots[0].next = [];
    const actions = bot.observe({ tick, matchMode: 'versus', gameMode: 'marathon', board, pilot: board.pilots[0], opponents: [] });
    inputs.push(...actions);
    if (actions.includes('hardDrop')) {
      finalPose = positionKey(state.pilots[0].active!);
      finalType = state.pilots[0].active!.type;
      const active = state.pilots[0].active!;
      finalLanding = positionKey({
        ...active,
        y: active.y + dropDistance(state.grid, active.type, active.rotation, active.x, active.y),
      });
    }
    state = tickBoard(state, [{ playerId: 'p1', actions }]).state;
    options.afterInput?.(state, actions);
  }
  return { state, inputs, finalPose, finalType, finalLanding };
}

describe('adaptive bot spawn poses', () => {
  it.each(PIECE_TYPES)('matches the reducer for visible %s entries on both boards and co-op lanes', (type) => {
    for (const dimensions of [STANDARD_BOARD, EXTENDED_BOARD]) {
      for (const laneCount of [1, 2]) {
        const grid = createGrid(dimensions);
        const state = spawnedState(grid, type, laneCount);
        expect(state.status).toBe('playing');
        for (const pilot of state.pilots) {
          const pose = spawnPose(type, grid, pilot.lane, laneCount);
          const original = spawnPosition(type, dimensions, pilot.lane, laneCount);
          expect(pilot.active).toEqual({ type, ...pose });
          expect(pose).toEqual({ rotation: 0, x: original.x, y: original.y + (type === 'I' ? 0 : 1) });
          expect(absoluteCells(type, 0, pose.x, pose.y).every(
            (cell) => cell.y >= dimensions.visibleTop && cell.y <= dimensions.visibleTop + 1,
          )).toBe(true);
        }
      }
    }
  });

  it.each(PIECE_TYPES.filter((type) => type !== 'I'))('matches the reducer high fallback for a crowded %s entry', (type) => {
    const grid = emptyGrid();
    const original = spawnPosition(type, grid.dimensions);
    const bottom = pieceCells(type, 0).find((cell) => cell.y === PIECES[type].maxY)!;
    grid.cells[(grid.dimensions.visibleTop + 1) * grid.dimensions.width + original.x + bottom.x] = 1;
    const pose = spawnPose(type, grid, 0, 1);
    expect(collides(grid, type, 0, original.x, original.y)).toBe(false);
    expect(collides(grid, type, 0, original.x, original.y + 1)).toBe(true);
    expect(pose).toEqual({ rotation: 0, ...original });
    const state = spawnedState(grid, type);
    expect(state.status).toBe('playing');
    expect(state.pilots[0].active).toEqual({ type, ...pose });
    expect(reachablePlacements(grid, type, pose).length).toBeGreaterThan(0);
  });

  it.each(PIECE_TYPES.filter((type) => type !== 'I'))('preserves a blocked original %s entry even if the visible pose is clear', (type) => {
    const grid = emptyGrid();
    const original = spawnPosition(type, grid.dimensions);
    const top = pieceCells(type, 0).find((cell) => cell.y === PIECES[type].minY)!;
    grid.cells[(original.y + top.y) * grid.dimensions.width + original.x + top.x] = 1;
    const pose = spawnPose(type, grid, 0, 1);
    expect(collides(grid, type, 0, original.x, original.y)).toBe(true);
    expect(collides(grid, type, 0, original.x, original.y + 1)).toBe(false);
    expect(pose).toEqual({ rotation: 0, ...original });
    expect(spawnedState(grid, type).endReason).toBe('blockOut');
  });
});

describe('reachable placements', () => {
  it.each(['srs', 'stable'] as const)('predicts reducer rotations under %s including collisions', (rotationMode) => {
    for (const type of ['S', 'Z', 'I'] as const) {
      for (const rotation of [0, 1, 2, 3] as Rotation[]) {
        for (const [x, y] of [[3, 24], [-1, 24], [7, 37]] as const) {
          for (const [spin, action] of [['cw', 'rotateCw'], ['ccw', 'rotateCcw'], ['flip', 'rotateFlip']] as const) {
            const state = spawnedState(spinWell(), type);
            state.pilots[0].config = { ...DEFAULT_GAME_CONFIG, rotationMode };
            const piece = { type, rotation, x, y };
            if (collides(state.grid, type, rotation, x, y)) continue;
            state.pilots[0].active = piece;
            const predicted = poseAfterSpin(state.grid, type, piece, spin, rotationMode);
            const result = tickBoard(state, [{ playerId: 'p1', actions: [action] }]);
            expect(result.state.pilots[0].active).toEqual(predicted ? { type, ...predicted } : piece);
            expect(result.events.some((event) => event.kind === 'rotate')).toBe(predicted !== null);
          }
        }
      }
    }
  });

  it.each(['S', 'Z', 'I'] as const)('executes stable %s paths beneath an overhang', (type) => {
    const grid = slideWell(3);
    const paths = reachablePlacements(grid, type, spawnPose(type, grid, 0, 1), false, true, 1, 0, 'stable')
      .filter((placement) => placement.path);
    expect(paths.length).toBeGreaterThan(0);
    for (const placement of paths) verifyPath(grid, placement, 'stable');
  });

  it('budgets floor maneuvers and the finishing drop at the actual key interval', () => {
    const grid = slideWell();
    const from = spawnPose('O', grid, 0, 1);
    const tucked = (placement: Placement) => placement.x === -1 && placement.y === STANDARD_BOARD.height - 2;
    expect(reachablePlacements(grid, 'O', from, false, true, 2).some(tucked)).toBe(true);
    expect(reachablePlacements(grid, 'O', from, false, true, 16).some(tucked)).toBe(false);
    // Even the partial tuck needs landing, sliding, then dropping: two 16-tick waits.
    expect(reachablePlacements(grid, 'O', from, false, true, 16).some((placement) => placement.path)).toBe(false);
  });

  it('keeps the spent landing budget after leaving the floor, including for straight moves', () => {
    const grid = emptyGrid();
    const from = spawnPose('O', grid, 0, 1);
    const fresh = reachablePlacements(grid, 'O', from, false, true, 16);
    const spent = reachablePlacements(grid, 'O', from, false, true, 16, LOCK_DELAY_TICKS - 1);
    expect(fresh.some((placement) => placement.x !== from.x)).toBe(true);
    expect(spent).toHaveLength(1);
    expect(spent[0].x).toBe(from.x);
    expect(reachablePlacements(grid, 'O', from, false, true, 16, LOCK_DELAY_TICKS)).toEqual(spent);
  });

  it('can spend the remaining clock but cannot restart it by replanning on the floor', () => {
    const grid = slideWell();
    const from = { rotation: 0 as const, x: 1, y: STANDARD_BOARD.height - 2 };
    const tucked = (placement: Placement) => placement.x === 0;
    expect(reachablePlacements(grid, 'O', from, false, true, 16, 1).some(tucked)).toBe(true);
    expect(reachablePlacements(grid, 'O', from, false, true, 16, 14).some(tucked)).toBe(false);
  });

  it('can descend beside an overhang and slide beneath it when skilled moves are enabled', () => {
    const floor = STANDARD_BOARD.height - 1;
    const grid = slideWell();
    const from = spawnPose('O', grid, 0, 1);
    const tucked = (placement: { x: number; y: number }) => placement.x === -1 && placement.y === floor - 1;

    expect(reachablePlacements(grid, 'O', from).some(tucked)).toBe(false);
    const placement = reachablePlacements(grid, 'O', from, false, true).find(tucked);
    expect(placement).toBeDefined();
    verifyPath(grid, placement!);
  });

  it('finds a T slot requiring a rotation after descent using real SRS kicks', () => {
    const grid = spinWell();
    const from = spawnPose('T', grid, 0, 1);
    const target = { x: 0, y: STANDARD_BOARD.height - 3, rotation: 2 };
    const matches = (placement: Placement) => positionKey(placement) === positionKey(target);
    expect(reachablePlacements(grid, 'T', from).some(matches)).toBe(false);
    const chosen = reachablePlacements(grid, 'T', from, false, true).find(matches);
    expect(chosen).toBeDefined();
    const path = chosen!.path!;
    const descent = path.findIndex((step) => step.action === 'moveDown');
    expect(path.slice(descent + 1).some((step) => step.action.startsWith('rotate'))).toBe(true);
    verifyPath(grid, chosen!);
  });

  it('does not invent a path into a sealed cavity or mutate the input grid', () => {
    const grid = slideWell();
    const floor = grid.dimensions.height - 1;
    grid.cells[(floor - 2) * grid.dimensions.width + 2] = 1;
    grid.cells[(floor - 2) * grid.dimensions.width + 3] = 1;
    const cells = new Uint8Array(grid.cells);
    const from = spawnPose('O', grid, 0, 1);
    const placements = reachablePlacements(grid, 'O', from, false, true);
    expect(placements.some((entry) => entry.x === -1 && entry.y === floor - 1)).toBe(false);
    expect(grid.cells).toEqual(cells);
    expect(placements).toEqual(reachablePlacements(grid, 'O', from, false, true));
    expect(placements.length).toBeLessThan(4 * grid.dimensions.width * grid.dimensions.height);
  });

  it('offers every column in every facing on an empty board', () => {
    const grid = emptyGrid();
    const placements = reachablePlacements(grid, 'T', spawnPose('T', grid, 0, 1));

    // T is three wide flat and two wide on its side: 8 + 9 + 8 + 9 across four facings.
    expect(placements).toHaveLength(34);
    expect(new Set(placements.map((entry) => entry.rotation)).size).toBe(4);
  });

  it('does not repeat the four identical facings of an O', () => {
    const grid = emptyGrid();
    const placements = reachablePlacements(grid, 'O', spawnPose('O', grid, 0, 1));

    expect(placements).toHaveLength(9);
    expect(new Set(placements.map((entry) => entry.rotation))).toEqual(new Set([0]));
  });

  it('lands a piece on the stack rather than the floor', () => {
    const grid = fillRow(emptyGrid(), STANDARD_BOARD.height - 1, [0, 1]);
    const placements = reachablePlacements(grid, 'O', spawnPose('O', grid, 0, 1));

    // An O fills the two middle columns of its box, so x = -1 sits it over the gap.
    const overStack = placements.find((entry) => entry.x === 4);
    const overGap = placements.find((entry) => entry.x === -1);
    expect(overStack?.y).toBeLessThan(overGap?.y as number);
  });

  it('will not reach through a wall of stack', () => {
    let grid = emptyGrid();
    for (let y = STANDARD_BOARD.visibleTop; y < STANDARD_BOARD.height; y++) {
      grid = fillRow(grid, y, [0, 1, 2, 3]);
    }
    const placements = reachablePlacements(grid, 'O', spawnPose('O', grid, 0, 1));

    // A stack may overlap an already active piece, but it still cannot walk through a wall.
    expect(placements.every((entry) => entry.x >= 0)).toBe(true);
    expect(placements.length).toBeGreaterThan(0);
  });
});

describe('executing skilled moves', () => {
  it.each(['hard', 'ace'] as const)('%s descends and completes the selected maneuver before locking', (difficulty) => {
    for (const type of ['O', 'T'] as const) {
      const grid = type === 'O' ? slideWell() : spinWell();
      const from = spawnPose(type, grid, 0, 1);
      const profile = botProfile(difficulty, 'versus', 'marathon');
      const target = choosePlacement({
        cells: grid.cells, dimensions: grid.dimensions, activeType: type, activePose: from,
        holdCandidate: null, holdEmpty: true, holdLocked: true, preview: [], lane: 0, laneCount: 1,
        ghosts: new Set(), profile,
      }, createRng(1));
      expect(target?.path, type).toBeDefined();
      const { state, inputs, finalPose } = driveManeuver(grid, type, difficulty);
      expect(state.pilots[0].stats.piecesPlaced, type).toBe(1);
      expect(inputs).toContain('moveDown');
      expect(finalPose, type).toBe(positionKey(target!));
      const down = inputs.indexOf('moveDown');
      expect(inputs.slice(down + 1).some((action) => type === 'T' ? action.startsWith('rotate') : action === 'moveLeft')).toBe(true);
    }
  });

  it('can take the held T, descend, rotate into the slot and clear both rows', () => {
    const { state, inputs, finalType, finalPose } = driveManeuver(spinWell(), 'S', 'hard', { hold: 'T' });
    expect(inputs.filter((action) => action === 'hold')).toHaveLength(1);
    expect(inputs).toContain('moveDown');
    expect(finalType).toBe('T');
    expect(finalPose).toBe(`2:0:${STANDARD_BOARD.height - 3}`);
    expect(state.stats.lines).toBe(2);
    expect(state.pilots[0].stats.piecesPlaced).toBe(1);
  });

  it('abandons a route when the opening is filled while the bot descends', () => {
    let changed = false;
    const { state, inputs, finalPose } = driveManeuver(slideWell(), 'O', 'hard', {
      afterInput: (current, actions) => {
        if (changed || !actions.includes('moveDown')) return;
        changed = true;
        const roof = (STANDARD_BOARD.height - 3) * STANDARD_BOARD.width;
        current.grid.cells[roof + 2] = 1;
        current.grid.cells[roof + 3] = 1;
      },
    });
    expect(changed).toBe(true);
    expect(inputs).toContain('hardDrop');
    expect(finalPose).not.toBe(`0:-1:${STANDARD_BOARD.height - 2}`);
    expect(state.pilots[0].stats.piecesPlaced).toBe(1);
    expect(state.grid.cells[(STANDARD_BOARD.height - 1) * STANDARD_BOARD.width]).toBe(0);
    expect(state.grid.cells[(STANDARD_BOARD.height - 1) * STANDARD_BOARD.width + 1]).toBe(0);
  });

  it('keeps easy on straight-drop placements', () => {
    const grid = spinWell();
    const chosen = choosePlacement({
      cells: grid.cells, dimensions: grid.dimensions, activeType: 'T', activePose: spawnPose('T', grid, 0, 1),
      holdCandidate: null, holdEmpty: true, holdLocked: true, preview: [], lane: 0, laneCount: 1,
      ghosts: new Set(), profile: botProfile('easy', 'versus', 'marathon'),
    });
    expect(chosen?.path).toBeUndefined();
  });

  it('normal still slides under a roof when it can stay airborne until the last key', () => {
    const grid = slideWell(3);
    const { state, inputs, finalPose } = driveManeuver(grid, 'O', 'normal');
    expect(inputs).toContain('moveDown');
    expect(inputs).toContain('hardDrop');
    expect(finalPose).toBe(`0:-1:${STANDARD_BOARD.height - 2}`);
    expect(state.pilots[0].stats.piecesPlaced).toBe(1);
  });

  it.each(['O', 'T'] as const)('normal executes a newly affordable %s tuck at its faster input interval', (type) => {
    const grid = type === 'O' ? slideWell() : spinWell();
    const request: SearchRequest = {
      cells: grid.cells, dimensions: grid.dimensions, activeType: type,
      activePose: spawnPose(type, grid, 0, 1),
      holdCandidate: null, holdEmpty: true, holdLocked: true, preview: [],
      lane: 0, laneCount: 1, ghosts: new Set(), profile: botProfile('normal', 'versus', 'marathon'),
    };
    const slower = choosePlacement({
      ...request, profile: { ...request.profile, moveIntervalTicks: 16 },
    }, createRng(1))!;
    expect(slower.path).toBeUndefined();
    const target = choosePlacement(request, createRng(1))!;
    expect(target.path).toBeDefined();
    const { state, inputs, finalLanding } = driveManeuver(grid, type, 'normal');
    expect(inputs).toContain('moveDown');
    expect(inputs).toContain('hardDrop');
    expect(finalLanding).toBe(positionKey(target));
    expect(state.pilots[0].stats.piecesPlaced).toBe(1);
  });
});

describe('executing a tied choice', () => {
  it('keeps one randomly selected target and the existing reaction and movement timing', () => {
    const rng = createRng(1);
    const seeds = new Set<number>();
    const inputTicks: number[] = [];
    let tick = 0;
    const { state, inputs } = driveManeuver(emptyGrid(), 'O', 'normal', {
      rng,
      afterInput: (_, actions) => {
        if (rng.seed !== 1) seeds.add(rng.seed);
        if (actions.length > 0) inputTicks.push(tick);
        tick++;
      },
    });
    const profile = botProfile('normal', 'versus', 'marathon');

    expect(state.pilots[0].stats.piecesPlaced).toBe(1);
    expect(seeds.size).toBe(1);
    expect(new Set(inputs.filter((action) => action === 'moveLeft' || action === 'moveRight')).size).toBe(1);
    expect(inputTicks[0]).toBe(profile.reactionTicks);
    for (let i = 1; i < inputTicks.length; i++) {
      expect(inputTicks[i] - inputTicks[i - 1]).toBe(profile.moveIntervalTicks);
    }
  });
});

describe('setting up and completing four-line clears', () => {
  it.each(['hard', 'ace'] as const)('%s uses the held I to clear four rows with one placement', (difficulty) => {
    let grid = emptyGrid();
    for (let y = STANDARD_BOARD.height - 4; y < STANDARD_BOARD.height; y++) {
      grid = fillRow(grid, y, [9]);
    }
    const { state, inputs, finalType } = driveManeuver(grid, 'T', difficulty, { hold: 'I' });

    expect(finalType).toBe('I');
    expect(inputs.filter((action) => action === 'hold')).toHaveLength(1);
    expect(inputs.filter((action) => action === 'hardDrop')).toHaveLength(1);
    expect(state.pilots[0].stats.piecesPlaced).toBe(1);
    expect(state.stats.lines).toBe(4);
  });

  it.each(['hard', 'ace'] as const)('%s preserves a safe short well instead of spending the I on three rows', (difficulty) => {
    let grid = emptyGrid();
    for (let y = STANDARD_BOARD.height - 3; y < STANDARD_BOARD.height; y++) {
      grid = fillRow(grid, y, [9]);
    }
    const profile = botProfile(difficulty, 'versus', 'marathon');
    const request: SearchRequest = {
      cells: grid.cells, dimensions: grid.dimensions, activeType: 'I',
      activePose: spawnPose('I', grid, 0, 1),
      holdCandidate: 'O', holdEmpty: false, holdLocked: false,
      preview: ['T', 'L'], lane: 0, laneCount: 1, ghosts: new Set(), profile,
    };
    const previous = choosePlacement({
      ...request,
      profile: { ...profile, weights: { ...profile.weights, fourLineClear: 14, fourLineWell: 0 } },
    })!;
    const chosen = choosePlacement(request)!;
    const after = (placement: Placement) =>
      lockCells(grid, placement.type, placement.rotation, placement.x, placement.y);

    expect(findFullRows(after(previous))).toHaveLength(3);
    expect(findFullRows(after(chosen))).toHaveLength(0);
    const features = boardFeatures(after(chosen).cells, grid.dimensions);
    expect(features.fourLineWell).toBeGreaterThanOrEqual(boardFeatures(grid.cells, grid.dimensions).fourLineWell);
    expect(features.holes).toBe(0);
  });

  it.each(['hard', 'ace'] as const)('%s takes a smaller clear to repair a hole instead of waiting for a four-line clear', (difficulty) => {
    let grid = emptyGrid();
    const { width, height } = STANDARD_BOARD;
    for (let y = height - 3; y < height; y++) grid = fillRow(grid, y, [9]);
    grid.cells[(height - 1) * width + 2] = 0;
    const chosen = choosePlacement({
      cells: grid.cells, dimensions: grid.dimensions, activeType: 'I',
      activePose: spawnPose('I', grid, 0, 1),
      holdCandidate: null, holdEmpty: true, holdLocked: true, preview: [],
      lane: 0, laneCount: 1, ghosts: new Set(), profile: botProfile(difficulty, 'versus', 'marathon'),
    })!;

    expect(boardFeatures(grid.cells, grid.dimensions).fourLineWell).toBe(0);
    expect(findFullRows(lockCells(grid, chosen.type, chosen.rotation, chosen.x, chosen.y))).toHaveLength(2);
  });
});

describe('spinToward', () => {
  it('takes the shortest turn', () => {
    expect(spinToward(0, 0)).toBeNull();
    expect(spinToward(0, 1)).toBe('cw');
    expect(spinToward(0, 3)).toBe('ccw');
    expect(spinToward(0, 2)).toBe('flip');
    expect(spinToward(3, 0)).toBe('cw');
  });
});

describe('board features', () => {
  const featuresOf = (grid: Grid) => boardFeatures(grid.cells, grid.dimensions);

  it('matches a reference evaluator for every small-board occupancy pattern', () => {
    const dimensions = boardDimensions(3, 4, 0);
    const { width, height } = dimensions;
    for (let pattern = 0; pattern < 2 ** (width * height); pattern++) {
      const cells = Uint8Array.from({ length: width * height }, (_, index) => pattern & (1 << index) ? 0x16 : 0);
      const filled = (column: number, row: number) => column < 0 || column >= width || row >= height ||
        (row >= 0 && cells[row * width + column] !== 0);
      const tops = Array.from({ length: width }, (_, column) => {
        for (let row = 0; row < height; row++) if (filled(column, row)) return row;
        return height;
      });
      const start = Math.min(...tops);
      const expected = { holes: 0, blocksAboveHoles: 0, rowTransitions: 0, columnTransitions: 0, wellSums: 0, fourLineWell: 0, maxHeight: height - start };
      for (let column = 0; column < width; column++) {
        let depth = 0;
        for (let row = start; row <= height; row++) {
          if (row < height && filled(column, row)) {
            for (let below = row + 1; below < height; below++) {
              if (!filled(column, below)) {
                expected.blocksAboveHoles++;
                break;
              }
            }
          }
          if (filled(column, row) !== filled(column, row - 1)) expected.columnTransitions++;
          if (row < height && row > tops[column] && !filled(column, row)) expected.holes++;
          if (!filled(column, row) && filled(column - 1, row) && filled(column + 1, row)) {
            expected.wellSums += ++depth;
          } else depth = 0;
        }
      }
      for (let row = start; row < height; row++) {
        for (let column = 0; column <= width; column++) {
          if (filled(column, row) !== filled(column - 1, row)) expected.rowTransitions++;
        }
      }
      if (expected.holes === 0 && expected.maxHeight <= dimensions.visibleHeight / 2) {
        const depth = Math.max(0, ...tops.map((top, column) =>
          Math.min(4, top - Math.max(tops[column - 1] ?? start, tops[column + 1] ?? start))));
        expected.fourLineWell = depth * (depth + 1) / 2;
      }
      expect(boardFeatures(cells, dimensions)).toEqual(expected);
    }
  });

  it('counts a covered gap as a hole', () => {
    const floor = STANDARD_BOARD.height - 1;
    let grid = fillRow(emptyGrid(), floor, [3]);
    grid = fillRow(grid, floor - 1, []);

    expect(featuresOf(grid).holes).toBe(1);
  });

  it.each([10, 20])('counts distinct covering blocks across the full %s-column grid', (width) => {
    const dimensions = boardDimensions(width, 6, 2);
    const patterns = [
      { cells: '........', holes: 0, blocks: 0 },
      { cells: '########', holes: 0, blocks: 0 },
      { cells: '.....#.#', holes: 1, blocks: 1 },
      { cells: '...###.#', holes: 1, blocks: 3 },
      { cells: '..#.#..#', holes: 3, blocks: 2 },
      { cells: '.#...#.#', holes: 4, blocks: 2 },
    ];
    const cells = new Uint8Array(width * dimensions.height);
    for (const [index, pattern] of patterns.entries()) {
      const column = index === patterns.length - 1 ? width - 1 : index;
      for (const [row, value] of [...pattern.cells].entries()) {
        if (value === '#') cells[row * width + column] = 0x16;
      }
    }
    const before = cells.slice();
    const features = boardFeatures(cells, dimensions);
    expect(features.holes).toBe(patterns.reduce((total, pattern) => total + pattern.holes, 0));
    expect(features.blocksAboveHoles).toBe(patterns.reduce((total, pattern) => total + pattern.blocks, 0));
    expect(cells).toEqual(before);
  });

  it('sees no holes in a flat stack', () => {
    const grid = fillRow(emptyGrid(), STANDARD_BOARD.height - 1, []);
    expect(featuresOf(grid).holes).toBe(0);
  });

  it('prefers a flat surface to a jagged one', () => {
    const floor = STANDARD_BOARD.height - 1;
    const flat = fillRow(emptyGrid(), floor, []);
    const jagged = lockCells(fillRow(emptyGrid(), floor, []), 'O', 0, 1, floor - 2);

    expect(featuresOf(jagged).rowTransitions).toBeGreaterThan(featuresOf(flat).rowTransitions);
  });

  it('scores a walled-in column as a deepening well', () => {
    const floor = STANDARD_BOARD.height - 1;
    let grid = emptyGrid();
    for (let y = floor - 2; y <= floor; y++) grid = fillRow(grid, y, [5]);

    // Three empty cells with filled neighbours either side: 1 + 2 + 3.
    expect(featuresOf(grid).wellSums).toBe(6);
  });

  it.each([0, 5, STANDARD_BOARD.width - 1])('recognizes an open four-row I-well in column %s', (column) => {
    let grid = emptyGrid();
    for (let y = STANDARD_BOARD.height - 4; y < STANDARD_BOARD.height; y++) {
      grid = fillRow(grid, y, [column]);
    }
    expect(featuresOf(grid).fourLineWell).toBe(10);
  });

  it('does not reward making an I-well deeper than four rows', () => {
    let grid = emptyGrid();
    for (let y = STANDARD_BOARD.height - 6; y < STANDARD_BOARD.height; y++) {
      grid = fillRow(grid, y, [5]);
    }
    const features = featuresOf(grid);
    expect(features.fourLineWell).toBe(10);
    expect(features.wellSums).toBe(21);
  });

  it('rewards only one I-well rather than carving several into the stack', () => {
    let grid = emptyGrid();
    for (let y = STANDARD_BOARD.height - 4; y < STANDARD_BOARD.height; y++) {
      grid = fillRow(grid, y, [0, 9]);
    }
    const features = featuresOf(grid);
    expect(features.fourLineWell).toBe(10);
    expect(features.wellSums).toBe(20);
  });

  it('does not mistake a two-column gap for an I-well', () => {
    let grid = emptyGrid();
    for (let y = STANDARD_BOARD.height - 4; y < STANDARD_BOARD.height; y++) {
      grid = fillRow(grid, y, [8, 9]);
    }
    expect(featuresOf(grid).fourLineWell).toBe(0);
  });

  it.each(['covered well', 'buried hole', 'high stack'] as const)('abandons well preparation for a %s', (hazard) => {
    let grid = emptyGrid();
    const { width, height, visibleHeight } = STANDARD_BOARD;
    const depth = hazard === 'high stack' ? visibleHeight / 2 + 1 : 4;
    for (let y = height - depth; y < height; y++) grid = fillRow(grid, y, [5]);
    if (hazard === 'covered well') grid.cells[(height - depth - 1) * width + 5] = 1;
    if (hazard === 'buried hole') grid.cells[(height - 1) * width + 2] = 0;

    expect(featuresOf(grid).fourLineWell).toBe(0);
  });
});
