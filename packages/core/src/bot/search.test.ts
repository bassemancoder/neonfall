import { describe, expect, it, vi } from 'vitest';
import { absoluteCells, clearRows, collides, createGrid, findFullRows, lockCells, type Grid } from '../engine/board';
import { boardDimensions, STANDARD_BOARD } from '../engine/constants';
import { createGameMode } from '../engine/modes';
import { spawnPosition, type PieceType } from '../engine/pieces';
import { tickBoard } from '../engine/reducer';
import { createRng, nextInt } from '../engine/rng';
import { createBoardState } from '../engine/state';
import { LOCK_DELAY_TICKS } from '../engine/timing';
import { boardFeatures } from './evaluate';
import { poseAfterSpin, reachablePlacements, spawnPose, type Placement } from './placement';
import * as placements from './placement';
import { botProfile } from './profiles';
import { choosePlacement, rankPlacements, type SearchRequest } from './search';
import { BOT_DIFFICULTIES, type BotDifficulty } from './types';

function request(difficulty: BotDifficulty = 'easy', activeType: PieceType = 'O'): SearchRequest {
  const grid = createGrid(STANDARD_BOARD);
  return {
    cells: grid.cells,
    dimensions: grid.dimensions,
    activeType,
    activePose: spawnPose(activeType, grid, 0, 1),
    holdCandidate: null,
    holdEmpty: true,
    holdLocked: true,
    preview: ['I', 'T'],
    lane: 0,
    laneCount: 1,
    ghosts: new Set(),
    profile: botProfile(difficulty, 'versus', 'marathon'),
  };
}

function landingKey(placement: Placement): string {
  const cells = absoluteCells(placement.type, placement.rotation, placement.x, placement.y)
    .map((cell) => cell.y * STANDARD_BOARD.width + cell.x)
    .sort((a, b) => a - b);
  return `${placement.type}:${placement.fromHold}:${cells.join(',')}`;
}

function sample(input: SearchRequest, seed = 1): Placement[] {
  const rng = createRng(seed);
  return Array.from({ length: 32 }, () => {
    const chosen = choosePlacement(input, rng);
    expect(chosen).not.toBeNull();
    return chosen!;
  });
}

function zeroWeights(input: SearchRequest): void {
  input.profile.weights = {
    landingHeight: 0,
    rowsCleared: 0,
    rowTransitions: 0,
    columnTransitions: 0,
    holes: 0,
    blocksAboveHoles: 0,
    wellSums: 0,
    fourLineWell: 0,
    fourLineClear: 0,
    ceiling: 0,
    overlap: 0,
  };
}

