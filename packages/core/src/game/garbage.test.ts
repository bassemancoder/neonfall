import { afterEach, describe, expect, it, vi } from 'vitest';
import { cellIndex, createGrid } from '../engine/board';
import { STANDARD_BOARD } from '../engine/constants';
import { GARBAGE_CELL, insertGarbage } from '../engine/garbage';
import { createGameMode } from '../engine/modes';
import { tickBoard } from '../engine/reducer';
import { createRng } from '../engine/rng';
import { toBoardSnapshot } from '../engine/snapshot';
import { createBoardState } from '../engine/state';
import { Match } from './Match';
import { teamWarMatchConfig, versusMatchConfig } from './MatchFactory';
import type { Attack } from './BoardSimulation';

const MARATHON = createGameMode('marathon');

function advance(match: Match, ticks: number): void {
  for (let i = 0; i < ticks; i++) match.advance();
}

function warMatch(playerCount = 2): Match {
  return new Match(
    versusMatchConfig({ gameMode: 'marathon', seed: 7, playerCount, war: true }),
  );
}

const NO_ATTACK: Attack = {
  standard: 0, onTop: 0, reverse: false, blackout: false, haste: false,
  drift: false, quake: false, cargo: false,
};

describe('total garbage exchanged', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [0, [3, 3, 1]],
    [1, [1, 3, 3]],
    [3, [3, 1, 3]],
    [4, [3, 3, 1]],
  ] as const)('routes split garbage and powers from seat %s across five boards, excluding eliminated opponents', (sender, expected) => {
    const match = warMatch(5);
    for (let tick = 0; tick < 100 && !match.boards[2]!.finished; tick++) {
      match.enqueue('p3', ['hardDrop']);
      match.advance();
    }
    expect(match.boards[2]!.finished).toBe(true);
    vi.spyOn(match.boards[sender]!, 'drainOutgoingAttack')
      .mockReturnValueOnce({ ...NO_ATTACK, standard: 5, onTop: 2, reverse: true });
    const snapshot = match.advance().snapshot;
    const targets = match.boards.filter((_board, index) => index !== sender && index !== 2);
    expect(snapshot.boards[sender]!.stats.garbageSent).toBe(7);
    expect(targets.map(board => board.snapshot().stats.garbageReceived)).toEqual(expected);
    expect(targets.every(board => board.reversedFor > 0)).toBe(true);
    expect(match.boards[2]!.snapshot().stats.garbageReceived).toBe(0);
    expect(match.boards[2]!.reversedFor).toBe(0);
  });

  it.each(['marathon', 'sprint', 'ultra', 'blitz', 'cosmic', 'architect', 'chill'] as const)(
    'splits both garbage kinds circularly for every sender and player count in %s', (gameMode) => {
      for (const powers of [false, true]) for (const playerCount of [2, 3, 4, 5, 6]) {
        for (let sender = 0; sender < playerCount; sender++) {
          const match = new Match(versusMatchConfig({ gameMode, seed: 7, playerCount, war: true, powers }));
          vi.spyOn(match.boards[sender]!, 'drainOutgoingAttack')
            .mockReturnValueOnce({ ...NO_ATTACK, standard: 1, onTop: 2 });
          const snapshot = match.advance().snapshot;
          const standard = Array<number>(playerCount).fill(0);
          const onTop = Array<number>(playerCount).fill(0);
          standard[(sender + 1) % playerCount] = 1;
          onTop[(sender + 1) % playerCount] = playerCount === 2 ? 2 : 1;
          if (playerCount > 2) onTop[(sender + 2) % playerCount] = 1;
          expect(match.boards.map(board => board.pendingGarbage)).toEqual(standard);
          expect(match.boards.map(board => board.pendingOnTop)).toEqual(onTop);
          expect(snapshot.boards.map(board => board.stats.garbageReceived))
            .toEqual(standard.map((lines, index) => lines + onTop[index]!));
          expect(snapshot.boards[sender]!.stats.garbageSent).toBe(3);
          vi.restoreAllMocks();
        }
      }
    },
  );

  it.each([2, 3, 4, 5, 6])('gives each of %s players one line when all send one on the same tick', (playerCount) => {
    const match = warMatch(playerCount);
    for (const board of match.boards) {
      vi.spyOn(board, 'drainOutgoingAttack').mockReturnValueOnce({ ...NO_ATTACK, standard: 1 });
    }
    const snapshot = match.advance().snapshot;
    expect(match.boards.map(board => board.pendingGarbage)).toEqual(Array(playerCount).fill(1));
    expect(snapshot.boards.map(board => board.stats.garbageSent)).toEqual(Array(playerCount).fill(1));
    expect(snapshot.boards.map(board => board.stats.garbageReceived)).toEqual(Array(playerCount).fill(1));
  });

  it('uses displayed board order after seat rearrangement and does not skip a disconnected opponent', () => {
    const match = new Match(versusMatchConfig({
      gameMode: 'marathon', seed: 7, playerCount: 4, war: true, playerOrder: [2, 0, 3, 1],
    }));
    expect(match.boards.map(board => board.players[0]!.id)).toEqual(['p3', 'p1', 'p4', 'p2']);
    match.setConnected('p4', false);
    vi.spyOn(match.boardForPlayer('p1')!, 'drainOutgoingAttack')
      .mockReturnValueOnce({ ...NO_ATTACK, standard: 1, onTop: 2 });
    match.advance();
    expect(match.boards.map(board => board.pendingGarbage)).toEqual([0, 0, 1, 0]);
    expect(match.boards.map(board => board.pendingOnTop)).toEqual([0, 0, 1, 1]);
  });

  it('counts standard and on-top lines once, split across opponents rather than multiplied', () => {
    const match = warMatch(3);
    vi.spyOn(match.boards[0]!, 'drainOutgoingAttack')
      .mockReturnValueOnce({ ...NO_ATTACK, standard: 5, onTop: 2 });
    const snapshot = match.advance().snapshot;

    expect(snapshot.boards.map(board => board.stats.garbageSent)).toEqual([7, 0, 0]);
    expect(snapshot.boards.map(board => board.stats.garbageReceived)).toEqual([0, 4, 3]);
    expect(snapshot.outcome.results.find(result => result.playerId === 'p1'))
      .toMatchObject({ garbageSent: 7, garbageReceived: 0 });
    expect(snapshot.outcome.results.find(result => result.playerId === 'p2'))
      .toMatchObject({ garbageSent: 0, garbageReceived: 4 });
    expect(match.advance().snapshot.boards.map(board => board.stats.garbageReceived))
      .toEqual([0, 4, 3]);
  });

  it('keeps lifetime receipts when garbage lands and resets them for a new run', () => {
    const match = warMatch();
    const board = match.boards[0]!;
    match.advance();
    const before = board.snapshot();
    board.receiveGarbage(2, 1);
    board.receiveGarbage(3);
    expect(before.stats.garbageReceived).toBe(0);
    expect(board.snapshot().stats.garbageReceived).toBe(6);
    match.enqueue('p1', ['hardDrop']);
    match.advance();
    expect(board.pendingGarbage).toBe(0);
    expect(board.snapshot().stats.garbageReceived).toBe(6);
    board.recordGarbageSent(4);
    board.reset(7);
    expect(board.snapshot().stats).toMatchObject({ garbageSent: 0, garbageReceived: 0 });
  });

  it.each([false, true])('cancels queued rows before delivery (team=%s)', (team) => {
    const state = createBoardState({
      mode: MARATHON, seed: 5,
      seats: team ? [{ playerId: 'p1' }, { playerId: 'p2' }] : [{ playerId: 'p1' }],
      clearDelayTicks: 0, garbageOnLock: team,
    });
    const { width, height } = state.grid.dimensions;
    for (let y = height - 4; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (x !== 4) state.grid.cells[y * width + x] = 1;
      }
    }
    state.grid.cells[(height - 5) * width] = 1;
    state.pilots[0]!.active = { type: 'I', rotation: 1, x: 2, y: height - 4 };
    state.garbageQueue = 2;
    state.stats.garbageReceived = 2;

    const next = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
    expect(next.stats.lines).toBe(4);
    expect(next.stats.attackSent).toBe(4);
    expect(next.outgoingAttack).toBe(2);
    expect(next.garbageQueue).toBe(0);
    expect(next.stats.garbageReceived).toBe(2);
  });

  it('does not count status effects as lines', () => {
    const match = warMatch();
    vi.spyOn(match.boards[0]!, 'drainOutgoingAttack')
      .mockReturnValueOnce({ ...NO_ATTACK, reverse: true, blackout: true, haste: true });
    for (const board of match.advance().snapshot.boards) {
      expect(board.stats).toMatchObject({ garbageSent: 0, garbageReceived: 0 });
    }
  });

  it('does not count undeliverable attacks or receipts on a finished board', () => {
    const match = warMatch();
    for (let i = 0; i < 800 && !match.boards[1]!.finished; i++) {
      match.enqueue('p2', ['hardDrop']);
      match.advance();
    }
    expect(match.boards[1]!.finished).toBe(true);
    match.boards[1]!.receiveGarbage(3, 2);
    vi.spyOn(match.boards[0]!, 'drainOutgoingAttack')
      .mockReturnValueOnce({ ...NO_ATTACK, standard: 4 });
    for (const board of match.advance().snapshot.boards) {
      expect(board.stats).toMatchObject({ garbageSent: 0, garbageReceived: 0 });
    }
  });

  it('leaves classic versus totals at zero even when attack is generated', () => {
    const match = new Match(versusMatchConfig({
      gameMode: 'marathon', seed: 7, playerCount: 2, war: false,
    }));
    const outgoing = vi.spyOn(match.boards[0]!, 'drainOutgoingAttack')
      .mockReturnValueOnce({ ...NO_ATTACK, standard: 4 });
    const snapshot = match.advance().snapshot;
    expect(outgoing).not.toHaveBeenCalled();
    for (const result of snapshot.outcome.results) {
      expect(result).toMatchObject({ garbageSent: 0, garbageReceived: 0 });
    }
  });
});

