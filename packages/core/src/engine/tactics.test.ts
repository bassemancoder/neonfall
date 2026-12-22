import { describe, expect, it } from 'vitest';
import { absoluteCells, cellIndex, packCell, type Grid } from './board';
import { PIECE_CELL_VALUE, PIECE_TYPES, type PieceType } from './pieces';
import { projectedPlanarRotation } from './projected3d';
import {
  applyTacticsTurn, burnFalls, createTacticsState, isTacticsFinished, landTacticsPiece, replayTactics, scoreTacticsPlacement, settleBlow, settleBurn,
  spawnTacticsPiece, stepTacticsPiece, tacticsAnimationTimeline, tacticsBagRemaining, tacticsBlow, tacticsBlowPreview, tacticsBurnTargets, tacticsCurrentPlayer, tacticsHistory,
  tacticsOwnerAt,
  tacticsPieceFor, tacticsPiecesFor, tacticsPlacements, tacticsPublicView, tacticsStandings, TACTICS_ANIMATION_MS, TACTICS_DANGER_ROWS, TACTICS_MAX_PATH,
  TACTICS_BLOW_BONUS, TACTICS_BURN_COST, TACTICS_FINISHER_BONUS, TACTICS_HOLE_TAX, TACTICS_OPEN_BONUS, TACTICS_OVERFLOW_PENALTY, TACTICS_PERFECT_CLEAR_BONUS,
  TACTICS_POT_MAX,
  TACTICS_POT_PER_TURN, TACTICS_BOARD, TACTICS_PIT_ROWS, tacticsColumnHoles, tacticsCoveredHoles,
  type TacticsPlacement, type TacticsState, type TacticsTurn,
} from './tactics';
import { tacticsGameStats } from './tacticsStats';

const CONFIG = { seed: 1234, players: 2, piecesPerPlayer: 10 };