describe('protecting columns with holes', () => {
  function buriedRequest(difficulty: BotDifficulty, width = 10): SearchRequest {
    const input = request(difficulty, 'Z');
    input.dimensions = boardDimensions(width, 20, 20);
    input.cells = createGrid(input.dimensions).cells;
    const rows = ['#.........', '#......##.', '#.#....##.', '####...##.', '#.####.##.', '#########.'];
    for (const [offset, row] of rows.entries()) {
      for (let column = 0; column < width; column++) {
        if (column < width - row.length || row[column - (width - row.length)] === '#') {
          input.cells[(input.dimensions.height - rows.length + offset) * width + column] = 1;
        }
      }
    }
    input.activePose = spawnPose(input.activeType, { cells: input.cells, dimensions: input.dimensions }, 0, 1);
    input.preview = [];
    return input;
  }

  function coveredRowsRequest(difficulty: BotDifficulty, activeType: PieceType): SearchRequest {
    const input = request(difficulty, activeType);
    input.preview = [];
    const { width, height } = input.dimensions;
    for (let row = height - 3; row < height; row++) {
      for (let column = 0; column < width - 1; column++) input.cells[row * width + column] = 1;
    }
    input.cells[(height - 1) * width + 2] = 0;
    return input;
  }

  function settled(input: SearchRequest, placement: Placement): Grid {
    const grid = lockCells(input, placement.type, placement.rotation, placement.x, placement.y);
    return clearRows(grid, findFullRows(grid));
  }

  function coveringBlocks(grid: Grid): number {
    let total = 0;
    for (let column = 0; column < grid.dimensions.width; column++) {
      let emptyBelow = false;
      for (let row = grid.dimensions.height - 1; row >= 0; row--) {
        if (grid.cells[row * grid.dimensions.width + column] === 0) emptyBelow = true;
        else if (emptyBelow) total++;
      }
    }
    return total;
  }

  it.each(BOT_DIFFICULTIES.flatMap(difficulty => [10, 20].map(width => ({ difficulty, width }))))(
    '$difficulty avoids further burial on a $width-column board without creating another hole', ({ difficulty, width }) => {
      const input = buriedRequest(difficulty, width);
      const before = input.cells.slice();
      const oldProfile = {
        ...input.profile, weights: { ...input.profile.weights, blocksAboveHoles: 0 },
      };
      const oldChoice = choosePlacement({ ...input, profile: oldProfile })!;
      const choice = choosePlacement(input)!;
      const oldGrid = settled(input, oldChoice);
      const newGrid = settled(input, choice);
      const grid = { cells: input.cells, dimensions: input.dimensions };

      expect(findFullRows(lockCells(input, choice.type, choice.rotation, choice.x, choice.y))).toHaveLength(0);
      expect(findFullRows(lockCells(input, oldChoice.type, oldChoice.rotation, oldChoice.x, oldChoice.y))).toHaveLength(0);
      expect(boardFeatures(oldGrid.cells, input.dimensions).holes).toBe(1);
      expect(boardFeatures(newGrid.cells, input.dimensions).holes).toBe(1);
      expect(coveringBlocks(oldGrid)).toBe(coveringBlocks(grid) + 2);
      expect(coveringBlocks(newGrid)).toBe(coveringBlocks(grid));
      expect(absoluteCells(choice.type, choice.rotation, choice.x, choice.y).some(cell => cell.x === width - 9)).toBe(false);
      expect(input.cells).toEqual(before);
    },
  );

  it.each(BOT_DIFFICULTIES)('%s clears the covering rows instead of treating their column as forbidden', (difficulty) => {
    const input = coveredRowsRequest(difficulty, 'I');
    const before = { cells: input.cells, dimensions: input.dimensions };
    expect(coveringBlocks(before)).toBe(2);
    const choice = choosePlacement(input)!;
    const locked = lockCells(input, choice.type, choice.rotation, choice.x, choice.y);
    expect(findFullRows(locked)).toHaveLength(2);
    expect(coveringBlocks(settled(input, choice))).toBe(0);
  });

  it('scores both current and held pieces on their distinct post-clear covering blocks', () => {
    const input = coveredRowsRequest('normal', 'O');
    input.holdLocked = false;
    input.holdCandidate = 'I';
    zeroWeights(input);
    input.profile.weights.blocksAboveHoles = -2;
    const ranked = rankPlacements(input);
    expect(ranked.some(entry => entry.placement.fromHold)).toBe(true);
    expect(ranked.some(entry => !entry.placement.fromHold)).toBe(true);
    expect(ranked.some(({ placement }) => {
      const locked = lockCells(input, placement.type, placement.rotation, placement.x, placement.y);
      return coveringBlocks(locked) > coveringBlocks(settled(input, placement));
    })).toBe(true);
    for (const entry of ranked) {
      expect(entry.score).toBe(0 - 2 * coveringBlocks(settled(input, entry.placement)));
    }
  });

  it('includes the covering blocks left by the preview, not only the active piece', () => {
    const input = buriedRequest('easy');
    input.activePose = { rotation: 1, x: 0, y: input.dimensions.height - 6 };
    input.elapsedLockTicks = LOCK_DELAY_TICKS;
    zeroWeights(input);
    input.profile.weights.blocksAboveHoles = -2;
    input.profile.lookahead = 1;
    const before = input.cells.slice();
    const immediate = rankPlacements(input);
    expect(immediate).toHaveLength(1);
    const after = settled(input, immediate[0].placement);
    const nextType = 'O';
    const nextPlacements = reachablePlacements(after, nextType, spawnPose(nextType, after, 0, 1), false);
    const nextCounts = nextPlacements.map(placement => {
      const locked = lockCells(after, placement.type, placement.rotation, placement.x, placement.y);
      return coveringBlocks(clearRows(locked, findFullRows(locked)));
    });
    expect(nextCounts.length).toBeGreaterThan(0);
    expect(Math.min(...nextCounts)).toBeGreaterThan(0);
    const ranked = rankPlacements({ ...input, preview: [nextType] });
    expect(ranked).toHaveLength(1);
    expect(ranked[0].score).toBe(-2 * (coveringBlocks(after) + Math.min(...nextCounts)));
    expect(ranked[0].score).toBeLessThan(immediate[0].score);
    expect(input.cells).toEqual(before);
  });

  it('keeps a legal landing available when further burial is unavoidable', () => {
    const input = buriedRequest('easy');
    input.activePose = { rotation: 1, x: 0, y: input.dimensions.height - 6 };
    input.elapsedLockTicks = LOCK_DELAY_TICKS;
    const ranked = rankPlacements(input);
    expect(ranked).toHaveLength(1);
    expect(Number.isFinite(ranked[0].score)).toBe(true);
    expect(coveringBlocks(settled(input, ranked[0].placement))).toBe(3);
  });
});

