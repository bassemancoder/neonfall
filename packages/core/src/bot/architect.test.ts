import { describe, expect, it, vi } from 'vitest';
import {
  architectPlacementProgress, architectSnapshot, BLUEPRINTS, createArchitectState,
  type ArchitectPlacement, type BlueprintId,
} from '../engine/architect';
import { clearRows, createGrid, findFullRows, lockCells, type Grid } from '../engine/board';
import { EXTENDED_BOARD, STANDARD_BOARD } from '../engine/constants';
import { createGameMode } from '../engine/modes';
import type { InputAction } from '../engine/actions';
import type { PieceType } from '../engine/pieces';
import { tickBoard } from '../engine/reducer';
import { createRng } from '../engine/rng';
import { toBoardSnapshot } from '../engine/snapshot';
import { createBoardState } from '../engine/state';
import type { RotationMode } from '../engine/types';
import { evaluateArchitectPlacement } from './architect';
import { boardFeatures } from './evaluate';
import { HeuristicBot } from './HeuristicBot';
import { placementTSpin, reachablePlacements, spawnPose, type Placement } from './placement';
import * as placements from './placement';
import { botProfile } from './profiles';
import * as search from './search';
import { choosePlacement, overlapWith, rankPlacements, type SearchRequest } from './search';
import { BOT_DIFFICULTIES, type BotDifficulty } from './types';

function well(rows: number, gaps: readonly number[], wide = false): Grid {
  const grid = createGrid(wide ? EXTENDED_BOARD : STANDARD_BOARD);
  const { width, height } = grid.dimensions;
  for (let y = height - rows; y < height; y++) {
    for (let x = 0; x < width; x++) if (!gaps.includes(x)) grid.cells[y * width + x] = 1;
  }
  return grid;
}

function spinWell(): Grid {
  const grid = well(2, [0, 1, 2]);
  const { width, height } = grid.dimensions;
  grid.cells[(height - 1) * width] = 1;
  grid.cells[(height - 1) * width + 2] = 1;
  grid.cells[(height - 3) * width] = 1;
  return grid;
}

function request(
  current: BlueprintId,
  grid: Grid,
  activeType: PieceType,
  difficulty: BotDifficulty = 'ace',
  progress = 0,
): SearchRequest {
  return {
    ...grid, activeType, activePose: spawnPose(activeType, grid, 0, 1),
    holdCandidate: null, holdEmpty: false, holdLocked: true, preview: [],
    lane: 0, laneCount: 1, ghosts: new Set(),
    profile: botProfile(difficulty, 'versus', 'architect'),
    architect: { current, progress },
  };
}

function outcome(input: SearchRequest, placement: Placement): ArchitectPlacement {
  const grid = { dimensions: input.dimensions, cells: input.cells };
  const locked = lockCells(grid, placement.type, placement.rotation, placement.x, placement.y);
  const rows = findFullRows(locked);
  const settledGrid = clearRows(locked, rows);
  return {
    lines: rows.length,
    tSpin: placementTSpin(grid, placement, input.rotationMode),
    perfectClear: rows.length > 0 && settledGrid.cells.every((cell) => cell === 0),
    settledGrid,
  };
}

function chosenOutcome(input: SearchRequest): ArchitectPlacement {
  const chosen = choosePlacement(input);
  expect(chosen).not.toBeNull();
  return outcome(input, chosen!);
}

function drive(
  current: BlueprintId, grid: Grid, activeType: PieceType, difficulty: BotDifficulty,
  progress = 0, rotationMode: RotationMode = 'srs',
) {
  let state = createBoardState({
    mode: createGameMode('architect'), seed: 11, dimensions: grid.dimensions,
    seats: [{ playerId: 'p1' }],
  });
  state.grid = grid;
  state.architect = { ...state.architect!, current, progress };
  state.pilots[0].active = { type: activeType, ...spawnPose(activeType, grid, 0, 1) };
  state.pilots[0].config = { ...state.pilots[0].config, rotationMode };
  state.pilots[0].holdLocked = true;
  const bot = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty, rotationMode, rng: createRng(1) });
  const inputs: { tick: number; actions: readonly InputAction[] }[] = [];
  const clears: { lines: number; tSpin: string }[] = [];
  for (let tick = 0; tick < 1200 && state.pilots[0].stats.piecesPlaced === 0 && state.status === 'playing'; tick++) {
    const board = { ...toBoardSnapshot(state), boardId: 'b1', players: [{ id: 'p1', name: 'Bot', seat: 0 }] };
    board.pilots[0].next = [];
    const actions = bot.observe({ tick, matchMode: 'versus', gameMode: 'architect', board, pilot: board.pilots[0], opponents: [] });
    if (actions.length > 0) inputs.push({ tick, actions });
    const result = tickBoard(state, [{ playerId: 'p1', actions }]);
    for (const event of result.events) if (event.kind === 'lineClear') clears.push({ lines: event.rows.length, tSpin: event.tSpin });
    state = result.state;
  }
  return { state, inputs, clears };
}