function fill(grid: Grid, y: number, xs: readonly number[], owner: number): void {
  for (const x of xs) grid.cells[cellIndex(grid.dimensions, x, y)] = packCell(PIECE_CELL_VALUE.O, owner + 1);
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

function withBoard(state: TacticsState, market: PieceType[], build: (grid: Grid) => void): TacticsState {
  const grid = { dimensions: state.grid.dimensions, cells: new Uint8Array(state.grid.cells) };
  build(grid);
  return { ...state, grid, market };
}

function apply(state: TacticsState, turn: Omit<TacticsTurn, 'turn'>): ReturnType<typeof applyTacticsTurn> {
  return applyTacticsTurn(state, { turn: state.turn, ...turn });
}

function applied(state: TacticsState, turn: Omit<TacticsTurn, 'turn'>) {
  const result = apply(state, turn);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

function landingAt(state: TacticsState, type: PieceType, cells: string[]): TacticsPlacement {
  const key = (placement: TacticsPlacement) =>
    absoluteCells(placement.piece.type, placement.piece.rotation, placement.piece.x, placement.piece.y)
      .map(({ x, y }) => `${x},${y}`).sort().join(' ');
  const found = tacticsPlacements(state.grid, type).find((placement) => key(placement) === [...cells].sort().join(' '));
  if (!found) throw new Error(`No ${type} landing at ${cells.join(' ')}`);
  return found;
}

describe('createTacticsState', () => {
  it('applies and exactly replays projected Tilt turns while bounded bot search stays planar', () => {
    const config = { ...CONFIG, blockGeometry: 'projected3d' as const };
    const state = createTacticsState(config);
    const type = state.market[0]!;
    const spawned = spawnTacticsPiece(state.grid, type, state.config.blockGeometry)!;
    const tilted = stepTacticsPiece(state.grid, spawned, 'tilt', state.config.rotationMode)!;
    expect(tilted.projectedOrientation).not.toBe(spawned.projectedOrientation);

    const turn: TacticsTurn = { turn: 0, pick: 0, fromHold: false, path: ['tilt'], seconds: 0 };
    const result = applyTacticsTurn(state, turn);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(replayTactics(config, [turn])).toEqual(result.state);
    expect(result.outcome.cells.length).toBeLessThanOrEqual(4);

    const substitute = tacticsPlacements(
      state.grid, type, state.config.rotationMode, state.config.blockGeometry, false,
    );
    expect(substitute.length).toBeGreaterThan(0);
    expect(substitute.every((placement) => !placement.path.includes('tilt'))).toBe(true);

    const opening = spawnTacticsPiece(state.grid, 'T', state.config.blockGeometry)!;
    const queue = [opening];
    const seen = new Set([`${opening.projectedOrientation}:${opening.rotation}`]);
    let returnedFromDepth = false;
    for (let index = 0; index < queue.length; index++) {
      const piece = queue[index]!;
      const currentPlanar = projectedPlanarRotation(piece.type, piece.projectedOrientation!);
      for (const step of ['cw', 'ccw', 'flip', 'tilt'] as const) {
        const next = stepTacticsPiece(state.grid, piece, step, state.config.rotationMode);
        if (!next) continue;
        const nextPlanar = projectedPlanarRotation(next.type, next.projectedOrientation!);
        if (nextPlanar !== null) expect(next.rotation).toBe(nextPlanar);
        if (currentPlanar === null && nextPlanar !== null) returnedFromDepth = true;
        const key = `${next.projectedOrientation}:${next.rotation}`;
        if (!seen.has(key)) { seen.add(key); queue.push(next); }
      }
    }
    expect(returnedFromDepth).toBe(true);
  });

  it.each([5, 6])('deals %i holds, wraps the final seat and exactly replays a complete game', (players) => {
    const firstPlayer = players - 1;
    const config = { ...CONFIG, players, firstPlayer, piecesPerPlayer: tacticsPiecesFor(players, 'quick') };
    expect((['quick', 'standard', 'long'] as const).map((length) => tacticsPiecesFor(players, length)))
      .toEqual(players === 5 ? [5, 10, 20] : [4, 8, 16]);
    let state = createTacticsState(config);
    expect(state.holds).toHaveLength(players);
    expect(state.drawn).toBe(players + 3);
    const original = structuredClone(state);
    const turns: TacticsTurn[] = [];
    for (let index = 0; index < players * config.piecesPerPlayer; index++) {
      expect(tacticsCurrentPlayer(state)).toBe((index + firstPlayer) % players);
      const turn: TacticsTurn = { turn: index, pick: 0, fromHold: index === 0, path: [], seconds: 0 };
      const result = applyTacticsTurn(state, turn);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.reason);
      if (index === 0) {
        expect(result.state.holds[firstPlayer]).toBe(original.market[0]);
        for (const cell of result.outcome.cells) expect(tacticsOwnerAt(result.state.grid, cell.x, cell.y)).toBe(firstPlayer);
      }
      expect(result.outcome.awards).toHaveLength(players);
      state = result.state;
      turns.push(turn);
    }
    expect(isTacticsFinished(state)).toBe(true);
    expect(tacticsStandings(state)).toHaveLength(players);
    expect(replayTactics(config, turns)).toEqual(state);
    expect(createTacticsState(config)).toEqual(original);
  });

  it('plays on a start area over a pit only six rows deep', () => {
    const empty = createTacticsState(CONFIG);
    const { height, visibleHeight, visibleTop } = empty.grid.dimensions;
    expect(empty.grid.dimensions).toEqual(TACTICS_BOARD);
    expect(TACTICS_PIT_ROWS).toBe(6);
    expect(visibleHeight).toBe(TACTICS_DANGER_ROWS + TACTICS_PIT_ROWS);
    expect(height - (visibleTop + TACTICS_DANGER_ROWS)).toBe(TACTICS_PIT_ROWS);

    // A full-height stack still takes an upright I down its open column without crossing the line.
    const state = withBoard(empty, ['I', 'O', 'T'], (grid) => {
      for (let y = visibleTop + TACTICS_DANGER_ROWS; y < height; y++) fill(grid, y, range(0, 8), 1);
    });
    const upright = landingAt(state, 'I', ['9,26', '9,27', '9,28', '9,29']);
    const { outcome } = applied(state, { pick: 0, fromHold: false, path: upright.path });
    expect(outcome).toMatchObject({ overflow: false, clearedRows: [26, 27, 28, 29] });
  });

  it('deals one hold per player, then the market, from the seeded bag', () => {
    const state = createTacticsState(CONFIG);
    expect(state.holds).toHaveLength(2);
    expect(state.market).toHaveLength(3);
    expect(state.drawn).toBe(5);
    expect(state.scores).toEqual([0, 0]);
    expect(new Set([...state.holds, ...state.market]).size).toBe(5);
    expect(createTacticsState(CONFIG)).toEqual(state);
  });

  it('rejects invalid configurations', () => {
    expect(() => createTacticsState({ ...CONFIG, players: 1 })).toThrow(RangeError);
    expect(() => createTacticsState({ ...CONFIG, players: 7 })).toThrow(RangeError);
    expect(() => createTacticsState({ ...CONFIG, piecesPerPlayer: 0 })).toThrow(RangeError);
    expect(() => createTacticsState({ ...CONFIG, piecesPerPlayer: 51 })).toThrow(RangeError);
    expect(() => createTacticsState({ ...CONFIG, seed: -1 })).toThrow(RangeError);
    expect(() => createTacticsState({ ...CONFIG, firstPlayer: 2 })).toThrow(RangeError);
  });

  it('rotates turns from the first player', () => {
    let state = createTacticsState({ ...CONFIG, players: 3, firstPlayer: 2 });
    const order: number[] = [];
    for (let i = 0; i < 4; i++) {
      order.push(tacticsCurrentPlayer(state));
      state = applied(state, { pick: 0, fromHold: false, path: [] }).state;
    }
    expect(order).toEqual([2, 0, 1, 2]);
  });
});

describe('applyTacticsTurn', () => {
  it('plays the front market piece with its owner and shifts the preview up behind it', () => {
    const state = createTacticsState(CONFIG);
    const before = JSON.stringify({ ...state, grid: [...state.grid.cells] });
    const upcoming = state.bag.queue[0];
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: [] });

    expect(outcome.piece).toBe(state.market[0]);
    expect(next.market).toEqual([state.market[1], state.market[2], upcoming]);
    for (const cell of outcome.cells) expect(tacticsOwnerAt(next.grid, cell.x, cell.y)).toBe(0);
    expect(next.turn).toBe(1);
    expect(JSON.stringify({ ...state, grid: [...state.grid.cells] })).toBe(before);
  });

  it('swaps the held piece with the front piece', () => {
    const state = createTacticsState(CONFIG);
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: true, path: [] });
    expect(outcome.piece).toBe(state.holds[0]);
    expect(next.holds).toEqual([state.market[0], state.holds[1]]);
  });

  it('lets a player take either of the first two market pieces, but not the preview behind them', () => {
    const state = createTacticsState(CONFIG);
    const upcoming = state.bag.queue[0];
    const { state: next, outcome } = applied(state, { pick: 1, fromHold: false, path: [] });
    expect(outcome.piece).toBe(state.market[1]);
    expect(next.market).toEqual([state.market[0], state.market[2], upcoming]);
    const swapped = applied(state, { pick: 1, fromHold: true, path: [] });
    expect(swapped.outcome.piece).toBe(state.holds[0]);
    expect(swapped.state.holds[0]).toBe(state.market[1]);
    expect(tacticsPieceFor(state, 2, false)).toBeNull();
    expect(apply(state, { pick: 2, fromHold: false, path: [] })).toEqual({ ok: false, reason: 'badPick' });
    expect(apply(state, { pick: 2, fromHold: true, path: [] })).toEqual({ ok: false, reason: 'badPick' });
    expect(apply(state, { pick: -1, fromHold: false, path: [] })).toEqual({ ok: false, reason: 'badPick' });
  });

  it('rejects stale, malformed and finished turns', () => {
    const state = createTacticsState(CONFIG);
    expect(applyTacticsTurn(state, { turn: 1, pick: 0, fromHold: false, path: [] })).toEqual({ ok: false, reason: 'staleTurn' });
    expect(apply(state, { pick: 3, fromHold: false, path: [] })).toEqual({ ok: false, reason: 'badPick' });
    expect(apply(state, { pick: 0.5, fromHold: false, path: [] })).toEqual({ ok: false, reason: 'badPick' });
    expect(apply(state, { pick: 0, fromHold: false, path: new Array(20).fill('left') }))
      .toEqual({ ok: false, reason: 'illegalStep' });
    expect(apply(state, { pick: 0, fromHold: false, path: ['up' as never] })).toEqual({ ok: false, reason: 'illegalStep' });
    expect(apply(state, { pick: 0, fromHold: false, path: new Array(TACTICS_MAX_PATH + 1).fill('cw') }))
      .toEqual({ ok: false, reason: 'pathTooLong' });

    const done = replayTactics({ ...CONFIG, piecesPerPlayer: 1 }, [
      { turn: 0, pick: 0, fromHold: false, path: [] },
      { turn: 1, pick: 0, fromHold: false, path: ['left', 'left', 'left'] },
    ]);
    expect(isTacticsFinished(done)).toBe(true);
    expect(apply(done, { pick: 0, fromHold: false, path: [] })).toEqual({ ok: false, reason: 'finished' });
  });

  it('pays owned cells, the finisher bonus and a perfect clear for emptying the well', () => {
    const state = withBoard(createTacticsState(CONFIG), ['I', 'O', 'T'], (grid) => fill(grid, 29, range(0, 5), 1));
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: ['right', 'right', 'right'] });

    expect(outcome.clearedRows).toEqual([29]);
    expect(outcome.perfectClear).toBe(true);
    expect(outcome.bonus).toBe(2 + TACTICS_PERFECT_CLEAR_BONUS);
    expect(outcome.awards).toEqual([4 + 2 + TACTICS_PERFECT_CLEAR_BONUS, 6]);
    expect(next.scores).toEqual([26, 6]);
    expect(next.lines).toEqual([1, 0]);
    expect(next.grid.cells.every((cell) => cell === 0)).toBe(true);
  });

  it('doubles the finisher bonus for a full T-spin double', () => {
    const state = withBoard(createTacticsState(CONFIG), ['T', 'O', 'I'], (grid) => {
      fill(grid, 29, [0, ...range(2, 9)], 1);
      fill(grid, 28, range(3, 9), 1);
      fill(grid, 27, [0, 3], 1);
    });
    const spin = tacticsPlacements(state.grid, 'T').find((placement) =>
      placement.tSpin === 'full' && placement.piece.rotation === 2 && placement.piece.x === 0 && placement.piece.y === 27);
    expect(spin).toBeDefined();

    const { outcome } = applied(state, { pick: 0, fromHold: false, path: spin!.path });
    expect(outcome.tSpin).toBe('full');
    expect(outcome.clearedRows).toEqual([28, 29]);
    expect(outcome.bonus).toBe(10);
    expect(outcome.awards).toEqual([4 + 10, 9 + 7]);
  });

  it('charges the placer and wipes the danger rows when the stack crosses the line', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => {
      for (let y = 24; y < 30; y++) fill(grid, y, range(0, 8), 1);
    });
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: [] });
    const { visibleTop, width } = next.grid.dimensions;

    expect(visibleTop + TACTICS_DANGER_ROWS).toBe(24);
    expect(outcome.overflow).toBe(true);
    expect(outcome.awards).toEqual([-TACTICS_OVERFLOW_PENALTY, 0]);
    expect(next.grid.cells.subarray(0, 24 * width).every((cell) => cell === 0)).toBe(true);
    expect(tacticsOwnerAt(next.grid, 0, 24)).toBe(1);
  });
});