describe('adaptive hold and preview entries', () => {
  it.each([false, true])('searches the actual reducer hold pose on the current grid (crowded: %s)', (crowded) => {
    const input = request('ace', 'I');
    input.preview = [];
    input.holdCandidate = 'O';
    input.holdEmpty = false;
    input.holdLocked = false;
    const grid = { dimensions: input.dimensions, cells: input.cells };
    const original = spawnPosition('O', input.dimensions);
    if (crowded) input.cells[(input.dimensions.visibleTop + 1) * input.dimensions.width + original.x + 1] = 1;

    const state = createBoardState({
      mode: createGameMode('marathon'), seed: 11, seats: [{ playerId: 'p1' }],
    });
    state.grid = grid;
    state.pilots[0].active = { type: input.activeType, ...input.activePose };
    state.pilots[0].hold = 'O';
    const held = tickBoard(state, [{ playerId: 'p1', actions: ['hold'] }]).state;
    expect(held.status).toBe('playing');
    expect(held.pilots[0].active).toEqual({
      type: 'O', rotation: 0, x: original.x, y: original.y + (crowded ? 0 : 1),
    });
    const expected = reachablePlacements(
      grid, 'O', held.pilots[0].active!, true, input.profile.skilledMoves, input.profile.moveIntervalTicks,
    );
    const predicted = rankPlacements(input).filter((entry) => entry.placement.fromHold);
    expect(expected.length).toBeGreaterThan(0);
    expect(predicted.map((entry) => landingKey(entry.placement)).sort()).toEqual(expected.map(landingKey).sort());
  });

  it.each(BOT_DIFFICULTIES)('%s rejects a blocked hold while keeping the actual falling pose playable', (difficulty) => {
    const input = request(difficulty);
    input.preview = [];
    input.holdCandidate = 'T';
    input.holdEmpty = false;
    input.holdLocked = false;
    input.activePose = { rotation: 0, x: -1, y: input.dimensions.height - 4 };
    const original = spawnPosition('T', input.dimensions);
    input.cells[original.y * input.dimensions.width + original.x + 1] = 1;
    const grid = { dimensions: input.dimensions, cells: input.cells };
    expect(collides(grid, 'T', 0, original.x, original.y)).toBe(true);
    expect(collides(grid, 'T', 0, original.x, original.y + 1)).toBe(false);
    const blockedPose = { rotation: 0 as const, ...original };
    expect(poseAfterSpin(grid, 'T', blockedPose, 'cw')).not.toBeNull();
    expect(collides(grid, 'T', 0, original.x + 1, original.y)).toBe(false);
    const expected = reachablePlacements(
      grid, input.activeType, input.activePose, false, input.profile.skilledMoves, input.profile.moveIntervalTicks,
    );
    const ranked = rankPlacements(input);
    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked.every((entry) => !entry.placement.fromHold)).toBe(true);
    expect(ranked.map((entry) => landingKey(entry.placement)).sort()).toEqual(expected.map(landingKey).sort());
  });

  it('keeps non-skilled escape moves and rotations when the stack overlaps an actual falling piece', () => {
    const input = request('easy', 'T');
    input.preview = [];
    input.activePose = { rotation: 0, x: 3, y: input.dimensions.visibleTop + 4 };
    const { x, y } = input.activePose;
    input.cells[y * input.dimensions.width + x + 1] = 1;
    const grid = { dimensions: input.dimensions, cells: input.cells };
    expect(collides(grid, input.activeType, 0, x, y)).toBe(true);
    expect(collides(grid, input.activeType, 0, x + 1, y)).toBe(false);
    expect(poseAfterSpin(grid, input.activeType, input.activePose, 'cw')).not.toBeNull();

    const ranked = rankPlacements(input);
    expect(ranked.some(({ placement }) => placement.rotation === 0 && placement.x === x + 1)).toBe(true);
    expect(ranked.some(({ placement }) => placement.rotation === 1)).toBe(true);
    expect(ranked.every(({ placement }) => !collides(
      grid, placement.type, placement.rotation, placement.x, placement.y,
    ))).toBe(true);
    expect(rankPlacements({ ...input, profile: { ...input.profile, skilledMoves: true } })).toEqual([]);
  });

  function clearingRequest(): SearchRequest {
    const input = request('easy', 'I');
    input.dimensions = boardDimensions(4, 6, 2);
    input.cells = createGrid(input.dimensions).cells;
    input.activePose = { rotation: 0, x: 0, y: input.dimensions.height - 2 };
    // The active piece can only finish its drop, keeping the preview branch unambiguous.
    input.elapsedLockTicks = LOCK_DELAY_TICKS;
    input.preview = ['O', 'O'];
    input.profile.moveIntervalTicks = 1;
    input.profile.beamWidth = 1;
    input.profile.lookahead = 1;
    zeroWeights(input);
    input.profile.weights.landingHeight = 1;
    return input;
  }

  it('selects spawn poses from the settled and cleared grid at every preview ply', () => {
    const input = clearingRequest();
    const { width, visibleTop } = input.dimensions;
    input.cells[(visibleTop + 1) * width + 1] = 1;
    input.cells[visibleTop * width + 3] = 1;
    const before = new Uint8Array(input.cells);
    const grid = { dimensions: input.dimensions, cells: input.cells };
    expect(spawnPose('O', grid, 0, 1).y).toBe(visibleTop - 1);

    const immediate = rankPlacements({ ...input, preview: [] });
    expect(immediate).toHaveLength(1);
    const placement = immediate[0].placement;
    const locked = lockCells(grid, placement.type, placement.rotation, placement.x, placement.y);
    const rows = findFullRows(locked);
    expect(rows).toEqual([input.dimensions.height - 1]);
    const after = clearRows(locked, rows);
    const nextPose = spawnPose('O', after, 0, 1);
    expect(nextPose.y).toBe(visibleTop);
    const next = rankPlacements({
      ...input, cells: after.cells, activeType: 'O', activePose: nextPose, elapsedLockTicks: 0, preview: [],
    });
    expect(next[0].score).toBe(5);
    const onePly = rankPlacements(input);
    expect(onePly).toHaveLength(1);
    expect(onePly[0].score).toBe(immediate[0].score + next[0].score);
    expect(onePly[0].score).toBe(6);

    // The next O fills the entry, so the following preview must block out on that new grid.
    input.profile.lookahead = 2;
    const twoPly = rankPlacements(input);
    expect(twoPly).toHaveLength(1);
    expect(twoPly[0].score).toBe(Number.NEGATIVE_INFINITY);
    expect(input.cells).toEqual(before);
  });

  it('does not let a preview bypass an original entry blocked by the simulated line clear', () => {
    const input = clearingRequest();
    input.preview = ['T'];
    input.cells[1] = 1;
    const grid = { dimensions: input.dimensions, cells: input.cells };
    expect(spawnPose('T', grid, 0, 1).y).toBe(input.dimensions.visibleTop);
    const placement = rankPlacements({ ...input, preview: [] })[0].placement;
    const locked = lockCells(grid, placement.type, placement.rotation, placement.x, placement.y);
    const after = clearRows(locked, findFullRows(locked));
    const original = spawnPosition('T', input.dimensions);
    expect(collides(after, 'T', 0, original.x, original.y)).toBe(true);
    expect(collides(after, 'T', 0, original.x, original.y + 1)).toBe(false);
    expect(rankPlacements(input)[0].score).toBe(Number.NEGATIVE_INFINITY);
  });
});

