import { describe, expect, it } from 'vitest';
import {
  cellValue as valueOf,
  chargeAt,
  chargesInRows,
  clearRows,
  createGrid,
  findFullRows,
  lockCells,
  packCell,
  rotateColumnsLeft,
  stripCharge,
} from './board';
import { STANDARD_BOARD } from './constants';
import { dropOnTop, GARBAGE_CELL, insertGarbage, shakeTopRows } from './garbage';
import { createGameMode } from './modes';
import { applyHaste, chargeOf, tickBoard } from './reducer';
import { createRng } from './rng';
import { toBoardSnapshot } from './snapshot';
import { createBoardState, type BoardState } from './state';
import {
  BLACKOUT_PLACEMENTS,
  CHARGE_PLACEMENTS,
  DRIFT_PLACEMENTS,
  HASTE_PLACEMENTS,
  QUAKE_ATTACK_LINES,
  QUAKE_PLACEMENTS,
  QUAKE_ROWS,
  REVERSE_PLACEMENTS,
  type PowerId,
} from './powers';
import type { Charge } from './types';

const MARATHON = createGameMode('marathon');
const { width, height } = STANDARD_BOARD;
const FLOOR = height - 1;

function board(seed = 4242): BoardState {
  return createBoardState({
    mode: MARATHON,
    seed,
    seats: [{ playerId: 'p1' }],
    powers: true,
    clearDelayTicks: 0,
  });
}

function charge(state: BoardState, slot: number, placementsLeft = CHARGE_PLACEMENTS): Charge {
  const entry: Charge = { slot, power: 'purge', placementsLeft, ownerId: 'p1' };
  state.charges.push(entry);
  return entry;
}

function fill(state: BoardState, y: number, skip: number[] = [], slot = 0): void {
  for (let x = 0; x < width; x++) {
    if (skip.includes(x)) continue;
    state.grid.cells[y * width + x] = packCell(1, slot);
  }
}

describe('clearing more rows than a piece can fill', () => {
  /*
   * Garbage landing on top can complete rows, and nothing checks for full rows until the
   * next piece locks. Five or more can therefore go at once, which is past the end of the
   * scoring and attack tables.
   */
  it('scores a finite amount when five rows go together', () => {
    let state = board();
    state.pilots[0]!.active = { type: 'O', rotation: 0, x: 0, y: FLOOR - 5 };

    // Four rows already complete, waiting for the lock that notices them.
    for (let y = FLOOR - 3; y <= FLOOR; y++) fill(state, y);
    fill(state, FLOOR - 4, [1, 2]);

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    expect(state.stats.lines).toBe(5);
    expect(Number.isFinite(state.stats.score)).toBe(true);
    expect(Number.isFinite(state.pilots[0]!.stats.score)).toBe(true);
    expect(Number.isFinite(state.outgoingAttack)).toBe(true);
  });
});