describe('burning', () => {
  it('targets only blocks sharing a side with the landed piece', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => {
      fill(grid, 29, [4], 1);
      fill(grid, 28, [3], 1);
      fill(grid, 27, [6], 1);
      fill(grid, 26, [6], 1);
      fill(grid, 29, [3], 1);
    });
    const landed = landingAt(state, 'O', ['4,27', '5,27', '4,28', '5,28']);
    // Below, left and right count; corners, walls and the floor do not.
    expect(tacticsBurnTargets(state.grid, landed.piece)).toEqual([{ x: 6, y: 27 }, { x: 3, y: 28 }, { x: 4, y: 29 }]);
  });

  it('drops what sat above a burned block as far as it can fall, keeping ownership', () => {
    const grid = withBoard(createTacticsState(CONFIG), [], (board) => {
      fill(board, 25, [0], 0);
      fill(board, 26, [0], 1);
      fill(board, 27, [0], 1);
      fill(board, 29, [0], 1);
    }).grid;
    const settled = settleBurn(grid, [{ x: 0, y: 27 }]);
    expect([25, 26, 27, 28, 29].map((y) => tacticsOwnerAt(settled, 0, y))).toEqual([-1, -1, 0, 1, 1]);
    expect([...grid.cells].filter(Boolean)).toHaveLength(4);
  });

  it('drops what a burn leaves over empty space, keeping overhangs that rest on something', () => {
    const grid = withBoard(createTacticsState(CONFIG), [], (board) => {
      fill(board, 29, range(0, 3), 0);
      // A T on its stem with its nub out to the left, over an empty cell.
      fill(board, 28, [2], 1);
      fill(board, 27, [1, 2], 1);
      fill(board, 26, [2], 1);
      // An overhang still joined to the floor stays put.
      fill(board, 29, [6], 0);
      fill(board, 28, [6, 7], 0);
      fill(board, 25, [7, 8, 9], 0);
    }).grid;
    const settled = settleBurn(grid, [{ x: 2, y: 26 }, { x: 2, y: 27 }, { x: 7, y: 25 }]);
    const owner = (x: number, y: number) => tacticsOwnerAt(settled, x, y);
    expect([owner(1, 27), owner(1, 28), owner(2, 28)]).toEqual([-1, 1, 1]);
    expect([owner(7, 28), owner(7, 29)]).toEqual([0, -1]);
    expect([owner(8, 25), owner(9, 25), owner(8, 29), owner(9, 29)]).toEqual([-1, -1, 0, 0]);
    expect([...settled.cells].filter(Boolean)).toHaveLength([...grid.cells].filter(Boolean).length - 3);
  });

  it('drops each cell of a piece over the gap and keeps the one still resting on a block', () => {
    const grid = withBoard(createTacticsState(CONFIG), [], (board) => {
      fill(board, 29, range(1, 9), 1);
      fill(board, 28, [4, 6], 1);
      fill(board, 28, [7], 0);
      fill(board, 27, [4, 5, 6], 0);
    }).grid;
    expect(burnFalls(grid, [{ x: 4, y: 28 }])).toEqual([{ x: 4, from: 27, to: 28 }, { x: 5, from: 27, to: 28 }]);
    const settled = settleBurn(grid, [{ x: 4, y: 28 }]);
    const owner = (x: number, y: number) => tacticsOwnerAt(settled, x, y);
    expect([owner(4, 27), owner(5, 27), owner(6, 27)]).toEqual([-1, -1, 0]);
    expect([owner(4, 28), owner(5, 28)]).toEqual([0, 0]);
  });

  it('crumbles a hanging piece so each cell lands on its own, and leaves blocks no gap touches', () => {
    const grid = withBoard(createTacticsState(CONFIG), [], (board) => {
      fill(board, 29, [3, 4], 1);
      fill(board, 28, [3], 1);
      fill(board, 24, [1, 2, 3, 4], 0);
      // Floating above an empty cell, but nothing it touches burns or moves.
      fill(board, 24, [7], 0);
      fill(board, 26, [7], 1);
    }).grid;
    const settled = settleBurn(grid, [{ x: 1, y: 24 }, { x: 7, y: 26 }]);
    const owner = (x: number, y: number) => tacticsOwnerAt(settled, x, y);
    expect([owner(2, 29), owner(3, 27), owner(4, 28)]).toEqual([0, 0, 0]);
    expect([2, 3, 4].map((x) => owner(x, 24))).toEqual([-1, -1, -1]);
    expect(owner(7, 24)).toBe(0);
  });

  it('makes the piece vanish with its neighbours and scores rows the fall completes', () => {
    const state = {
      ...withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => {
        fill(grid, 29, range(1, 9), 1);
        fill(grid, 28, [1], 1);
        fill(grid, 27, [0], 1);
        fill(grid, 26, [0], 1);
        fill(grid, 25, [0], 0);
      }),
      heat: 2,
    };
    const landed = landingAt(state, 'O', ['1,26', '2,26', '1,27', '2,27']);
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: landed.path, burn: true });

    expect(outcome).toMatchObject({
      burn: true, burned: [{ x: 0, y: 26 }, { x: 0, y: 27 }, { x: 1, y: 28 }], tSpin: 'none', clearedRows: [29],
    });
    // P1's block from row 25 lost what held it, fell into the gap and finished the row, emptying the well: its cell plus a
    // single and a perfect clear, both at heat x2, and the opening bonus for column 0's holes. P2 keeps its
    // nine cleared cells and loses nothing for its three burned blocks.
    expect(outcome.opened).toBe(1);
    expect(outcome.awards).toEqual([1 + (2 + TACTICS_PERFECT_CLEAR_BONUS) * 2 + TACTICS_OPEN_BONUS, 9]);
    expect(next.lines).toEqual([1, 0]);
    expect(next.heat).toBe(3);
    expect(next.grid.cells.every((cell) => cell === 0)).toBe(true);
    expect(outcome.perfectClear).toBe(true);
  });

  it('allows a burn that touches nothing, which only removes the piece and costs the burner', () => {
    const state = createTacticsState(CONFIG);
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: [], burn: true });
    expect(outcome).toMatchObject({ burn: true, burned: [], clearedRows: [], opened: 0, awards: [-TACTICS_BURN_COST, 0] });
    expect(next.grid.cells.every((cell) => cell === 0)).toBe(true);
    expect(next.heat).toBe(0);
  });

  it('charges only the burner when the burn opens no column, whoever placed the burned blocks', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => fill(grid, 29, range(0, 5), 1));
    const landed = landingAt(state, 'O', ['0,27', '1,27', '0,28', '1,28']);
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: landed.path, burn: true });
    expect(outcome).toMatchObject({ burned: [{ x: 0, y: 29 }, { x: 1, y: 29 }], opened: 0 });
    expect(outcome.awards).toEqual([-TACTICS_BURN_COST, 0]);
    expect(next.scores).toEqual([-TACTICS_BURN_COST, 0]);
  });

  it('pays the opening bonus instead of the cost when a burn uncovers a hole', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => fill(grid, 28, [0], 1));
    expect(tacticsColumnHoles(state.grid)[0]).toBe(1);
    const landed = landingAt(state, 'O', ['0,26', '1,26', '0,27', '1,27']);
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: landed.path, burn: true });
    expect(outcome).toMatchObject({ burned: [{ x: 0, y: 28 }], opened: 1 });
    expect(outcome.awards).toEqual([TACTICS_OPEN_BONUS, 0]);
    expect(tacticsCoveredHoles(next.grid)).toBe(0);
    expect(scoreTacticsPlacement(tacticsPublicView(state), landed.piece, 'burn').awards).toEqual(outcome.awards);
  });

  it('counts blocks falling into a hole as opening its column', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => {
      fill(grid, 25, [0], 0);
      fill(grid, 26, [0], 1);
      fill(grid, 28, range(1, 5), 1);
      fill(grid, 29, range(1, 5), 1);
    });
    expect(tacticsColumnHoles(state.grid)[0]).toBe(3);
    const landed = landingAt(state, 'O', ['1,26', '2,26', '1,27', '2,27']);
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: landed.path, burn: true });
    expect(outcome.burned).toContainEqual({ x: 0, y: 26 });
    expect(tacticsOwnerAt(next.grid, 0, 29)).toBe(0);
    expect(outcome).toMatchObject({ clearedRows: [], opened: 1, awards: [TACTICS_OPEN_BONUS, 0] });
  });

  it('pays the opening bonus once however many columns open', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => fill(grid, 28, [0, 1], 1));
    const landed = landingAt(state, 'O', ['0,26', '1,26', '0,27', '1,27']);
    const { outcome } = applied(state, { pick: 0, fromHold: false, path: landed.path, burn: true });
    expect(outcome).toMatchObject({ opened: 2, awards: [TACTICS_OPEN_BONUS, 0] });
  });

  it('rejects a malformed burn flag and counts burns in the statistics', () => {
    const state = createTacticsState(CONFIG);
    expect(apply(state, { pick: 0, fromHold: false, path: [], burn: 'yes' as never })).toEqual({ ok: false, reason: 'badBurn' });
    const turns: TacticsTurn[] = [
      { turn: 0, pick: 0, fromHold: false, path: [] },
      { turn: 1, pick: 0, fromHold: false, path: [], burn: true },
    ];
    const stats = tacticsGameStats(CONFIG, turns);
    expect(stats.players[1]).toMatchObject({ burns: 1 });
    expect(stats.players[1]!.blocksBurned).toBeGreaterThan(0);
    expect(stats.players[0]).toMatchObject({ burns: 0, blocksBurned: 0, burnLoss: 0, columnsOpened: 0 });
    const burned = tacticsHistory(CONFIG, turns)!.outcomes[1]!;
    expect(stats.players[1]).toMatchObject({
      burnLoss: burned.opened > 0 ? 0 : TACTICS_BURN_COST, columnsOpened: burned.opened,
    });
    expect(replayTactics(CONFIG, turns)).toEqual(tacticsHistory(CONFIG, turns)!.states[2]);
  });

  it('previews a burn exactly as the rules score it', () => {
    let state = createTacticsState(CONFIG);
    for (let turn = 0; turn < 8; turn++) {
      const piece = landTacticsPiece(state.grid, spawnTacticsPiece(state.grid, state.market[0]!)!);
      const burn = turn % 2 === 1;
      const preview = scoreTacticsPlacement(tacticsPublicView(state), piece, burn ? 'burn' : 'build');
      const result = applied(state, { pick: 0, fromHold: false, path: [], burn });
      expect(preview.awards).toEqual(result.outcome.awards);
      expect(preview.burned).toEqual(result.outcome.burned);
      expect([...preview.grid.cells]).toEqual([...result.state.grid.cells]);
      state = result.state;
    }
  });
});