describe('blueprint-directed legal placements', () => {
  const cases: { goal: BlueprintId; type: PieceType; grid: () => Grid; progress: number }[] = [
    { goal: 'foundation', type: 'I', grid: () => well(4, [0]), progress: 2 },
    { goal: 'tower', type: 'I', grid: () => well(4, [0]), progress: 0 },
    { goal: 'precision', type: 'O', grid: () => well(1, [0, 1]), progress: 2 },
    { goal: 'twist', type: 'T', grid: spinWell, progress: 0 },
    { goal: 'reinforcement', type: 'O', grid: () => well(2, [0, 1]), progress: 1 },
    { goal: 'roofline', type: 'O', grid: () => well(0, []), progress: 0 },
    { goal: 'rhythm', type: 'O', grid: () => well(1, [0, 1]), progress: 1 },
    { goal: 'momentum', type: 'I', grid: () => well(4, [0]), progress: 1 },
    { goal: 'lowProfile', type: 'O', grid: () => well(0, []), progress: 2 },
    { goal: 'cleanSlate', type: 'O', grid: () => well(2, [0, 1]), progress: 0 },
  ];

  it.each(cases)('chooses and executes $goal progress through the real reducer', ({ goal, type, grid, progress }) => {
    const input = request(goal, grid(), type, 'ace', progress);
    const before = structuredClone(input);
    const chosen = chosenOutcome(input);
    expect(architectPlacementProgress(input.architect!, chosen)).toBeGreaterThanOrEqual(BLUEPRINTS[goal].target);
    expect(input).toEqual(before);
    const actual = drive(goal, grid(), type, 'ace', progress);
    expect(actual.state.architect!.completed).toBe(1);
    expect(actual.state.architect!.lastCompletion?.blueprint).toBe(goal);
    expect(actual.state.stats.piecesPlaced).toBe(1);
    expect(actual.inputs.some((input) => input.actions.includes('hardDrop'))).toBe(true);
  });

  it.each(BOT_DIFFICULTIES)('%s pursues a clearing goal without changing its reaction/input cadence', (difficulty) => {
    const result = drive('precision', well(1, [0, 1]), 'O', difficulty, 2);
    const profile = botProfile(difficulty, 'versus', 'architect');
    expect(result.state.architect!.completed).toBe(1);
    expect(result.inputs[0].tick).toBe(profile.reactionTicks);
    expect(result.inputs.length).toBeGreaterThan(1);
    for (let index = 1; index < result.inputs.length; index++) {
      expect(result.inputs[index].tick - result.inputs[index - 1].tick).toBe(profile.moveIntervalTicks);
      expect(result.inputs[index].actions).toHaveLength(1);
    }
  });

  it.each(['normal', 'hard', 'ace'] as const)('%s prefers safe singles over its ordinary clearing/setup choice throughout Precision', (difficulty) => {
    for (const progress of [0, 1, 2]) {
      const input = request('precision', well(2, [0, 1]), 'O', difficulty, progress);
      input.holdCandidate = 'J';
      input.holdLocked = false;
      const { architect: _, ...ordinary } = input;
      expect(chosenOutcome(ordinary).lines).toBe(difficulty === 'normal' ? 2 : 0);
      const chosen = choosePlacement(input)!;
      expect(chosen.fromHold).toBe(true);
      expect(outcome(input, chosen).lines).toBe(1);
    }
  });

  it('completes Precision with a single instead of an unrelated four-line clear', () => {
    const input = request('precision', well(4, [0]), 'I', 'ace', 2);
    input.holdCandidate = 'T';
    input.holdLocked = false;
    // The same board without a blueprint still takes the four-line clear, so only the goal moved the decision.
    const { architect: _architect, ...ordinary } = input;
    expect(chosenOutcome(ordinary).lines).toBe(4);
    expect(chosenOutcome(input).lines).toBe(1);
  });

  it('rejects early lock-out landings before forecasting clears or blueprint credit', () => {
    const grid = well(0, []);
    grid.cells.fill(1, grid.dimensions.visibleTop * grid.dimensions.width);
    const input = request('foundation', grid, 'I', 'easy', 5);
    input.activePose.y--;
    const ranked = rankPlacements(input);
    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked.every((candidate) => candidate.score === Number.NEGATIVE_INFINITY)).toBe(true);
    const actual = drive('foundation', grid, 'I', 'easy', 5);
    expect(actual.state.endReason).toBe('lockOut');
    expect(actual.state.architect!.completed).toBe(0);
  });

  it.each(['srs', 'stable'] as const)('executes full-spin paths with the frozen %s rotation preference', (rotationMode) => {
    for (const difficulty of ['normal', 'hard', 'ace'] as const) {
      const result = drive('twist', spinWell(), 'T', difficulty, 0, rotationMode);
      expect(result.clears).toContainEqual({ lines: 2, tSpin: 'full' });
      expect(result.state.architect!.completed).toBe(1);
    }
    const easy = request('twist', spinWell(), 'T', 'easy');
    expect(rankPlacements(easy).every(({ placement }) => placement.path === undefined)).toBe(true);
    expect(chosenOutcome(easy).tSpin).toBe('none');
  });

  it('forecasts real mini and full spin routes exactly, including Momentum-only mini credit', () => {
    const grid = spinWell();
    const input = request('momentum', grid, 'T', 'ace', 1);
    const candidates = rankPlacements(input).map(({ placement }) => placement).filter((placement) =>
      placementTSpin(grid, placement) !== 'none' && outcome(input, placement).lines > 0);
    expect(new Set(candidates.map((placement) => placementTSpin(grid, placement)))).toEqual(new Set(['mini', 'full']));
    for (const placement of candidates) {
      for (const current of ['twist', 'momentum'] as const) {
        let state = createBoardState({ mode: createGameMode('architect'), seed: 11, seats: [{ playerId: 'p1' }] });
        state.grid = grid;
        state.architect = { ...state.architect!, current, progress: current === 'momentum' ? 1 : 0 };
        state.pilots[0].active = { type: 'T', ...input.activePose };
        state.pilots[0].holdLocked = true;
        for (const step of placement.path!) {
          const actions = step.action === 'moveDown'
            ? Array.from({ length: step.to.y - step.from.y }, () => 'moveDown' as const)
            : [step.action];
          state = tickBoard(state, [{ playerId: 'p1', actions }]).state;
          expect(state.pilots[0].active).toEqual({ type: 'T', ...step.to });
        }
        const result = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]);
        expect(result.events).toContainEqual(expect.objectContaining({
          kind: 'lineClear', tSpin: placementTSpin(grid, placement),
        }));
        expect(result.state.architect!.completed).toBe(current === 'momentum' || placementTSpin(grid, placement) === 'full' ? 1 : 0);
      }
    }
  });

  it.each([false, true])('evaluates Roofline and Clean Slate across the entire well (wide: %s)', (wide) => {
    const pc = request('cleanSlate', well(2, [0, 1], wide), 'O');
    expect(chosenOutcome(pc).perfectClear).toBe(true);
    pc.cells[pc.dimensions.width - 1] = 1;
    expect(chosenOutcome(pc).perfectClear).toBe(false);
    const roof = request('roofline', well(0, [], wide), 'O');
    expect(architectPlacementProgress(roof.architect!, chosenOutcome(roof))).toBe(1);
    roof.cells[(roof.dimensions.height - 7) * roof.dimensions.width + roof.dimensions.width - 1] = 1;
    expect(rankPlacements(roof).every(({ placement }) =>
      architectPlacementProgress(roof.architect!, outcome(roof, placement)) === 0)).toBe(true);
  });

  it('keeps shared-well ghost reservations and the all-reserved fallback above a blueprint reward', () => {
    const input = request('tower', well(4, [6], true), 'I');
    input.profile = botProfile('ace', 'coop', 'architect');
    const { width, height } = input.dimensions;
    input.ghosts = new Set(Array.from({ length: 4 }, (_, row) => (height - 4 + row) * width + 6));
    const chosen = choosePlacement(input)!;
    expect(overlapWith(chosen, width, input.ghosts)).toBe(0);
    expect(outcome(input, chosen).lines).not.toBe(4);
    input.ghosts = new Set(Array.from({ length: input.cells.length }, (_, cell) => cell));
    expect(choosePlacement(input)).not.toBeNull();
    expect(chosenOutcome({ ...input, ghosts: new Set() }).lines).toBe(4);
  });

  it('keeps seeded decisions exact without altering the public request or its previews', () => {
    const input = request('rhythm', well(0, []), 'T', 'hard', 1);
    input.preview = ['O', 'I', 'T'];
    const before = structuredClone(input);
    const choices = (seed: number) => {
      const rng = createRng(seed);
      return Array.from({ length: 5 }, () => choosePlacement(input, rng));
    };
    expect(choices(22)).toEqual(choices(22));
    expect(input).toEqual(before);
  });
});