describe('garbage insertion', () => {
  it('pushes the stack up and fills from the bottom', () => {
    const grid = createGrid(STANDARD_BOARD);
    grid.cells[cellIndex(grid.dimensions, 3, 39)] = 5;

    const next = insertGarbage(grid, 2, createRng(1));

    expect(next.cells[cellIndex(next.dimensions, 3, 37)]).toBe(5);
    expect(next.cells[cellIndex(next.dimensions, 3, 39)]).toBeGreaterThan(0);
  });

  it('leaves exactly one hole per garbage row', () => {
    const next = insertGarbage(createGrid(STANDARD_BOARD), 3, createRng(9));

    for (let y = 37; y <= 39; y++) {
      let holes = 0;
      for (let x = 0; x < STANDARD_BOARD.width; x++) {
        if (next.cells[cellIndex(next.dimensions, x, y)] === 0) holes++;
      }
      expect(holes).toBe(1);
    }
  });

  it('lines the holes up in one column, as a clean garbage batch should', () => {
    const next = insertGarbage(createGrid(STANDARD_BOARD), 4, createRng(9));
    const holeAt = (y: number) => {
      for (let x = 0; x < STANDARD_BOARD.width; x++) {
        if (next.cells[cellIndex(next.dimensions, x, y)] === 0) return x;
      }
      return -1;
    };

    expect(holeAt(37)).toBe(holeAt(39));
  });

  it('marks garbage with its own cell value', () => {
    const next = insertGarbage(createGrid(STANDARD_BOARD), 1, createRng(2));
    const values = new Set(
      Array.from({ length: STANDARD_BOARD.width }, (_, x) =>
        next.cells[cellIndex(next.dimensions, x, 39)],
      ),
    );
    expect(values.has(GARBAGE_CELL)).toBe(true);
  });

  it('does nothing for zero lines', () => {
    const grid = createGrid(STANDARD_BOARD);
    expect(insertGarbage(grid, 0, createRng(1))).toBe(grid);
  });
});