describe('blowing', () => {
  const P2 = 1;

  it('shoves each touching side of a row outward, knocking out the wall block, and leaves an empty side alone', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => {
      fill(grid, 28, [0, 1], P2);
      fill(grid, 29, [0, 1, 2, 7], P2);
    });
    const landed = landingAt(state, 'O', ['3,28', '4,28', '3,29', '4,29']);
    const blow = tacticsBlow(state.grid, { piece: 'O', cells: absoluteCells('O', 0, landed.piece.x, landed.piece.y), player: 0 });
    expect(blow.shifts).toEqual([{ y: 29, from: 1, to: 0 }, { y: 29, from: 2, to: 1 }]);
    expect(blow.knocked).toEqual([{ x: 0, y: 29 }]);
    expect(blow.falls).toEqual([]);

    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: landed.path, blow: true });
    expect(outcome).toMatchObject({
      blow: true, burn: false, pushed: 3, knocked: [{ x: 0, y: 29 }], blowBonus: 0, tSpin: 'none', clearedRows: [], awards: [0, 0],
    });
    const owner = (x: number, y: number) => tacticsOwnerAt(next.grid, x, y);
    expect(range(0, 9).map((x) => owner(x, 29))).toEqual([P2, P2, -1, 0, 0, -1, -1, P2, -1, -1]);
    expect(range(0, 9).map((x) => owner(x, 28))).toEqual([P2, P2, -1, 0, 0, -1, -1, -1, -1, -1]);
  });

  it('moves only the unbroken line touching the piece, into the gap that ends it', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => {
      fill(grid, 29, [0, 2, 5, 6, 8, 9], P2);
    });
    const landed = landingAt(state, 'O', ['3,28', '4,28', '3,29', '4,29']);
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: landed.path, blow: true });
    expect(outcome).toMatchObject({ pushed: 3, knocked: [] });
    const owner = (x: number, y: number) => tacticsOwnerAt(next.grid, x, y);
    expect(range(0, 9).map((x) => owner(x, 29))).toEqual([P2, P2, -1, 0, 0, -1, P2, P2, P2, P2]);
  });

  it('knocks the right wall block out when the touching line reaches it', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => fill(grid, 29, range(5, 9), P2));
    const landed = landingAt(state, 'O', ['3,28', '4,28', '3,29', '4,29']);
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: landed.path, blow: true });
    expect(outcome).toMatchObject({ pushed: 5, knocked: [{ x: 9, y: 29 }] });
    expect(range(0, 9).map((x) => tacticsOwnerAt(next.grid, x, 29))).toEqual([-1, -1, -1, 0, 0, -1, P2, P2, P2, P2]);
  });

  it('previews every moving block where it stands before the blow', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => {
      fill(grid, 27, [5], P2);
      fill(grid, 28, [0, 1, 2, 5, 6], P2);
      fill(grid, 29, [0, 1, 2, 6], P2);
    });
    const cells = ['3,28', '4,28', '3,29', '4,29'].map((key) => ({ x: Number(key.split(',')[0]), y: Number(key.split(',')[1]) }));
    const preview = tacticsBlowPreview(state.grid, { piece: 'O', cells, player: 0 });
    const keys = (list: readonly { x: number; y: number }[]) => list.map(({ x, y }) => `${x},${y}`).sort();
    expect(keys(preview.left)).toEqual(['1,28', '1,29', '2,28', '2,29']);
    expect(keys(preview.right)).toEqual(['5,28', '6,28']);
    expect(keys(preview.knocked)).toEqual(['0,28', '0,29']);
    // The block shoved off the ledge at (6,28) is marked where it stands now, as is the one above the emptied cell.
    expect(keys(preview.falling)).toEqual(['5,27', '6,28']);
  });

  it('drops what the push left unsupported and pays the bonus when fewer holes are covered', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => {
      fill(grid, 27, [5], P2);
      fill(grid, 28, [0, 1, 2, 5, 6], P2);
      fill(grid, 29, [0, 1, 2, 6], P2);
    });
    expect(tacticsCoveredHoles(state.grid)).toBe(1);
    const landed = landingAt(state, 'O', ['3,28', '4,28', '3,29', '4,29']);
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: landed.path, blow: true });
    expect(outcome).toMatchObject({
      pushed: 8, knocked: [{ x: 0, y: 28 }, { x: 0, y: 29 }], blowBonus: TACTICS_BLOW_BONUS, newHoles: 0, awards: [TACTICS_BLOW_BONUS, 0],
    });
    const owner = (x: number, y: number) => tacticsOwnerAt(next.grid, x, y);
    expect(range(0, 9).map((x) => owner(x, 28))).toEqual([P2, P2, -1, 0, 0, -1, P2, -1, -1, -1]);
    expect(range(0, 9).map((x) => owner(x, 29))).toEqual([P2, P2, -1, 0, 0, P2, P2, P2, -1, -1]);
    expect(tacticsCoveredHoles(next.grid)).toBe(0);

    const preview = scoreTacticsPlacement(tacticsPublicView(state), landed.piece, 'blow');
    expect(preview.awards).toEqual(outcome.awards);
    expect([...preview.grid.cells]).toEqual([...next.grid.cells]);
    expect(settleBlow(state.grid, outcome).cells).toEqual(next.grid.cells);

    const timeline = tacticsAnimationTimeline(state.grid, outcome)!;
    expect(timeline).toMatchObject({ flame: null, flash: null, push: { start: 0 }, fall: { end: TACTICS_ANIMATION_MS } });
    expect(timeline.push!.end).toBe(timeline.fall!.start);
  });

  it('clears rows the fall completes with the blower as finisher', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => {
      fill(grid, 27, [5], P2);
      fill(grid, 28, [3, 4], P2);
      fill(grid, 29, [0, 1, 2, 3, 4, 5, 7, 8, 9], P2);
    });
    const landed = landingAt(state, 'O', ['3,26', '4,26', '3,27', '4,27']);
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: landed.path, blow: true });
    expect(outcome).toMatchObject({
      clearedRows: [29], pushed: 1, knocked: [], blowBonus: TACTICS_BLOW_BONUS,
      awards: [TACTICS_FINISHER_BONUS[1]! + TACTICS_BLOW_BONUS, 10],
    });
    expect(next.lines).toEqual([1, 0]);
    expect(next.heat).toBe(1);
    const timeline = tacticsAnimationTimeline(state.grid, outcome)!;
    expect(timeline).toMatchObject({ flame: null, push: { start: 0 }, collapse: { end: TACTICS_ANIMATION_MS } });
    expect([timeline.fall, timeline.flash, timeline.dissolve].every(Boolean)).toBe(true);
  });

  it('pays the hole tax like a build when a blow covers new holes', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => fill(grid, 29, [3], P2));
    const landed = landingAt(state, 'O', ['3,27', '4,27', '3,28', '4,28']);
    const { outcome } = applied(state, { pick: 0, fromHold: false, path: landed.path, blow: true });
    const built = applied(state, { pick: 0, fromHold: false, path: landed.path }).outcome;
    expect(outcome).toMatchObject({ pushed: 0, newHoles: 1, holeTax: TACTICS_HOLE_TAX, blowBonus: 0, awards: [-TACTICS_HOLE_TAX, 0] });
    expect(outcome.awards).toEqual(built.awards);
  });

  it('rejects malformed or doubled blows and counts blows in the statistics', () => {
    const state = createTacticsState(CONFIG);
    expect(apply(state, { pick: 0, fromHold: false, path: [], blow: 'yes' as never })).toEqual({ ok: false, reason: 'badBlow' });
    expect(apply(state, { pick: 0, fromHold: false, path: [], burn: true, blow: true })).toEqual({ ok: false, reason: 'badBlow' });
    expect(apply(state, { pick: 0, fromHold: false, path: [], blow: false }).ok).toBe(true);

    const empty = applied(state, { pick: 0, fromHold: false, path: [], blow: true });
    expect(empty.outcome).toMatchObject({ blow: true, pushed: 0, knocked: [], blowBonus: 0 });
    expect(tacticsAnimationTimeline(state.grid, empty.outcome)).toBeNull();

    const turns: TacticsTurn[] = [
      { turn: 0, pick: 0, fromHold: false, path: ['left', 'left'] },
      { turn: 1, pick: 0, fromHold: false, path: [], blow: true },
    ];
    const history = tacticsHistory(CONFIG, turns)!;
    const blown = history.outcomes[1]!;
    const stats = tacticsGameStats(CONFIG, turns);
    expect(stats.players[1]).toMatchObject({
      blows: 1, blocksPushed: blown.pushed, blocksKnocked: blown.knocked.length, blowBonus: blown.blowBonus,
    });
    expect(stats.players[0]).toMatchObject({ blows: 0, blocksPushed: 0, blocksKnocked: 0, blowBonus: 0 });
    expect(replayTactics(CONFIG, turns)).toEqual(history.states[2]);
  });

  it('never modifies the supplied state', () => {
    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => fill(grid, 29, [0, 1, 2], P2));
    const cells = Uint8Array.from(state.grid.cells);
    const landed = landingAt(state, 'O', ['3,28', '4,28', '3,29', '4,29']);
    applied(state, { pick: 0, fromHold: false, path: landed.path, blow: true });
    expect(state.grid.cells).toEqual(cells);
  });
});