describe('a charge riding a cell', () => {
  it('keeps the piece value readable underneath it', () => {
    const packed = packCell(GARBAGE_CELL, 9);
    expect(valueOf(packed)).toBe(GARBAGE_CELL);
    expect(packed).not.toBe(GARBAGE_CELL);
  });

  it('travels with its row when the rows above collapse onto it', () => {
    let grid = createGrid(STANDARD_BOARD);
    grid.cells[FLOOR * width + 3] = packCell(5, 7);
    for (let x = 0; x < width; x++) grid.cells[(FLOOR - 1) * width + x] = 1;

    grid = clearRows(grid, [FLOOR - 1]);

    // The charged cell fell one row, and took its slot with it.
    expect(chargeAt(grid, 3, FLOOR)).toBe(7);
  });

  it('rides the stack upward when garbage pushes it', () => {
    let grid = createGrid(STANDARD_BOARD);
    grid.cells[FLOOR * width + 2] = packCell(5, 6);

    grid = insertGarbage(grid, 3, createRng(1));

    expect(chargeAt(grid, 2, FLOOR - 3)).toBe(6);
    expect(chargeAt(grid, 2, FLOOR)).toBe(0);
  });

  it('is stripped off without disturbing the block', () => {
    let grid = createGrid(STANDARD_BOARD);
    grid.cells[FLOOR * width + 4] = packCell(3, 2);

    grid = stripCharge(grid, 2);

    expect(chargeAt(grid, 4, FLOOR)).toBe(0);
    expect(valueOf(grid.cells[FLOOR * width + 4] as number)).toBe(3);
  });

  it('is found only in the rows it actually sits in', () => {
    const grid = createGrid(STANDARD_BOARD);
    grid.cells[FLOOR * width + 1] = packCell(1, 4);

    expect(chargesInRows(grid, [FLOOR])).toEqual([4]);
    expect(chargesInRows(grid, [FLOOR - 1])).toEqual([]);
  });

  it('is written by a locking piece that carries one', () => {
    // An O sits in the middle two columns of its box, so it lands on x+1 and x+2.
    const grid = lockCells(createGrid(STANDARD_BOARD), 'O', 0, 4, FLOOR - 1, 5);
    expect(chargeAt(grid, 5, FLOOR)).toBe(5);
  });
});

describe('how long a power lasts', () => {
  it('drains after four placements by other pieces', () => {
    let state = board();
    charge(state, 1);
    // A lone charged cell, so nothing clears and only the countdown is under test.
    state.grid.cells[FLOOR * width] = packCell(1, 1);

    for (let i = 0; i < CHARGE_PLACEMENTS - 1; i++) {
      state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
      expect(state.charges).toHaveLength(1);
    }

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
    expect(state.charges).toHaveLength(0);
  });

  it('takes its slot off the board when it drains', () => {
    let state = board();
    charge(state, 1, 1);
    state.grid.cells[FLOOR * width] = packCell(1, 1);

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    expect(chargeAt(state.grid, 0, FLOOR)).toBe(0);
    // The block itself stays; only the power is gone.
    expect(valueOf(state.grid.cells[FLOOR * width] as number)).toBe(1);
  });

  it('spares the piece that just landed, so it always gets four of its own', () => {
    let state = board();
    const pilot = state.pilots[0]!;
    // Given an active piece, the tick locks this one rather than spawning a fresh piece.
    pilot.active = { type: 'O', rotation: 0, x: 4, y: 20 };
    pilot.activeCharge = 1;
    charge(state, 1);

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    expect(state.charges[0]?.placementsLeft).toBe(CHARGE_PLACEMENTS);
  });

  it('keeps ageing while the piece sits in hold', () => {
    let state = board();
    const pilot = state.pilots[0]!;
    pilot.active = { type: 'T', rotation: 0, x: 4, y: 20 };
    pilot.activeCharge = 1;
    charge(state, 1);

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hold'] }]).state;
    expect(state.pilots[0]?.holdCharge).toBe(1);

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
    expect(state.charges[0]?.placementsLeft).toBe(CHARGE_PLACEMENTS - 1);
  });

  it('does not age while it is still in the preview', () => {
    let state = board();
    state.pilots[0]!.queue[0] = { type: 'O', power: 'purge' };

    for (let i = 0; i < 6; i++) {
      state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
    }

    // A queued power is inert, so nothing could have expired before it was dealt.
    expect(state.charges.every((entry) => entry.placementsLeft > 0)).toBe(true);
  });
});

describe('purge', () => {
  it('takes four extra rows from beneath the line it goes out on', () => {
    let state = board();
    state.charges.push({ slot: 1, power: 'purge', placementsLeft: 4, ownerId: 'p1' });
    state.pilots[0]!.activeCharge = 1;
    state.pilots[0]!.active = { type: 'O', rotation: 0, x: 0, y: FLOOR - 5 };

    fill(state, FLOOR - 4, [1, 2]);
    for (let y = FLOOR - 3; y <= FLOOR; y++) fill(state, y, [9]);

    const before = state.stats.lines;
    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    // One row scored, four more went with it unscored, leaving only the piece's top half.
    expect(state.stats.lines).toBe(before + 1);
    const filled = state.grid.cells.reduce((sum, cell) => sum + (cell === 0 ? 0 : 1), 0);
    expect(filled).toBe(2);
  });
});