describe('shared predicates, conservative forecasts and setup', () => {
  function evaluated(goal: BlueprintId, progress: number, result: ArchitectPlacement, grid = result.settledGrid) {
    return evaluateArchitectPlacement(
      { current: goal, progress }, result, boardFeatures(grid.cells, grid.dimensions),
      boardFeatures(result.settledGrid.cells, result.settledGrid.dimensions),
      botProfile('normal', 'versus', 'architect').weights, true,
    );
  }

  it('uses the engine distinction between mini/full/zero-line spins and exact four/single clears', () => {
    const settledGrid = well(0, []);
    for (const tSpin of ['none', 'mini', 'full'] as const) {
      for (const lines of [0, 1, 2, 3, 4, 5]) {
        const result = { tSpin, lines, perfectClear: false, settledGrid };
        expect(evaluated('twist', 0, result).next === null).toBe(tSpin === 'full' && lines > 0);
        expect(evaluated('tower', 0, result).next === null).toBe(lines === 4);
        expect(evaluated('precision', 2, result).next === null).toBe(lines === 1);
        expect(evaluated('momentum', 1, result).next).toEqual(lines === 0
          ? { current: 'momentum', progress: 1 }
          : lines === 4 || tSpin !== 'none' ? null : { current: 'momentum', progress: 0 });
        expect(evaluated('rhythm', 1, result).next).toEqual(lines > 0 ? null : { current: 'rhythm', progress: 0 });
      }
    }
  });

  it('prefers preserving Momentum over a nondifficult clear but never treats that nonclear as progress', () => {
    const input = request('momentum', well(4, [0]), 'T', 'normal', 1);
    const result = chosenOutcome(input);
    expect(result.lines === 0 || result.tSpin !== 'none' || result.lines === 4).toBe(true);
    const quiet = { lines: 0, tSpin: 'none' as const, perfectClear: false, settledGrid: well(0, []) };
    expect(evaluated('momentum', 1, quiet).next).toEqual({ current: 'momentum', progress: 1 });
    expect(evaluated('rhythm', 1, quiet).adjustment).toBeLessThan(evaluated('momentum', 1, quiet).adjustment);
  });

  it('prepares a guarded I-well and a full-spin pocket without needing hidden previews', () => {
    const stack = well(4, [0]);
    const empty = well(0, []);
    const result = (settledGrid: Grid): ArchitectPlacement => ({ lines: 0, tSpin: 'none', perfectClear: false, settledGrid });
    expect(evaluated('tower', 0, result(stack)).adjustment).toBeGreaterThan(evaluated('tower', 0, result(empty)).adjustment);
    expect(evaluated('twist', 0, result(spinWell())).adjustment).toBeGreaterThan(evaluated('twist', 0, result(empty)).adjustment);
  });

  it('stops forecasting at the completed current goal and does not borrow progress from the next blueprint', () => {
    const result = { lines: 4, tSpin: 'none' as const, perfectClear: true, settledGrid: well(0, []) };
    expect(evaluated('foundation', 5, result).next).toBeNull();
    const input = request('foundation', well(4, [0]), 'I', 'normal', 5);
    input.preview = ['O'];
    const immediate = rankPlacements({ ...input, preview: [] })[0];
    const after = outcome(input, immediate.placement).settledGrid;
    const preview = request('tower', after, 'O', 'easy');
    const { architect: _, ...ordinaryPreview } = preview;
    ordinaryPreview.profile = { ...input.profile, lookahead: 0 };
    expect(rankPlacements(input)[0].score).toBeCloseTo(immediate.score + rankPlacements(ordinaryPreview)[0].score, 10);
  });

  it('charges buried cells against a goal reward and still surrenders it at the ceiling', () => {
    const flat = well(0, []);
    const holes = well(0, []);
    holes.cells[(holes.dimensions.height - 2) * holes.dimensions.width] = 1;
    const result = { lines: 0, tSpin: 'none' as const, perfectClear: false, settledGrid: holes };
    expect(evaluated('roofline', 0, result, flat).next).toBeNull();
    // Completing the blueprint outweighs one buried cell, but pays for it.
    const buried = evaluated('roofline', 0, result, flat).adjustment;
    expect(buried).toBeGreaterThan(0);
    expect(buried).toBeLessThan(evaluated('roofline', 0, result, holes).adjustment);
    const ceiling = well(0, []);
    ceiling.cells[0] = 1;
    expect(evaluated('foundation', 5, { ...result, lines: 1, settledGrid: ceiling }).adjustment).toBe(0);
  });

  it('predicts exact shape boundaries and rejects an empty opening as a perfect clear', () => {
    for (const spread of [2, 3]) {
      const grid = well(0, [], true);
      const { width, height } = grid.dimensions;
      for (let x = 0; x < width; x++) grid.cells[(height - (x === width - 1 ? spread + 1 : 1)) * width + x] = 1;
      const result = { lines: 0, tSpin: 'none' as const, perfectClear: false, settledGrid: grid };
      expect(evaluated('roofline', 0, result).next === null).toBe(spread === 2);
    }
    for (const height of [6, 7]) {
      const grid = well(0, []);
      grid.cells[(grid.dimensions.height - height) * grid.dimensions.width] = 1;
      const result = { lines: 0, tSpin: 'none' as const, perfectClear: false, settledGrid: grid };
      expect(evaluated('lowProfile', 2, result).next).toEqual(height === 6 ? null : { current: 'lowProfile', progress: 0 });
    }
    expect(evaluated('cleanSlate', 0, {
      lines: 0, tSpin: 'none', perfectClear: true, settledGrid: well(0, []),
    }).next).toEqual({ current: 'cleanSlate', progress: 0 });
  });

  it('retains the normal non-spin candidate graph for ordinary play and unskilled Architect', () => {
    const grid = spinWell();
    const pose = spawnPose('T', grid, 0, 1);
    const ordinary = reachablePlacements(grid, 'T', pose, false, true, 1, 0, 'srs');
    expect(reachablePlacements(grid, 'T', pose, false, true, 1, 0, 'srs', false)).toEqual(ordinary);
    expect(reachablePlacements(grid, 'T', pose, false, false, 28, 0, 'srs', true)).toEqual(
      reachablePlacements(grid, 'T', pose, false, false, 28, 0, 'srs'),
    );
    const spins = reachablePlacements(grid, 'T', pose, false, true, 1, 0, 'srs', true);
    expect(spins.length).toBeGreaterThan(ordinary.length);
    for (const placement of ordinary) expect(spins).toContainEqual(placement);
    expect(spins.some((placement) => placementTSpin(grid, placement) === 'full')).toBe(true);
    const keys = spins.map((placement) => `${placement.x}:${placement.y}:${placement.rotation}:${placementTSpin(grid, placement)}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it.each(BOT_DIFFICULTIES)('keeps %s preview work inside its existing beam/depth budget', (difficulty) => {
    const input = request('lowProfile', well(0, []), 'O', difficulty);
    input.preview = ['I', 'T', 'O', 'J'];
    const reachable = vi.spyOn(placements, 'reachablePlacements');
    try {
      rankPlacements(input);
      const calls = reachable.mock.calls.length;
      const { architect: _, ...ordinary } = input;
      reachable.mockClear();
      rankPlacements(ordinary);
      expect(calls).toBe(reachable.mock.calls.length);
      expect(calls).toBe(difficulty === 'easy' ? 1 : difficulty === 'normal' ? 7 : 21);
      expect(reachable.mock.calls.slice(1).every((args) => args[4] === false)).toBe(true);
    } finally {
      reachable.mockRestore();
    }
  });

  it.each([STANDARD_BOARD, EXTENDED_BOARD])('bounds spin alternatives to existing reachable poses in a $width-column well', (dimensions) => {
    const grid = createGrid(dimensions);
    const { width, height } = dimensions;
    for (let x = 0; x < width; x++) {
      grid.cells[(height - 1) * width + x] = x % 4 === 1 ? 0 : 1;
      grid.cells[(height - 2) * width + x] = x % 4 === 3 ? 1 : 0;
      grid.cells[(height - 3) * width + x] = x % 4 === 0 ? 1 : 0;
    }
    const pose = spawnPose('T', grid, 0, 1);
    const key = (placement: Placement) => `${placement.x}:${placement.y}:${placement.rotation}`;
    for (const difficulty of BOT_DIFFICULTIES) {
      const profile = botProfile(difficulty, 'coop', 'architect');
      for (const rotationMode of ['srs', 'stable'] as const) {
        for (const lockTicks of [0, 20, 29]) {
          const args = [grid, 'T', pose, false, profile.skilledMoves, profile.moveIntervalTicks, lockTicks, rotationMode] as const;
          const ordinary = reachablePlacements(...args);
          const architect = reachablePlacements(...args, true);
          expect(architect.slice(0, ordinary.length)).toEqual(ordinary);
          expect(architect.length).toBeLessThanOrEqual(ordinary.length * 3);
          const allowed = new Set(ordinary.map(key));
          for (const placement of architect) expect(allowed.has(key(placement))).toBe(true);
          if (!profile.skilledMoves) expect(architect).toEqual(ordinary);
        }
      }
    }
  });
});

describe('public objective re-aiming', () => {
  it.each(['current', 'progress', 'completed'] as const)('replans a shared goal after %s changes without renewing input cadence', (field) => {
    const grid = well(4, [0]);
    const state = createBoardState({ mode: createGameMode('architect'), seed: 11, seats: [{ playerId: 'p1' }, { playerId: 'p2' }] });
    state.grid = grid;
    state.pilots[0].active = { type: 'I', ...spawnPose('I', grid, 0, 2) };
    state.pilots[0].holdLocked = true;
    const board = {
      ...toBoardSnapshot(state), boardId: 'b1',
      architect: architectSnapshot({ ...createArchitectState(11), current: 'momentum' }, 0),
      players: [{ id: 'p1', name: 'Bot', seat: 0 }, { id: 'p2', name: 'Human', seat: 1 }],
    };
    board.pilots[0].next = [];
    const bot = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty: 'normal', rng: createRng(1) });
    const observe = (tick: number) => bot.observe({
      tick, matchMode: 'coop', gameMode: 'architect', board, pilot: board.pilots[0], opponents: [],
    });
    const plan = vi.spyOn(search, 'choosePlacement');
    try {
      for (let tick = 0; tick < 36; tick++) expect(observe(tick)).toEqual([]);
      expect(observe(36)).not.toEqual([]);
      expect(plan).toHaveBeenCalledTimes(1);
      board.architect = {
        ...board.architect,
        ...(field === 'current' ? { current: 'precision' } : { [field]: 1 }),
      };
      for (let tick = 37; tick < 46; tick++) expect(observe(tick)).toEqual([]);
      expect(plan).toHaveBeenCalledTimes(1);
      observe(46);
      expect(plan).toHaveBeenCalledTimes(2);
      expect(plan.mock.calls[1][0].architect).toEqual(board.architect);
      board.architect = { ...board.architect, speedBonus: 0, next: 'cleanSlate' };
      for (let tick = 47; tick <= 56; tick++) observe(tick);
      expect(plan).toHaveBeenCalledTimes(2);
    } finally {
      plan.mockRestore();
    }
  });
});