describe('anti-stalling scores', () => {
  it('grows the shared pot on every turn that clears nothing, burns and overflows included, up to its cap', () => {
    let state = createTacticsState(CONFIG);
    state = applied(state, { pick: 0, fromHold: false, path: [] }).state;
    expect(state.pot).toBe(TACTICS_POT_PER_TURN);
    state = applied(state, { pick: 0, fromHold: false, path: [], burn: true }).state;
    expect(state.pot).toBe(2 * TACTICS_POT_PER_TURN);
    expect(tacticsPublicView(state).pot).toBe(state.pot);

    const nearCap = { ...state, pot: TACTICS_POT_MAX - 1 };
    expect(applied(nearCap, { pick: 0, fromHold: false, path: [] }).state.pot).toBe(TACTICS_POT_MAX);

    const overflowing = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => {
      for (let y = 24; y < 30; y++) fill(grid, y, range(0, 8), 1);
    });
    const { state: next, outcome } = applied(overflowing, { pick: 0, fromHold: false, path: [] });
    expect(outcome).toMatchObject({ overflow: true, potWon: 0 });
    expect(next.pot).toBe(TACTICS_POT_PER_TURN);
  });

  it('pays the whole pot to the next clear\'s finisher and empties it', () => {
    const state = {
      ...withBoard(createTacticsState(CONFIG), ['I', 'O', 'T'], (grid) => fill(grid, 29, range(0, 5), 1)),
      pot: 12,
    };
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: ['right', 'right', 'right'] });
    expect(outcome.potWon).toBe(12);
    expect(outcome.awards).toEqual([4 + 2 + TACTICS_PERFECT_CLEAR_BONUS + 12, 6]);
    expect(next.pot).toBe(0);
  });

  it('taxes the builder for each empty cell a piece newly covers, but never a burn', () => {
    const state = withBoard(createTacticsState(CONFIG), ['I', 'O', 'T'], (grid) => fill(grid, 29, [0, 2], 1));
    expect(tacticsCoveredHoles(state.grid)).toBe(0);
    const covering = landingAt(state, 'I', ['0,28', '1,28', '2,28', '3,28']);
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: covering.path });
    expect(outcome).toMatchObject({ newHoles: 2, holeTax: 2 * TACTICS_HOLE_TAX });
    expect(outcome.awards).toEqual([-2 * TACTICS_HOLE_TAX, 0]);
    expect(tacticsCoveredHoles(next.grid)).toBe(2);

    const burning = applied(state, { pick: 0, fromHold: false, path: covering.path, burn: true }).outcome;
    expect(burning).toMatchObject({ newHoles: 0, holeTax: 0 });

    const flat = landingAt(state, 'I', ['4,29', '5,29', '6,29', '7,29']);
    expect(applied(state, { pick: 0, fromHold: false, path: flat.path }).outcome).toMatchObject({ newHoles: 0, holeTax: 0 });
  });

  it('charges nothing when the turn\'s clear uncovers an older hole', () => {
    const state = withBoard(createTacticsState(CONFIG), ['I', 'O', 'T'], (grid) => {
      fill(grid, 29, range(1, 9), 1);
      fill(grid, 28, range(0, 5), 1);
    });
    expect(tacticsCoveredHoles(state.grid)).toBe(1);
    const finishing = landingAt(state, 'I', ['6,28', '7,28', '8,28', '9,28']);
    const { state: next, outcome } = applied(state, { pick: 0, fromHold: false, path: finishing.path });
    expect(outcome).toMatchObject({ clearedRows: [28], newHoles: 0, holeTax: 0 });
    expect(outcome.awards).toEqual([4 + 2, 6]);
    expect(tacticsCoveredHoles(next.grid)).toBe(0);
  });

  it('reports pot, hole tax and burn losses in the statistics', () => {
    const state = createTacticsState(CONFIG);
    const turns: TacticsTurn[] = [];
    let current = state;
    for (let turn = 0; turn < 6; turn++) {
      const next = { turn, pick: 0, fromHold: false, path: [] as TacticsTurn['path'], ...(turn === 3 ? { burn: true } : {}) };
      turns.push(next);
      current = applied(current, next).state;
    }
    const stats = tacticsGameStats(CONFIG, turns);
    const history = tacticsHistory(CONFIG, turns)!;
    const sum = (seat: number, pick: (outcome: (typeof history.outcomes)[number]) => number) =>
      history.outcomes.filter((outcome) => outcome.player === seat).reduce((total, outcome) => total + pick(outcome), 0);
    for (const seat of [0, 1]) {
      expect(stats.players[seat]!.holeTax).toBe(sum(seat, (outcome) => outcome.holeTax));
      expect(stats.players[seat]!.potWon).toBe(sum(seat, (outcome) => outcome.potWon));
    }
    const burn = history.outcomes[3]!;
    expect(stats.players[burn.player]!.burnLoss).toBe(burn.opened > 0 ? 0 : TACTICS_BURN_COST);
    expect(stats.players[burn.player]!.columnsOpened).toBe(burn.opened);
    expect(stats.players[1 - burn.player]).toMatchObject({ burnLoss: 0, columnsOpened: 0 });
    expect(current.scores).toEqual(history.states[6]!.scores);
  });
});