describe('dump', () => {
  it('sends the cleared lines over the top instead of the usual attack', () => {
    let state = board();
    state.charges.push({ slot: 1, power: 'dump', placementsLeft: 4, ownerId: 'p1' });
    state.pilots[0]!.activeCharge = 1;
    state.pilots[0]!.active = { type: 'O', rotation: 0, x: 0, y: FLOOR - 1 };
    fill(state, FLOOR, [1, 2]);

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    expect(state.outgoingOnTop).toBe(1);
    expect(state.outgoingAttack).toBe(0);
  });

  it('lands what was queued against it before the next piece arrives', () => {
    const state = board();
    state.onTopQueue = 3;

    const next = tickBoard(state).state;
    const landed = next.grid.cells.filter((cell) => valueOf(cell) === GARBAGE_CELL).length;

    // Three rows' worth, less the one column spared per row.
    expect(landed).toBe(width * 3 - 3);
    expect(next.onTopQueue).toBe(0);
  });
});

describe('reverse', () => {
  /** Sets a charge on the piece and clears the row it lands in. */
  function fireReverse(): BoardState {
    const state = board();
    state.charges.push({ slot: 1, power: 'reverse', placementsLeft: 4, ownerId: 'p1' });
    state.pilots[0]!.activeCharge = 1;
    state.pilots[0]!.active = { type: 'O', rotation: 0, x: 0, y: FLOOR - 1 };
    fill(state, FLOOR, [1, 2]);
    return tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
  }

  it('goes out instead of the usual attack, carrying no lines', () => {
    const state = fireReverse();
    expect(state.outgoingReverse).toBe(true);
    expect(state.outgoingAttack).toBe(0);
    expect(state.outgoingOnTop).toBe(0);
  });

  it('leaves the sender own controls alone', () => {
    const state = fireReverse();
    expect(state.reversedFor).toBe(0);
  });

  it('swaps left and right while it is running', () => {
    let state = board();
    state.reversedFor = REVERSE_PLACEMENTS;
    state.pilots[0]!.active = { type: 'O', rotation: 0, x: 4, y: 20 };

    const before = state.pilots[0]!.active.x;
    state = tickBoard(state, [{ playerId: 'p1', actions: ['moveLeft'] }]).state;

    expect(state.pilots[0]?.active?.x).toBe(before + 1);
  });

  it('leaves the controls alone once it has worn off', () => {
    let state = board();
    state.pilots[0]!.active = { type: 'O', rotation: 0, x: 4, y: 20 };

    const before = state.pilots[0]!.active.x;
    state = tickBoard(state, [{ playerId: 'p1', actions: ['moveLeft'] }]).state;

    expect(state.pilots[0]?.active?.x).toBe(before - 1);
  });

  it('wears off after exactly four placements of their own', () => {
    let state = board();
    state.reversedFor = REVERSE_PLACEMENTS;

    for (let i = 0; i < REVERSE_PLACEMENTS - 1; i++) {
      state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
      expect(state.reversedFor).toBeGreaterThan(0);
    }

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
    expect(state.reversedFor).toBe(0);
  });

  it('does not touch rotation or hold', () => {
    let state = board();
    state.reversedFor = REVERSE_PLACEMENTS;
    state.pilots[0]!.active = { type: 'T', rotation: 0, x: 4, y: 20 };

    state = tickBoard(state, [{ playerId: 'p1', actions: ['rotateCw'] }]).state;
    expect(state.pilots[0]?.active?.rotation).toBe(1);

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hold'] }]).state;
    expect(state.pilots[0]?.hold).not.toBeNull();
  });
});