describe('garbage uses its own random stream', () => {
  it('does not consume from the bag when garbage is inserted', () => {
    const state = createBoardState({
      mode: MARATHON,
      seed: 4242,
      seats: [{ playerId: 'p1' }],
    });

    const seedBefore = state.bag.rng.seed;
    const queueBefore = [...state.bag.queue];

    insertGarbage(state.grid, 4, state.garbageRng);

    expect(state.bag.rng.seed).toBe(seedBefore);
    expect(state.bag.queue).toEqual(queueBefore);
  });

  it('seeds the garbage stream apart from the bag', () => {
    const state = createBoardState({
      mode: MARATHON,
      seed: 4242,
      seats: [{ playerId: 'p1' }],
    });
    expect(state.garbageRng.seed).not.toBe(state.bag.rng.seed);
  });

  it('picks the same holes for the same board seed', () => {
    const holesFor = (seed: number) => {
      const state = createBoardState({ mode: MARATHON, seed, seats: [{ playerId: 'p1' }] });
      const grid = insertGarbage(state.grid, 3, state.garbageRng);
      return Array.from(grid.cells).join('');
    };

    expect(holesFor(99)).toBe(holesFor(99));
    expect(holesFor(99)).not.toBe(holesFor(100));
  });
});

describe('war mode routing', () => {
  it('does not send garbage in classic versus', () => {
    const match = new Match(
      versusMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 2, war: false }),
    );
    advance(match, 1);
    match.boards[0]!.receiveGarbage(0);

    for (let i = 0; i < 200; i++) {
      match.enqueue('p1', ['hardDrop']);
      match.advance();
    }

    expect(match.boards[1]!.pendingGarbage).toBe(0);
  });

  it('queues an attacker output against the opponent', () => {
    const match = warMatch(2);
    advance(match, 1);

    match.boards[0]!.receiveGarbage(0);
    const target = match.boards[1]!;
    target.receiveGarbage(3);

    expect(target.pendingGarbage).toBe(3);
  });

  it('splits attack across several opponents', () => {
    const match = warMatch(3);
    advance(match, 1);

    match.boards[1]!.receiveGarbage(1);
    match.boards[2]!.receiveGarbage(1);

    expect(match.boards[1]!.pendingGarbage).toBe(1);
    expect(match.boards[2]!.pendingGarbage).toBe(1);
  });

  it('never sends garbage to a finished board', () => {
    const match = warMatch(2);
    advance(match, 1);
    for (let i = 0; i < 800 && !match.boards[0]!.finished; i++) {
      match.enqueue('p1', ['hardDrop']);
      match.advance();
    }

    const before = match.boards[0]!.pendingGarbage;
    match.boards[0]!.receiveGarbage(4);
    expect(match.boards[0]!.pendingGarbage).toBe(before);
  });
});