describe('tacticsAnimationTimeline', () => {
  it('shares the same length among only the stages that have something moving', () => {
    const empty = createTacticsState(CONFIG);
    expect(tacticsAnimationTimeline(empty.grid, applied(empty, { pick: 0, fromHold: false, path: [] }).outcome)).toBeNull();
    // A burn that touches nothing has nothing to fall, so only the flame plays.
    const flame = tacticsAnimationTimeline(empty.grid, applied(empty, { pick: 0, fromHold: false, path: [], burn: true }).outcome)!;
    expect(flame).toMatchObject({ fall: null, flash: null, dissolve: null, collapse: null });
    expect(flame.flame).toEqual({ start: 0, end: TACTICS_ANIMATION_MS });
    expect(flame.duration).toBe(TACTICS_ANIMATION_MS);

    const state = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => {
      fill(grid, 29, range(1, 9), 1);
      fill(grid, 28, [1], 1);
      fill(grid, 27, [0], 1);
      fill(grid, 26, [0], 1);
      fill(grid, 25, [0], 0);
      fill(grid, 24, [9], 1);
    });
    const landed = tacticsPlacements(state.grid, 'O').find(({ piece }) =>
      absoluteCells(piece.type, piece.rotation, piece.x, piece.y).map(({ x, y }) => `${x},${y}`).sort().join(' ')
        === '1,26 1,27 2,26 2,27')!;
    const full = tacticsAnimationTimeline(state.grid, applied(state, { pick: 0, fromHold: false, path: landed.path, burn: true }).outcome)!;
    const stages = [full.flame, full.fall, full.flash, full.dissolve, full.collapse];
    expect(stages.every(Boolean)).toBe(true);
    stages.slice(1).forEach((stage, index) => expect(stage!.start).toBe(stages[index]!.end));
    expect(full.collapse!.end).toBe(TACTICS_ANIMATION_MS);
    expect(full.duration).toBe(TACTICS_ANIMATION_MS);
  });
});