/** Sets a charge on the piece and clears the row it lands in. */
function fire(power: PowerId): BoardState {
  const state = board();
  state.charges.push({ slot: 1, power, placementsLeft: 4, ownerId: 'p1' });
  state.pilots[0]!.activeCharge = 1;
  state.pilots[0]!.active = { type: 'O', rotation: 0, x: 0, y: FLOOR - 1 };
  fill(state, FLOOR, [1, 2]);
  return tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
}

describe('blackout', () => {
  it('goes out instead of the usual attack, carrying no lines', () => {
    const state = fire('blackout');

    expect(state.outgoingBlackout).toBe(true);
    expect(state.outgoingAttack).toBe(0);
    expect(state.outgoingOnTop).toBe(0);
  });

  it('leaves the sender own preview alone', () => {
    expect(fire('blackout').blindFor).toBe(0);
  });

  it('withholds the preview at the source, so no renderer can leak it', () => {
    const state = board();

    state.blindFor = 2;
    expect(toBoardSnapshot(state).pilots[0]?.next).toEqual([]);

    state.blindFor = 0;
    expect(toBoardSnapshot(state).pilots[0]?.next.length).toBeGreaterThan(0);
  });

  it('wears off after exactly four placements of their own', () => {
    let state = board();
    state.blindFor = BLACKOUT_PLACEMENTS;

    for (let i = 0; i < BLACKOUT_PLACEMENTS - 1; i++) {
      state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
      expect(state.blindFor).toBeGreaterThan(0);
    }

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
    expect(state.blindFor).toBe(0);
  });
});

describe('haste', () => {  /** Where the falling piece has reached after a run of empty ticks. */
  function fallenAfter(state: BoardState, ticks: number): number {
    let current = tickBoard(state).state;
    const start = current.pilots[0]!.active!.y;
    for (let i = 0; i < ticks; i++) current = tickBoard(current).state;
    return current.pilots[0]!.active!.y - start;
  }

  it('goes out instead of the usual attack, carrying no lines', () => {
    const state = fire('haste');

    expect(state.outgoingHaste).toBe(true);
    expect(state.outgoingAttack).toBe(0);
    expect(state.outgoingOnTop).toBe(0);
  });

  it('leaves the sender own gravity alone', () => {
    expect(fire('haste').hastedFor).toBe(0);
  });

  it('pulls the piece down faster than the level alone would', () => {
    const hasted = board();
    hasted.hastedFor = HASTE_PLACEMENTS;

    expect(fallenAfter(hasted, 40)).toBeGreaterThan(fallenAfter(board(), 40));
  });

  it('does not cash in gravity banked at the slower interval', () => {
    let state = tickBoard(board()).state;
    // Most of a level-one cell is owed by now, at sixty ticks to the cell.
    for (let i = 0; i < 50; i++) state = tickBoard(state).state;

    const before = state.pilots[0]!.active!.y;
    state = tickBoard(applyHaste(state, HASTE_PLACEMENTS)).state;

    expect(state.pilots[0]!.active!.y - before).toBeLessThanOrEqual(1);
  });

  it('wears off after exactly four placements of their own', () => {
    let state = board();
    state.hastedFor = HASTE_PLACEMENTS;

    for (let i = 0; i < HASTE_PLACEMENTS - 1; i++) {
      state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
      expect(state.hastedFor).toBeGreaterThan(0);
    }

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
    expect(state.hastedFor).toBe(0);
  });
});