describe('ordinary planning work', () => {
  it.each(BOT_DIFFICULTIES)('does not repeat ghost overlap work in %s preview scoring', (difficulty) => {
    const input = request(difficulty);
    input.ghosts = new Set([-1]);
    const candidateCounts: number[] = [];
    const enumerate = placements.reachablePlacements;
    const reachable = vi.spyOn(placements, 'reachablePlacements').mockImplementation((...args) => {
      const candidates = enumerate(...args);
      candidateCounts.push(candidates.length);
      return candidates;
    });
    const has = vi.spyOn(input.ghosts, 'has');
    try {
      rankPlacements(input);
      const immediate = candidateCounts[0];
      const previews = candidateCounts.slice(1).reduce((sum, count) => sum + count, 0);
      // The first ply needs a reservation count as well as its score; previews need only the score.
      expect(has).toHaveBeenCalledTimes(immediate * 8 + previews * 4);
    } finally {
      reachable.mockRestore();
      has.mockRestore();
    }
  });
});

describe('seeded best-score tie-breaking', () => {
  it('gives a held replacement a fresh landing deadline without renewing the active piece', () => {
    const input = request('normal');
    input.elapsedLockTicks = LOCK_DELAY_TICKS;
    input.holdLocked = false;
    input.holdCandidate = 'O';
    const ranked = rankPlacements(input);
    const active = ranked.filter((entry) => !entry.placement.fromHold);
    const held = ranked.filter((entry) => entry.placement.fromHold);
    expect(active).toHaveLength(1);
    expect(active[0].placement.x).toBe(input.activePose.x);
    expect(held.some((entry) => entry.placement.x !== input.activePose.x)).toBe(true);
  });

  it('keeps the original first-ranked choice when no RNG is supplied', () => {
    const input = request('hard');
    expect(choosePlacement(input)).toEqual(rankPlacements(input)[0].placement);
  });

  it.each(BOT_DIFFICULTIES)('%s only chooses exactly best-scoring searched placements', (difficulty) => {
    const input = request(difficulty);
    input.holdCandidate = 'I';
    input.holdLocked = false;
    const ranked = rankPlacements(input);
    const searched = input.profile.lookahead > 0
      ? ranked.slice(0, input.profile.beamWidth)
      : ranked;
    const best = searched.filter((entry) => entry.score === ranked[0].score);
    const before = new Uint8Array(input.cells);

    for (const chosen of sample(input)) {
      expect(best.map((entry) => entry.placement)).toContainEqual(chosen);
    }
    expect(input.cells).toEqual(before);
  });

  it('varies between distinct tied landings instead of always taking the first', () => {
    const input = request();
    const best = rankPlacements(input).filter((entry, _, ranked) => entry.score === ranked[0].score);
    const expected = new Set(best.map((entry) => landingKey(entry.placement)));

    expect(expected.size).toBe(2);
    expect(new Set(sample(input).map(landingKey))).toEqual(expected);
  });

  it('reproduces a sequence from the same seed and varies it with a different seed', () => {
    const input = request();
    const first = sample(input, 42);

    expect(sample(input, 42)).toEqual(first);
    expect(sample(input, 43)).not.toEqual(first);
  });

  it('does not include even slightly worse scores in the tie', () => {
    const input = request();
    zeroWeights(input);
    input.profile.weights.rowTransitions = -1e-10;
    const ranked = rankPlacements(input);
    const best = ranked.filter((entry) => entry.score === ranked[0].score);
    const worse = ranked.find((entry) => entry.score !== ranked[0].score)!;

    expect(worse.score).toBeLessThan(ranked[0].score);
    expect(ranked[0].score - worse.score).toBeLessThan(1e-8);
    for (const chosen of sample(input)) {
      expect(best.map((entry) => entry.placement)).toContainEqual(chosen);
    }
  });

  it('never mixes an unsearched tail into a lookahead tie', () => {
    const input = request('normal');
    input.profile.beamWidth = 2;
    zeroWeights(input);
    const ranked = rankPlacements(input);
    const searched = ranked.slice(0, 2).map((entry) => entry.placement);

    expect(ranked.length).toBeGreaterThan(2);
    expect(ranked.every((entry) => entry.score === 0)).toBe(true);
    const chosen = sample(input);
    for (const placement of chosen) expect(searched).toContainEqual(placement);
    expect(new Set(chosen.map(landingKey)).size).toBe(2);
  });

  it.each(['no lookahead', 'no preview'] as const)('considers every tied landing with %s', (condition) => {
    const input = request('hard');
    input.profile.beamWidth = 1;
    if (condition === 'no lookahead') input.profile.lookahead = 0;
    else input.preview = [];
    zeroWeights(input);

    const ranked = rankPlacements(input);
    expect(ranked).toHaveLength(9);
    const rng = createRng(1);
    const expected = Array.from({ length: 32 }, () => ranked[nextInt(rng, ranked.length)].placement);
    expect(sample(input)).toEqual(expected);
  });

  it('counts equivalent rotations once, retaining the first route to each landing', () => {
    const input = request('easy', 'I');
    const ranked = rankPlacements(input);
    const best = ranked.filter((entry) => entry.score === ranked[0].score);
    const representatives = new Map<string, Placement>();
    for (const { placement } of best) {
      const key = landingKey(placement);
      if (!representatives.has(key)) representatives.set(key, placement);
    }

    expect(best.length).toBeGreaterThan(representatives.size);
    const chosen = sample(input);
    expect(new Set(chosen.map(landingKey))).toEqual(new Set(representatives.keys()));
    for (const placement of chosen) {
      expect(placement).toEqual(representatives.get(landingKey(placement)));
    }
  });

  it('does not waste a hold on an equivalent landing of an identical held piece', () => {
    const input = request();
    input.holdCandidate = 'O';
    input.holdEmpty = false;
    input.holdLocked = false;

    const chosen = sample(input);
    expect(new Set(chosen.map(landingKey)).size).toBe(2);
    expect(chosen.every((placement) => !placement.fromHold)).toBe(true);
  });

  it('keeps an empty-hold choice distinct because it advances the piece queue', () => {
    const input = request();
    input.holdCandidate = 'O';
    input.holdLocked = false;
    input.preview = ['O', 'I'];

    const chosen = sample(input);
    expect(chosen.some((placement) => placement.fromHold)).toBe(true);
    expect(chosen.some((placement) => !placement.fromHold)).toBe(true);
  });

  it.each(['O', 'I'] as const)('keeps the unique best %s landing without consuming randomness', (type) => {
    const input = request('easy', type);
    const { width, height } = input.dimensions;
    const gap = type === 'O' ? 2 : 4;
    for (let x = gap; x < width; x++) input.cells[(height - 1) * width + x] = 1;
    const ranked = rankPlacements(input);
    const best = ranked.filter((entry) => entry.score === ranked[0].score);
    expect(new Set(best.map((entry) => landingKey(entry.placement))).size).toBe(1);

    const rng = createRng(42);
    expect(choosePlacement(input, rng)).toEqual(ranked[0].placement);
    expect(rng.seed).toBe(42);
  });

  it('returns no placement without consuming randomness when the spawn is blocked', () => {
    const input = request('hard');
    input.cells.fill(1);
    const rng = createRng(42);

    expect(choosePlacement(input, rng)).toBeNull();
    expect(rng.seed).toBe(42);
  });
});