describe('tacticsPlacements', () => {
  it('returns legal shortest paths that land where they claim', () => {
    const state = withBoard(createTacticsState(CONFIG), ['T', 'O', 'I'], (grid) => {
      fill(grid, 29, [0, 1, 2, 5, 6, 7, 8, 9], 1);
      fill(grid, 28, [0, 1, 7, 8, 9], 1);
      fill(grid, 27, [1, 8], 1);
    });
    for (const type of PIECE_TYPES) {
      const placements = tacticsPlacements(state.grid, type);
      expect(placements.length).toBeGreaterThan(0);
      for (const placement of placements) {
        let piece = spawnTacticsPiece(state.grid, type)!;
        for (const step of placement.path) piece = stepTacticsPiece(state.grid, piece, step)!;
        expect(landTacticsPiece(state.grid, piece)).toEqual(placement.piece);
      }
    }
  });
});

describe('tactics helpers', () => {
  it('reports the unordered remainder of the current bag', () => {
    const state = createTacticsState(CONFIG);
    const remaining = tacticsBagRemaining(state);
    expect(remaining).toHaveLength(2);
    expect(new Set([...remaining, ...state.holds, ...state.market])).toEqual(new Set(PIECE_TYPES));

    const after = replayTactics(CONFIG, [
      { turn: 0, pick: 0, fromHold: false, path: [] },
      { turn: 1, pick: 0, fromHold: false, path: ['left', 'left', 'left'] },
    ]);
    expect(tacticsBagRemaining(after)).toEqual([...PIECE_TYPES]);
  });

  it('ranks by score, then finisher lines, sharing tied ranks', () => {
    const base = createTacticsState({ ...CONFIG, players: 3 });
    expect(tacticsStandings({ ...base, scores: [5, 7, 5], lines: [1, 0, 1] }).map((row) => [row.player, row.rank]))
      .toEqual([[1, 1], [0, 2], [2, 2]]);
    expect(tacticsStandings({ ...base, scores: [5, 5, 3], lines: [1, 2, 0] }).map((row) => [row.player, row.rank]))
      .toEqual([[1, 1], [0, 2], [2, 3]]);
  });

  it('replays a whole game identically from its config and turn log', () => {
    const turns: TacticsTurn[] = [];
    let state = createTacticsState(CONFIG);
    while (!isTacticsFinished(state)) {
      const pick = 0;
      const fromHold = state.turn % 4 === 1;
      const type = fromHold ? state.holds[tacticsCurrentPlayer(state)]! : state.market[pick]!;
      const options = tacticsPlacements(state.grid, type);
      const turn = { turn: state.turn, pick, fromHold, path: options[(state.turn * 7) % options.length]!.path };
      turns.push(turn);
      state = applied(state, turn).state;
    }

    const replayed = replayTactics(CONFIG, turns);
    expect([...replayed.grid.cells]).toEqual([...state.grid.cells]);
    expect(replayed.scores).toEqual(state.scores);
    expect(replayed.market).toEqual(state.market);
    expect(createTacticsState({ ...CONFIG, seed: 99 }).market).not.toEqual(createTacticsState(CONFIG).market);
  });
});