describe('drift', () => {
  /** A two row clear, which unlike a single is worth an attack to send. */
  function fireWorthLines(power: PowerId): BoardState {
    const state = board();
    state.charges.push({ slot: 1, power, placementsLeft: 4, ownerId: 'p1' });
    state.pilots[0]!.activeCharge = 1;
    state.pilots[0]!.active = { type: 'O', rotation: 0, x: 0, y: FLOOR - 1 };
    fill(state, FLOOR, [1, 2]);
    fill(state, FLOOR - 1, [1, 2]);
    return tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
  }

  it('goes out with its lines, where the other afflictions give theirs up', () => {
    expect(fireWorthLines('drift').outgoingDrift).toBe(true);
    expect(fireWorthLines('drift').outgoingAttack).toBeGreaterThan(0);
    expect(fireWorthLines('reverse').outgoingAttack).toBe(0);
  });

  it('leaves the sender own stack where it is', () => {
    expect(fire('drift').driftingFor).toBe(0);
  });

  it('carries the leftmost column round to the right', () => {
    const grid = createGrid(STANDARD_BOARD);
    grid.cells[FLOOR * width] = packCell(1, 0);
    grid.cells[FLOOR * width + 3] = packCell(2, 0);

    const next = rotateColumnsLeft(grid);

    expect(valueOf(next.cells[FLOOR * width + width - 1] as number)).toBe(1);
    expect(valueOf(next.cells[FLOOR * width + 2] as number)).toBe(2);
    expect(valueOf(next.cells[FLOOR * width] as number)).toBe(0);
  });

  it('leaves a full row full, so it can never clear or bury anyone', () => {
    const grid = createGrid(STANDARD_BOARD);
    for (let x = 0; x < width; x++) grid.cells[FLOOR * width + x] = packCell(1, 0);

    const next = rotateColumnsLeft(grid);
    const filled = [...next.cells].filter((cell) => cell !== 0).length;

    expect(filled).toBe(width);
    expect(findFullRows(next)).toEqual([FLOOR]);
  });

  it('takes a charge along with the cell it sits in', () => {
    const grid = createGrid(STANDARD_BOARD);
    grid.cells[FLOOR * width + 4] = packCell(1, 7);

    expect(chargeAt(rotateColumnsLeft(grid), 3, FLOOR)).toBe(7);
  });

  it('slides the stack once for each piece placed, then stops', () => {
    let state = board();
    state.driftingFor = DRIFT_PLACEMENTS;
    fill(state, FLOOR, [0]);

    // The one gap starts at the left wall and walks right, a column per placement.
    for (let placed = 1; placed <= DRIFT_PLACEMENTS; placed++) {
      state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
      const gap = [...Array(width).keys()].find(
        (x) => valueOf(state.grid.cells[FLOOR * width + x] as number) === 0,
      );
      expect(gap, `after ${placed}`).toBe(width - placed);
    }

    expect(state.driftingFor).toBe(0);

    const settled = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
    const gap = [...Array(width).keys()].find(
      (x) => valueOf(settled.grid.cells[FLOOR * width + x] as number) === 0,
    );
    expect(gap).toBe(width - DRIFT_PLACEMENTS);
  });
});