describe('garbage lands between pieces', () => {
  it.each([false, true])('delivers on a teammate lock only in Team War (team=%s)', (team) => {
    let state = tickBoard(createBoardState({
      mode: MARATHON, seed: 5, seats: [{ playerId: 'p1' }, { playerId: 'p2' }],
      clearDelayTicks: 0, garbageOnLock: team,
    })).state;
    state = { ...state, garbageQueue: 3 };
    const before = state.pilots[1].active!.y;
    const rng = state.garbageRng.seed;
    expect(tickBoard(state).state.garbageQueue).toBe(3);
    const inputs = [{ playerId: 'p1', actions: ['hardDrop' as const] }];
    const next = tickBoard(state, inputs).state;
    expect(next.garbageQueue).toBe(team ? 0 : 3);
    expect(next.pilots[1].active!.y).toBe(before - (team ? 3 : 0));
    expect(next.pilots[1].lowestRow).toBe(state.pilots[1].lowestRow - (team ? 3 : 0));
    expect(next.grid.cells.filter((cell) => cell === GARBAGE_CELL)).toHaveLength(team ? 27 : 0);
    expect(state.pilots[1].active!.y).toBe(before);
    expect(state.garbageRng.seed).toBe(rng);
    expect(tickBoard(state, inputs)).toEqual(tickBoard(state, inputs));
  });

  it('tops out the team instead of lifting an active piece outside the grid', () => {
    const state = tickBoard(createBoardState({
      mode: MARATHON, seed: 5, seats: [{ playerId: 'p1' }, { playerId: 'p2' }],
      clearDelayTicks: 0, garbageOnLock: true,
    })).state;
    state.garbageQueue = 30;
    const result = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]);
    expect(result.state.endReason).toBe('blockOut');
    expect(result.events.filter((event) => event.kind === 'gameOver')).toHaveLength(1);
    expect(result.state.pilots[0].active).toBeNull();
  });

  it('routes one team attack to the opposing well exactly once', () => {
    const match = new Match(teamWarMatchConfig({ gameMode: 'marathon', seed: 5, playerCount: 4 }));
    const outgoing = vi.spyOn(match.boards[0], 'drainOutgoingAttack')
      .mockReturnValueOnce({ ...NO_ATTACK, standard: 3 });
    const queued = match.advance().snapshot;
    expect(queued.boards.map((board) => board.garbageQueue)).toEqual([0, 3]);
    const before = queued.boards[1].pilots[1].active!.y;
    match.enqueue('p3', ['hardDrop']);
    const delivered = match.advance().snapshot;
    expect(delivered.boards[1].garbageQueue).toBe(0);
    expect(delivered.boards[1].pilots[1].active!.y).toBe(before - 3);
    expect(delivered.boards.map((board) => board.stats.garbageReceived)).toEqual([0, 3]);
    outgoing.mockRestore();
  });

  it('waits until no piece is in flight', () => {
    let state = createBoardState({ mode: MARATHON, seed: 5, seats: [{ playerId: 'p1' }] });
    state = tickBoard(state).state;
    state = { ...state, garbageQueue: 2 };

    const filledBefore = state.grid.cells.filter((cell) => cell !== 0).length;
    const next = tickBoard(state).state;

    expect(next.grid.cells.filter((cell) => cell !== 0).length).toBe(filledBefore);
    expect(next.garbageQueue).toBe(2);
  });

  it('applies once the piece locks', () => {
    let state = createBoardState({ mode: MARATHON, seed: 5, seats: [{ playerId: 'p1' }] });
    state = tickBoard(state).state;
    state = { ...state, garbageQueue: 2 };

    const dropped = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;

    expect(dropped.garbageQueue).toBe(0);
    expect(dropped.grid.cells.filter((cell) => cell === 8).length).toBeGreaterThan(0);
  });

  it('tells the client what is coming, so it can be drawn before it lands', () => {
    let state = createBoardState({ mode: MARATHON, seed: 5, seats: [{ playerId: 'p1' }] });
    state = tickBoard(state).state;
    state = { ...state, garbageQueue: 3 };

    expect(toBoardSnapshot(state).garbageQueue).toBe(3);
    expect(toBoardSnapshot(tickBoard(state).state).garbageQueue).toBe(3);
  });
});