function playedGame(config: typeof CONFIG): TacticsTurn[] {
  const turns: TacticsTurn[] = [];
  let state = createTacticsState(config);
  while (!isTacticsFinished(state)) {
    const pick = 0;
    const fromHold = state.turn % 5 === 2;
    const type = fromHold ? state.holds[tacticsCurrentPlayer(state)]! : state.market[pick]!;
    const options = tacticsPlacements(state.grid, type);
    // The deepest landing fills rows from the floor, so the game clears lines along the way.
    const depth = (option: (typeof options)[number]) =>
      absoluteCells(option.piece.type, option.piece.rotation, option.piece.x, option.piece.y).reduce((sum, cell) => sum + cell.y, 0);
    const deepest = options.reduce((best, option) => (depth(option) > depth(best) ? option : best));
    const turn = { turn: state.turn, pick, fromHold, path: deepest.path, seconds: (state.turn * 13) % 61 };
    turns.push(turn);
    state = applied(state, turn).state;
  }
  return turns;
}

describe('scoreTacticsPlacement', () => {
  it('matches every applied turn once the clock terms are added', () => {
    const turns = playedGame(CONFIG);
    let state = createTacticsState(CONFIG);
    let clears = 0;
    for (const turn of turns) {
      const type = tacticsPieceFor(state, turn.pick, turn.fromHold)!;
      let piece = spawnTacticsPiece(state.grid, type)!;
      for (const step of turn.path) piece = stepTacticsPiece(state.grid, piece, step)!;
      const before = [...state.grid.cells];
      const score = scoreTacticsPlacement(tacticsPublicView(state), landTacticsPiece(state.grid, piece));
      expect([...state.grid.cells]).toEqual(before);
      const { outcome, state: next } = applied(state, turn);
      const expected = [...score.awards];
      expected[score.player] = expected[score.player]! - outcome.timePenalty + outcome.speedBonus;
      expect(expected).toEqual(outcome.awards);
      expect([...score.grid.cells]).toEqual([...next.grid.cells]);
      expect(score).toMatchObject({ bonus: outcome.bonus, heat: outcome.heat, clearedRows: outcome.clearedRows,
        tSpin: outcome.tSpin, perfectClear: outcome.perfectClear, overflow: outcome.overflow, potWon: outcome.potWon,
        newHoles: outcome.newHoles, holeTax: outcome.holeTax });
      if (outcome.clearedRows.length > 0) clears++;
      state = next;
    }
    expect(clears).toBeGreaterThan(0);
  });

  it('prices a clear for every owner and the danger line for the placer', () => {
    const state = withBoard(createTacticsState(CONFIG), ['I', 'O', 'T'], (grid) => {
      fill(grid, 29, range(0, 5), 0);
      fill(grid, 29, [6, 7, 8], 1);
    });
    let piece = spawnTacticsPiece(state.grid, 'I')!;
    piece = stepTacticsPiece(state.grid, piece, 'cw')!;
    while (true) {
      const next = stepTacticsPiece(state.grid, piece, 'right');
      if (!next) break;
      piece = next;
    }
    const score = scoreTacticsPlacement(state, landTacticsPiece(state.grid, piece));
    expect(score.clearedRows).toEqual([29]);
    // P1 owns six cells plus the placed one and earns the single-line finisher bonus; P2 owns three.
    expect(score.awards).toEqual([6 + 1 + 2, 3]);

    const high = withBoard(createTacticsState(CONFIG), ['O', 'I', 'T'], (grid) => {
      for (let y = grid.dimensions.visibleTop + TACTICS_DANGER_ROWS; y < 30; y++) fill(grid, y, [4, 5], 1);
    });
    const dropped = scoreTacticsPlacement(high, landTacticsPiece(high.grid, spawnTacticsPiece(high.grid, 'O')!));
    expect(dropped.overflow).toBe(true);
    expect(dropped.awards[0]).toBe(-TACTICS_OVERFLOW_PENALTY);
  });
});

describe('tacticsHistory', () => {
  it('records the state before every turn, ending on the replayed board', () => {
    const turns = playedGame(CONFIG);
    const history = tacticsHistory(CONFIG, turns)!;
    expect(history.states).toHaveLength(turns.length + 1);
    expect(history.outcomes).toHaveLength(turns.length);
    expect(history.states[0]).toEqual(createTacticsState(CONFIG));
    const final = replayTactics(CONFIG, turns);
    expect([...history.states[turns.length]!.grid.cells]).toEqual([...final.grid.cells]);
    expect(history.states[turns.length]!.scores).toEqual(final.scores);
    history.states.forEach((state, index) => expect(state.turn).toBe(index));
  });

  it('refuses a log the rules reject, or an invalid config', () => {
    const turns = playedGame(CONFIG);
    expect(tacticsHistory(CONFIG, [{ ...turns[0]!, turn: 1 }])).toBeNull();
    expect(tacticsHistory(CONFIG, [...turns, { ...turns[0]!, turn: turns.length }])).toBeNull();
    expect(tacticsHistory({ ...CONFIG, players: 9 }, [])).toBeNull();
  });
});