describe('quake', () => {
  it('sends a flat two lines in place of what the clear was worth', () => {
    const state = board();
    state.charges.push({ slot: 1, power: 'quake', placementsLeft: 4, ownerId: 'p1' });
    state.pilots[0]!.activeCharge = 1;
    state.pilots[0]!.active = { type: 'O', rotation: 0, x: 0, y: FLOOR - 1 };
    fill(state, FLOOR, [1, 2]);
    fill(state, FLOOR - 1, [1, 2]);

    const fired = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    expect(fired.outgoingQuake).toBe(true);
    expect(fired.outgoingAttack).toBe(QUAKE_ATTACK_LINES);
  });

  it('leaves the sender own stack in line', () => {
    expect(fire('quake').quakingFor).toBe(0);
  });

  it('keeps every row it shakes at the same weight, so none can fill or empty', () => {
    const grid = createGrid(STANDARD_BOARD);
    for (let y = FLOOR - 3; y <= FLOOR; y++) {
      for (let x = 0; x < 6; x++) grid.cells[y * width + x] = packCell(1, 0);
    }

    const next = shakeTopRows(grid, QUAKE_ROWS, createRng(5));

    for (let y = FLOOR - 3; y <= FLOOR; y++) {
      const filled = [...Array(width).keys()].filter(
        (x) => next.cells[y * width + x] !== 0,
      ).length;
      expect(filled, `row ${y}`).toBe(6);
    }
    expect(findFullRows(next)).toEqual([]);
  });

  it('shakes only the top rows, leaving what is buried where it is', () => {
    const grid = createGrid(STANDARD_BOARD);
    // Six rows deep, so the bottom two are out of reach of a four row shake.
    for (let y = FLOOR - 5; y <= FLOOR; y++) {
      for (let x = 0; x < 6; x++) grid.cells[y * width + x] = packCell(1, 0);
    }

    const next = shakeTopRows(grid, QUAKE_ROWS, createRng(5));

    for (const y of [FLOOR - 1, FLOOR]) {
      for (let x = 0; x < width; x++) {
        expect(next.cells[y * width + x], `${x},${y}`).toBe(grid.cells[y * width + x]);
      }
    }
  });

  it('slides a cell over the gap beneath it, which is the hole it leaves', () => {
    const grid = createGrid(STANDARD_BOARD);
    // A lone overhang above an empty floor: wherever it slides, it now covers nothing.
    grid.cells[(FLOOR - 1) * width + 4] = packCell(1, 0);

    const next = shakeTopRows(grid, QUAKE_ROWS, createRng(5));

    expect(valueOf(next.cells[(FLOOR - 1) * width + 4] as number)).toBe(0);
    const moved = [3, 5].some(
      (x) => valueOf(next.cells[(FLOOR - 1) * width + x] as number) !== 0,
    );
    expect(moved).toBe(true);
  });

  it('shakes the garbage that has just landed, not the stack as it was', () => {
    let state = board();
    state.quakingFor = QUAKE_PLACEMENTS;
    // Pinned, because which way each row goes decides what this can observe.
    state.garbageRng = createRng(2);
    state = tickBoard(state).state;
    // Queued while the piece is in flight, so it can only land during this placement.
    state.garbageQueue = 2;
    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    const holeIn = (y: number) =>
      [...Array(width).keys()].find(
        (x) => valueOf(state.grid.cells[y * width + x] as number) === 0,
      );

    expect(state.garbageQueue).toBe(0);
    /*
     * Every row insertGarbage adds shares one hole column, so two holes in different places
     * can only mean the rows were shaken after they arrived. Comparing against an unquaked
     * run would prove nothing: the shake draws from the same stream and moves the hole
     * either way round.
     */
    expect(holeIn(FLOOR)).not.toBe(holeIn(FLOOR - 1));
  });

  it('wears off after exactly four placements of their own', () => {
    let state = board();
    state.quakingFor = QUAKE_PLACEMENTS;

    for (let i = 0; i < QUAKE_PLACEMENTS - 1; i++) {
      state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
      expect(state.quakingFor).toBeGreaterThan(0);
    }

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
    expect(state.quakingFor).toBe(0);
  });
});

describe('several powers at once', () => {
  it('fires every charge sitting in the cleared row, not just one', () => {
    const state = board();
    // A drift already in the stack, and a quake riding the piece that completes the row.
    state.charges.push({ slot: 2, power: 'drift', placementsLeft: 4, ownerId: 'p1' });
    state.charges.push({ slot: 1, power: 'quake', placementsLeft: 4, ownerId: 'p1' });
    state.pilots[0]!.activeCharge = 1;
    state.pilots[0]!.active = { type: 'O', rotation: 0, x: 0, y: FLOOR - 1 };
    fill(state, FLOOR, [1, 2], 2);

    const fired = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    expect(fired.outgoingQuake).toBe(true);
    expect(fired.outgoingDrift).toBe(true);
    // Quake stands in for the clear and sends its flat two; drift adds no lines of its own.
    expect(fired.outgoingAttack).toBe(QUAKE_ATTACK_LINES);
  });

  it('keeps each affliction on its own clock when several are running', () => {
    let state = board();
    state.reversedFor = 3;
    state.blindFor = 2;
    state.hastedFor = 4;
    state.driftingFor = 2;
    state.quakingFor = 1;

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    expect([
      state.reversedFor,
      state.blindFor,
      state.hastedFor,
      state.driftingFor,
      state.quakingFor,
    ]).toEqual([2, 1, 3, 1, 0]);
  });

  it('ages a charge left in the stack while another rides the piece', () => {
    let state = board();
    state.charges.push({ slot: 2, power: 'purge', placementsLeft: 2, ownerId: 'p1' });
    state.charges.push({ slot: 1, power: 'dump', placementsLeft: 4, ownerId: 'p1' });
    state.pilots[0]!.activeCharge = 1;
    // Spawning would deal its own charge over the top of this one.
    state.pilots[0]!.active = { type: 'O', rotation: 0, x: 0, y: FLOOR - 1 };

    state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    // The one that landed is exempt; the other spends a placement.
    expect(chargeOf(state, 1)?.placementsLeft).toBe(4);
    expect(chargeOf(state, 2)?.placementsLeft).toBe(1);
  });
});

