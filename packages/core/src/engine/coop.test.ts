import { describe, expect, it } from 'vitest';
import { createBag, drawPiece } from './bag';
import { cellIndex } from './board';
import { EXTENDED_BOARD, STANDARD_BOARD } from './constants';
import { createGameMode } from './modes';
import { tickBoard } from './reducer';
import { createRng } from './rng';
import { createBoardState, type BoardState } from './state';

const MARATHON = createGameMode('marathon');

function coopBoard(pilotCount = 2, seed = 99): BoardState {
  return createBoardState({
    mode: MARATHON,
    seed,
    seats: Array.from({ length: pilotCount }, (_, index) => ({ playerId: `p${index + 1}` })),
    dimensions: EXTENDED_BOARD,
    clearDelayTicks: 0,
  });
}

function advance(state: BoardState, ticks: number): BoardState {
  let current = state;
  for (let i = 0; i < ticks; i++) current = tickBoard(current).state;
  return current;
}

describe('a shared coop board', () => {
  it('gives every pilot their own falling piece', () => {
    const state = advance(coopBoard(2), 1);
    expect(state.pilots).toHaveLength(2);
    for (const pilot of state.pilots) expect(pilot.active).not.toBeNull();
  });

  it.each([STANDARD_BOARD, EXTENDED_BOARD])('supports six pilots without overwriting cells ($width columns)', (dimensions) => {
    let state = advance(createBoardState({ mode: MARATHON, seed: 99, dimensions, clearDelayTicks: 0,
      seats: Array.from({ length: 6 }, (_, index) => ({ playerId: `p${index + 1}` })) }), 1);
    expect(state.pilots.filter((pilot) => pilot.active !== null)).toHaveLength(6);
    for (let seat = 1; seat <= 6; seat++) {
      const before = structuredClone(state);
      const result = tickBoard(state, [{ playerId: `p${seat}`, actions: ['hardDrop'] }]);
      expect(state).toEqual(before);
      expect(tickBoard(state, [{ playerId: `p${seat}`, actions: ['hardDrop'] }])).toEqual(result);
      state = result.state;
      expect(state.grid.cells.filter(Boolean)).toHaveLength(seat * 4);
    }
  });

  it('spawns pilots in separate lanes so pieces do not start on top of each other', () => {
    const state = advance(coopBoard(2), 1);
    const [first, second] = state.pilots;
    expect(first!.active!.x).toBeLessThan(second!.active!.x);
  });

  it('deals each pilot a personal preview from the shared bag', () => {
    const state = coopBoard(2);
    const [first, second] = state.pilots;

    expect(first!.queue).toHaveLength(5);
    expect(second!.queue).toHaveLength(5);
    expect(first!.queue).not.toEqual(second!.queue);
  });

  it('deals pilots alternately from one shared bag', () => {
    const state = coopBoard(2, 4242);
    const reference = createBag(createRng(4242));
    const draws = Array.from({ length: 10 }, () => drawPiece(reference));

    const [first, second] = state.pilots;
    for (let i = 0; i < 5; i++) {
      expect(first!.queue[i]?.type).toBe(draws[i * 2]);
      expect(second!.queue[i]?.type).toBe(draws[i * 2 + 1]);
    }
  });
});

describe('independent piloting', () => {
  it('moves only the pilot that was addressed', () => {
    const state = advance(coopBoard(2), 1);
    const before = state.pilots.map((pilot) => pilot.active!.x);

    const moved = tickBoard(state, [{ playerId: 'p1', actions: ['moveLeft'] }]).state;

    expect(moved.pilots[0]!.active!.x).toBe((before[0] as number) - 1);
    expect(moved.pilots[1]!.active!.x).toBe(before[1]);
  });

  it('rotates only the pilot that was addressed', () => {
    const state = advance(coopBoard(2), 1);
    const rotated = tickBoard(state, [{ playerId: 'p2', actions: ['rotateCw'] }]).state;

    expect(rotated.pilots[0]!.active!.rotation).toBe(0);
    expect(rotated.pilots[1]!.active!.rotation).toBe(1);
  });

  it('keeps hold slots separate', () => {
    const state = advance(coopBoard(2), 1);
    const held = tickBoard(state, [{ playerId: 'p1', actions: ['hold'] }]).state;

    expect(held.pilots[0]!.hold).not.toBeNull();
    expect(held.pilots[1]!.hold).toBeNull();
  });

  it('lets one pilot hard drop without disturbing the other', () => {
    const state = advance(coopBoard(2), 1);
    const otherBefore = state.pilots[1]!.active!.y;

    const dropped = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    expect(dropped.pilots[0]!.stats.piecesPlaced).toBe(1);
    expect(dropped.pilots[1]!.stats.piecesPlaced).toBe(0);
    expect(dropped.pilots[1]!.active!.y).toBe(otherBefore);
  });
});

describe('pieces pass through each other', () => {
  it('lets a piece move into the space another pilot occupies', () => {
    const state = advance(coopBoard(2), 1);

    // Walk p1 rightwards under p2 without ever being blocked.
    let current = state;
    const startX = current.pilots[0]!.active!.x;
    for (let i = 0; i < 8; i++) {
      current = tickBoard(current, [{ playerId: 'p1', actions: ['moveRight'] }]).state;
    }

    expect(current.pilots[0]!.active!.x).toBe(startX + 8);
  });

  it('still blocks on the settled stack', () => {
    const state = advance(coopBoard(2), 1);
    // One gap keeps the row incomplete, so it settles instead of clearing.
    for (let x = 1; x < EXTENDED_BOARD.width; x++) {
      state.grid.cells[cellIndex(state.grid.dimensions, x, 39)] = 1;
    }

    const dropped = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
    const locked = dropped.grid.cells.filter((cell) => cell !== 0).length;

    expect(dropped.stats.lines).toBe(0);
    expect(locked).toBe(EXTENDED_BOARD.width - 1 + 4);
  });
});

describe('pieces never fold into one another', () => {
  function filled(state: BoardState): number {
    return state.grid.cells.filter((cell) => cell !== 0).length;
  }

  /** Walks a pilot's piece sideways until it sits over the given column. */
  function moveTo(state: BoardState, playerId: string, targetX: number): BoardState {
    let current = state;
    for (let i = 0; i < 40; i++) {
      const x = current.pilots.find((pilot) => pilot.playerId === playerId)!.active!.x;
      if (x === targetX) break;
      current = tickBoard(current, [
        { playerId, actions: [x < targetX ? 'moveRight' : 'moveLeft'] },
      ]).state;
    }
    return current;
  }

  it('keeps every cell when one pilot drops onto another waiting to lock', () => {
    let state = moveTo(advance(coopBoard(2), 1), 'p1', 5);
    state = moveTo(state, 'p2', 5);

    // p1 rides its piece to the floor, where it waits out the lock delay still active.
    for (let i = 0; i < 80; i++) {
      const pilot = state.pilots[0]!;
      if (!pilot.active || pilot.active.y === pilot.ghostY) break;
      state = tickBoard(state, [{ playerId: 'p1', actions: ['softDropStart'] }]).state;
    }
    expect(state.pilots[0]!.active).not.toBeNull();

    // p2 slams into the same column while p1 is still sitting there.
    state = tickBoard(state, [{ playerId: 'p2', actions: ['hardDrop'] }]).state;
    for (let i = 0; i < 120; i++) state = tickBoard(state).state;

    expect(filled(state)).toBeGreaterThanOrEqual(8);
  });

  it('stacks two pilots hard dropping down the same column on one tick', () => {
    let state = moveTo(advance(coopBoard(2), 1), 'p1', 5);
    state = moveTo(state, 'p2', 5);

    state = tickBoard(state, [
      { playerId: 'p1', actions: ['hardDrop'] },
      { playerId: 'p2', actions: ['hardDrop'] },
    ]).state;

    expect(filled(state)).toBe(8);
  });
});

describe('shared scoring', () => {
  it('adds every pilot contribution to the team total', () => {
    let state = advance(coopBoard(2), 1);
    state = tickBoard(state, [
      { playerId: 'p1', actions: ['hardDrop'] },
      { playerId: 'p2', actions: ['hardDrop'] },
    ]).state;

    const teamScore = state.stats.score;
    const contributions = state.pilots.reduce((sum, pilot) => sum + pilot.stats.score, 0);

    expect(teamScore).toBeGreaterThan(0);
    expect(contributions).toBe(teamScore);
  });

  it('counts placements from both pilots on the shared board', () => {
    let state = advance(coopBoard(2), 1);
    state = tickBoard(state, [
      { playerId: 'p1', actions: ['hardDrop'] },
      { playerId: 'p2', actions: ['hardDrop'] },
    ]).state;

    expect(state.stats.piecesPlaced).toBe(2);
  });
});

describe('coop clears do not freeze the board', () => {
  it('removes rows in the same tick as the lock', () => {
    const state = advance(coopBoard(2), 1);
    for (let x = 0; x < EXTENDED_BOARD.width; x++) {
      if (x !== 4 && x !== 5) state.grid.cells[cellIndex(state.grid.dimensions, x, 39)] = 1;
    }
    state.pilots[0]!.active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.visibleTop };

    const cleared = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    expect(cleared.clearDelay).toBe(0);
    expect(cleared.stats.lines).toBe(1);
  });

  it('leaves the other pilot in control', () => {
    const state = advance(coopBoard(2), 1);
    for (let x = 0; x < EXTENDED_BOARD.width; x++) {
      if (x !== 4 && x !== 5) state.grid.cells[cellIndex(state.grid.dimensions, x, 39)] = 1;
    }
    state.pilots[0]!.active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.visibleTop };

    const cleared = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
    const otherX = cleared.pilots[1]!.active!.x;

    const moved = tickBoard(cleared, [{ playerId: 'p2', actions: ['moveLeft'] }]).state;
    expect(moved.pilots[1]!.active!.x).toBe(otherX - 1);
  });
});

describe('coop determinism', () => {
  it('produces identical boards from identical input', () => {
    const run = () => {
      let state = coopBoard(3, 1234);
      for (let i = 0; i < 300; i++) {
        state = tickBoard(state, [
          { playerId: 'p1', actions: i % 5 === 0 ? ['moveLeft'] : [] },
          { playerId: 'p2', actions: i % 7 === 0 ? ['hardDrop'] : [] },
          { playerId: 'p3', actions: i % 11 === 0 ? ['rotateCw'] : [] },
        ]).state;
      }
      return state;
    };

    const a = run();
    const b = run();
    expect(Array.from(a.grid.cells)).toEqual(Array.from(b.grid.cells));
    expect(a.stats).toEqual(b.stats);
  });
});