describe('garbage landing on top', () => {  it('settles on each column rather than laying a flat bar', () => {
    const grid = createGrid(STANDARD_BOARD);
    // One tall tower, everything else bare floor.
    for (let y = FLOOR - 5; y <= FLOOR; y++) grid.cells[y * width] = 1;

    const { grid: next } = dropOnTop(grid, 1, createRng(3));

    // The cell over the tower sits on the tower; the rest fall all the way down.
    expect(valueOf(next.cells[(FLOOR - 6) * width] as number)).toBe(GARBAGE_CELL);
    expect(valueOf(next.cells[(FLOOR - 6) * width + 5] as number)).toBe(0);

    const landedElsewhere = [1, 2, 3, 4, 5, 6, 7, 8, 9].filter(
      (x) => next.cells[FLOOR * width + x] !== 0,
    );
    expect(landedElsewhere.length).toBeGreaterThan(0);
  });

  it('never lifts what is already there', () => {
    const grid = createGrid(STANDARD_BOARD);
    for (let x = 0; x < width; x++) grid.cells[FLOOR * width + x] = 1;

    const { grid: next, overflowed } = dropOnTop(grid, 2, createRng(3));

    expect(overflowed).toBe(false);
    expect(valueOf(next.cells[FLOOR * width] as number)).toBe(1);
  });

  it('spares one column per line, so a single well cannot clear the lot', () => {
    const grid = createGrid(STANDARD_BOARD);
    const { grid: next } = dropOnTop(grid, 6, createRng(9));

    const heights = new Set<number>();
    for (let x = 0; x < width; x++) {
      let column = 0;
      for (let y = 0; y < height; y++) {
        if (next.cells[y * width + x] !== 0) column++;
      }
      heights.add(column);
    }
    // Uneven columns are the whole point: a flat bar would give one height.
    expect(heights.size).toBeGreaterThan(1);
  });

  it('reports an overflow when a column has no room left', () => {
    const grid = createGrid(STANDARD_BOARD);
    for (let y = 1; y < height; y++) {
      for (let x = 0; x < width; x++) grid.cells[y * width + x] = 1;
    }

    expect(dropOnTop(grid, 4, createRng(1)).overflowed).toBe(true);
  });
});

describe('fairness', () => {
  it('deals the same powers from the same seed', () => {
    const a = board(77).pilots[0]!.queue.map((entry) => entry.power);
    const b = board(77).pilots[0]!.queue.map((entry) => entry.power);
    expect(a).toEqual(b);
  });

  it('never charges a piece when the mode is off', () => {
    const plain = createBoardState({ mode: MARATHON, seed: 4242, seats: [{ playerId: 'p1' }] });
    expect(plain.pilots[0]!.queue.every((entry) => entry.power === null)).toBe(true);
  });

  it('leaves the piece sequence alone whether powers are on or off', () => {
    const on = board(4242).pilots[0]!.queue.map((entry) => entry.type);
    const off = createBoardState({
      mode: MARATHON,
      seed: 4242,
      seats: [{ playerId: 'p1' }],
    }).pilots[0]!.queue.map((entry) => entry.type);
    expect(on).toEqual(off);
  });
});
