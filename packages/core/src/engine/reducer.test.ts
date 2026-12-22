import { describe, expect, it } from 'vitest';
import type { InputAction } from './actions';
import { absoluteCells, adaptiveSpawnPosition, cellIndex, collides, dropDistance } from './board';
import { STANDARD_BOARD } from './constants';
import { createGameMode, GAME_MODE_IDS, UltraMode } from './modes';
import { PIECE_TYPES, type PieceType } from './pieces';
import { applyHaste, bottomRow, tickBoard } from './reducer';
import { HASTE_LEVELS } from './powers';
import { gravityTicks, LOCK_DELAY_TICKS } from './timing';
import { createBoardState, type BoardState } from './state';
import { active, advance, cellValue, fillRow, pilotOfIndex, soloState, soloTick, SOLO } from './__tests__/support';

const MARATHON = createGameMode('marathon');
const SPRINT = createGameMode('sprint');

function started(seed: number): BoardState {
  return advance(soloState(MARATHON, seed), 1);
}

/** Fills the top visible row a piece spawns onto, which is what leaves it nowhere to go. */
function topOut(state: BoardState): BoardState {
  const filled = state;
  for (let y = STANDARD_BOARD.visibleTop; y < STANDARD_BOARD.visibleTop + 3; y++) {
    fillRow(filled, y);
  }
  return soloTick(filled).state;
}

describe('reducer purity', () => {
  it.each(GAME_MODE_IDS.flatMap((gameMode) => (['spawn', 'hold', 'hardDrop'] as const)
    .map((phase) => ({ gameMode, phase }))))(
    'preserves the power RNG during $gameMode $phase', ({ gameMode, phase }) => {
      const initial = createBoardState({
        mode: createGameMode(gameMode), seed: 7, powers: true, seats: [{ playerId: SOLO }],
      });
      const state = phase === 'spawn' ? initial : soloTick(initial).state;
      const actions: InputAction[] = phase === 'spawn' ? [] : [phase];
      const before = { ...state.powerRng };
      const first = soloTick(state, actions);

      expect(first.state.powerRng).not.toBe(state.powerRng);
      expect(first.state.powerRng).not.toEqual(before);
      expect(state.powerRng).toEqual(before);
      expect(soloTick(state, actions)).toEqual(first);
    },
  );

  it.each([0, 2])('ends capped Marathon on its exact terminal tick during clear delay %s', (clearDelay) => {
    const state = advance(soloState(createGameMode('marathon', { maxDurationTicks: 216000 }), 42), 1);
    state.stats.elapsedTicks = 215999;
    state.clearDelay = clearDelay;
    const result = soloTick(state);
    expect(result.state.stats.elapsedTicks).toBe(216000);
    expect(result.state.status).toBe('gameOver');
    expect(result.state.endReason).toBe('timeUp');
    expect(result.events.filter((event) => event.kind === 'gameOver')).toHaveLength(1);
    expect(state.stats.elapsedTicks).toBe(215999);
    expect(soloTick(result.state).state).toBe(result.state);
  });

  it('never mutates the state it is given', () => {
    const state = soloState(MARATHON, 42);
    const cellsBefore = Array.from(state.grid.cells);
    const queueBefore = [...pilotOfIndex(state).queue];
    const seedBefore = state.bag.rng.seed;

    soloTick(state, ['hardDrop']);
    soloTick(state, ['moveLeft']);

    expect(state.tick).toBe(0);
    expect(active(state)).toBeNull();
    expect(Array.from(state.grid.cells)).toEqual(cellsBefore);
    expect(pilotOfIndex(state).queue).toEqual(queueBefore);
    expect(state.bag.rng.seed).toBe(seedBefore);
  });
});

describe('piece lifecycle', () => {
  it('raises Cosmic levels with real line clears while retaining ordinary scoring', () => {
    const start = advance(soloState(createGameMode('cosmic'), 11, undefined, undefined, 0), 1);
    start.stats.lines = 9;
    fillRow(start, 39, [4, 5]);
    pilotOfIndex(start).active = { type: 'O', rotation: 0, x: 3, y: 38 };
    pilotOfIndex(start).spawnDropRows = 0;
    const { state } = soloTick(start, ['hardDrop']);
    expect(state.stats.lines).toBe(10);
    expect(state.stats.level).toBe(2);
    expect(state.stats.score).toBe(100);
    expect(state.cosmic!.nextWarningTick).toBe(900);
    expect(state.cosmic!.warning).toBeNull();
  });

  it.each([1, 5, 20])('Chill keeps level %s and its scoring after a level boundary', (chillLevel) => {
    const mode = createGameMode('chill', { chillLevel });
    for (const lines of [9, 19, 999]) {
      const start = advance(soloState(mode, 11, undefined, undefined, 0), 1);
      start.stats.lines = lines;
      start.stats.elapsedTicks = 216000;
      fillRow(start, 39, [4, 5]);
      pilotOfIndex(start).active = { type: 'O', rotation: 0, x: 3, y: 38 };
      pilotOfIndex(start).spawnDropRows = 0;
      const { state } = soloTick(start, ['hardDrop']);
      expect(state.stats.lines).toBe(lines + 1);
      expect(state.stats.level).toBe(chillLevel);
      expect(state.stats.score).toBe(100 * chillLevel);
      expect(gravityTicks(state.stats.level)).toBe(gravityTicks(chillLevel));
      expect(state.status).toBe('playing');
      expect(state.endReason).toBeNull();
    }
  });

  it('spawns a piece on the first tick', () => {
    const { state, events } = soloTick(soloState(MARATHON, 1));

    expect(active(state)).not.toBeNull();
    expect(events.some((e) => e.kind === 'spawn')).toBe(true);
    expect(active(state)?.y).toBe(
      adaptiveSpawnPosition(state.grid, active(state)!.type).y,
    );
  });

  it('holds position for most of a level-1 gravity interval, then drops one cell', () => {
    const start = started(1);
    const spawnY = active(start)!.y;

    expect(active(advance(start, 30))?.y).toBe(spawnY);
    expect(active(advance(start, 61))?.y).toBe(spawnY + 1);
  });

  it('projects the ghost onto the floor', () => {
    const state = started(1);
    expect(pilotOfIndex(state).ghostY).toBeGreaterThan(active(state)!.y);
  });

  it('hard drop locks the piece, scores distance, and brings in the next one', () => {
    const start = started(7);
    const before = active(start)!;
    const distance = pilotOfIndex(start).ghostY - before.y;

    const { state, events } = soloTick(start, ['hardDrop']);

    expect(events.some((e) => e.kind === 'hardDrop')).toBe(true);
    expect(events.some((e) => e.kind === 'lock')).toBe(true);
    expect(state.stats.piecesPlaced).toBe(1);
    expect(state.stats.score).toBe((distance + pilotOfIndex(start).spawnDropRows) * 2);
    expect(active(state)).not.toBeNull();
  });

  it('credits the pilot who placed the piece', () => {
    const state = soloTick(started(7), ['hardDrop']).state;
    expect(pilotOfIndex(state).stats.piecesPlaced).toBe(1);
    expect(pilotOfIndex(state).stats.score).toBe(state.stats.score);
  });

  it('bounds placement cadence across every input frame in a tick', () => {
    const start = started(7);
    const { state, events } = tickBoard(start, [
      { playerId: SOLO, actions: ['hardDrop', 'hardDrop'] },
      { playerId: SOLO, actions: ['rotateCw', 'hardDrop'] },
    ]);

    expect(state.stats.piecesPlaced).toBe(1);
    expect(events.filter((event) => event.kind === 'hardDrop')).toHaveLength(1);
    expect(soloTick(state, ['hardDrop']).state.stats.piecesPlaced).toBe(2);
  });

  it.each(GAME_MODE_IDS)('bounds %s placement cadence when a clear immediately spawns another piece', (gameMode) => {
    const start = advance(soloState(createGameMode(gameMode), 11), 1);
    fillRow(start, 39, [4, 5]);
    pilotOfIndex(start).active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.visibleTop };

    const { state } = tickBoard(start, [
      { playerId: SOLO, actions: ['hardDrop'] },
      { playerId: SOLO, actions: ['hardDrop'] },
    ]);

    expect(state.stats.lines).toBe(1);
    expect(state.clearDelay).toBe(0);
    expect(state.stats.piecesPlaced).toBe(1);
  });

  it('bounds aggregate action cadence without restricting instant movement or soft drop', () => {
    const start = started(7);
    const inputs = Array.from({ length: 241 }, () => ({
      playerId: SOLO,
      actions: ['rotateCw' as const],
    }));
    expect(tickBoard(start, inputs).events.filter((event) => event.kind === 'rotate')).toHaveLength(240);

    const { state, events } = soloTick(start, [
      ...Array<InputAction>(32).fill('moveLeft'),
      ...Array<InputAction>(20).fill('moveDown'),
      'softDropStart', 'softDropStop', 'hardDrop',
    ]);
    expect(events.some((event) => event.kind === 'move')).toBe(true);
    expect(events.some((event) => event.kind === 'softDrop')).toBe(true);
    expect(state.stats.piecesPlaced).toBe(1);
    expect(pilotOfIndex(state).softDropping).toBe(false);
  });

  it('swaps the active piece into hold and blocks a second swap', () => {
    const start = started(3);
    const first = active(start)!.type;

    const held = soloTick(start, ['hold']).state;
    expect(pilotOfIndex(held).hold).toBe(first);
    expect(active(held)?.type).not.toBe(first);
    expect(pilotOfIndex(held).holdLocked).toBe(true);

    const second = active(held)!.type;
    const again = soloTick(held, ['hold']).state;
    expect(pilotOfIndex(again).hold).toBe(first);
    expect(active(again)?.type).toBe(second);
  });
});

describe('hold discards rotation', () => {
  it('returns a held piece unrotated no matter how it was turned first', () => {
    let state = started(7);
    const original = active(state)!.type;

    state = soloTick(state, ['rotateCw']).state;
    state = soloTick(state, ['rotateCw']).state;
    if (original !== 'O') expect(active(state)!.rotation).not.toBe(0);

    state = soloTick(state, ['hold']).state;
    expect(pilotOfIndex(state).hold).toBe(original);

    state = soloTick(state, ['hardDrop']).state;
    while (!active(state)) state = soloTick(state).state;

    state = soloTick(state, ['hold']).state;
    expect(active(state)!.type).toBe(original);
    expect(active(state)!.rotation).toBe(0);
  });
});

describe('line clearing', () => {
  it.each([
    { mode: createGameMode('marathon', { maxDurationTicks: 216000 }), ticks: 216000 },
    { mode: createGameMode('ultra'), ticks: 7200 },
    { mode: createGameMode('blitz'), ticks: 3600 },
  ])('keeps the $mode.id deadline at $ticks even when its final tick clears a row', ({ mode, ticks }) => {
    const start = advance(soloState(mode, 11), 1);
    start.tick = ticks - 1;
    start.stats.elapsedTicks = ticks - 1;
    fillRow(start, 39, [4, 5]);
    pilotOfIndex(start).active = { type: 'O', rotation: 0, x: 3, y: 38 };
    const result = soloTick(start, ['hardDrop']);
    expect(result.state.tick).toBe(ticks);
    expect(result.state.stats.elapsedTicks).toBe(ticks);
    expect(result.state.stats.lines).toBe(1);
    expect(result.state.clearDelay).toBe(0);
    expect(result.state.pendingClearRows).toEqual([]);
    expect(result.state.endReason).toBe('timeUp');
    expect(result.events.filter(event => event.kind === 'gameOver')).toHaveLength(1);
    expect(soloTick(result.state, ['hardDrop']).state).toBe(result.state);
  });

  it.each(GAME_MODE_IDS.flatMap((gameMode) => [1, 2, 3, 4].map((lines) => ({ gameMode, lines }))))(
    'resolves $gameMode $lines-line clears and accepts the next input without waiting', ({ gameMode, lines }) => {
      const start = advance(soloState(createGameMode(gameMode), 11), 1);
      const { width, height } = start.grid.dimensions;
      for (let row = height - lines; row < height; row++) fillRow(start, row, [4]);
      start.grid.cells[cellIndex(start.grid.dimensions, 0, height - 5)] = 3;
      pilotOfIndex(start).active = { type: 'I', rotation: 1, x: 2, y: height - 4 };
      pilotOfIndex(start).spawnDropRows = 0;
      const nextType = pilotOfIndex(start).queue[0]!.type;
      const before = new Uint8Array(start.grid.cells);

      const result = soloTick(start, ['hardDrop']);
      const cleared = result.state;
      const blueprintReward = gameMode === 'architect' && lines === 4 ? 999 : 0;
      expect(cleared.clearDelayTicks).toBe(0);
      expect(cleared.clearDelay).toBe(0);
      expect(cleared.pendingClearRows).toEqual([]);
      expect(cleared.tick).toBe(start.tick + 1);
      expect(cleared.stats).toMatchObject({
        lines, score: [100, 300, 500, 800][lines - 1]! + blueprintReward, piecesPlaced: 1, combo: 0,
        backToBack: lines === 4, perfectClears: 0,
      });
      const expected = new Uint8Array(width * height);
      expected[(height - 5 + lines) * width] = 3;
      for (let row = height - 4 + lines; row < height; row++) expected[row * width + 4] = 1;
      expect(cleared.grid.cells).toEqual(expected);
      expect(result.events.map((event) => event.kind)).toEqual([
        'hardDrop', 'lock', ...(blueprintReward ? ['blueprintComplete'] : []), 'lineClear', 'spawn',
      ]);
      expect(result.events.filter((event) => event.kind === 'blueprintComplete')).toEqual(blueprintReward ? [{
        kind: 'blueprintComplete', playerId: SOLO, blueprint: start.architect!.current, reward: 999,
      }] : []);
      if (gameMode === 'architect') expect(cleared.architect!.completed).toBe(blueprintReward ? 1 : 0);
      expect(result.events[blueprintReward ? 3 : 2]).toEqual({
        kind: 'lineClear', playerId: SOLO,
        rows: Array.from({ length: lines }, (_, index) => height - lines + index),
        tSpin: 'none', backToBack: false, combo: 0, perfectClear: false,
      });
      const next = active(cleared)!;
      expect(next.type).toBe(nextType);
      expect(pilotOfIndex(cleared).ghostY).toBe(next.y + dropDistance(
        cleared.grid, next.type, next.rotation, next.x, next.y,
      ));
      const moved = soloTick(cleared, ['moveLeft']);
      expect(active(moved.state)?.x).toBe(next.x - 1);
      expect(moved.events).toContainEqual({ kind: 'move', playerId: SOLO });
      expect(start.grid.cells).toEqual(before);
      expect(soloTick(start, ['hardDrop'])).toEqual(result);
    },
  );

  it('retains an explicitly configured clear delay for custom simulations', () => {
    const state = advance(soloState(MARATHON, 11, undefined, undefined, 18), 1);
    fillRow(state, 39, [4, 5]);
    pilotOfIndex(state).active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.visibleTop };

    const dropped = soloTick(state, ['hardDrop']);

    expect(dropped.events.some((e) => e.kind === 'lineClear')).toBe(true);
    expect(dropped.state.stats.lines).toBe(1);
    expect(dropped.state.stats.combo).toBe(0);
    expect(dropped.state.clearDelay).toBe(18);

    const settled = advance(dropped.state, dropped.state.clearDelay);
    expect(cellValue(settled, 0, 39)).toBe(0);
    expect(active(settled)).not.toBeNull();
  });

  it('attributes cleared lines to the pilot who completed them', () => {
    const state = started(11);
    fillRow(state, 39, [4, 5]);
    pilotOfIndex(state).active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.visibleTop };

    const dropped = soloTick(state, ['hardDrop']).state;
    expect(pilotOfIndex(dropped).stats.lines).toBe(1);
  });

  it('clears immediately when the board runs without a clear delay', () => {
    const state = soloState(MARATHON, 11, undefined, undefined, 0);
    const spawned = advance(state, 1);
    fillRow(spawned, 39, [4, 5]);
    pilotOfIndex(spawned).active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.visibleTop };

    const dropped = soloTick(spawned, ['hardDrop']).state;

    expect(dropped.clearDelay).toBe(0);
    expect(cellValue(dropped, 0, 39)).toBe(0);
    expect(active(dropped)).not.toBeNull();
  });

  it('resets the combo when a piece locks without clearing', () => {
    const state = started(5);
    state.stats.combo = 3;
    expect(soloTick(state, ['hardDrop']).state.stats.combo).toBe(-1);
  });
});

describe('settling a piece', () => {
  /** Ticks until the piece locks, acting once every so many ticks along the way. */
  function ticksToLock(actions: InputAction[] = [], every = 1, type: PieceType = 'T', level = 1): number {
    const state = soloTick(soloState(MARATHON, 1)).state;
    state.stats.level = level;
    pilotOfIndex(state).active = {
      type,
      rotation: 0,
      x: 4,
      y: STANDARD_BOARD.height - 2,
    };

    let current = state;
    let ticks = 0;
    while (current.stats.piecesPlaced === 0 && ticks < 20000) {
      current = soloTick(current, ticks % every === every - 1 ? actions : []).state;
      ticks++;
    }
    return ticks;
  }

  it('locks a lock delay after settling, when left alone', () => {
    expect(ticksToLock()).toBe(LOCK_DELAY_TICKS);
  });

  it.each([1, 30])('rotating on the floor does not extend the landing timer at level %s', (level) => {
    expect(ticksToLock(['rotateCw'], 1, 'O', level)).toBe(LOCK_DELAY_TICKS);
  });

  it.each([1, 30])('sliding on the floor does not extend the landing timer at level %s', (level) => {
    expect(ticksToLock(['moveLeft'], 1, 'O', level)).toBe(LOCK_DELAY_TICKS);
  });

  it('keeps falling at the same rate while moving and rotating', () => {
    let idle = started(1);
    let moving = idle;
    for (let tick = 0; tick < 120; tick++) {
      idle = soloTick(idle).state;
      moving = soloTick(moving, [tick % 2 ? 'moveLeft' : 'moveRight', 'rotateCw']).state;
      expect(active(moving)!.y).toBe(active(idle)!.y);
      expect(pilotOfIndex(moving).gravityAccum).toBe(pilotOfIndex(idle).gravityAccum);
    }
  });

  it('cannot be held off the floor by rotating on a rhythm', () => {
    /*
     * Rotating floor kicks the piece up a row, which buys a whole gravity interval and is
     * no lock reset at all. Timed to land just before each lock this held a piece for eight
     * seconds, and mashing was far weaker than waiting, which is the wrong way round.
     */
    for (const every of [1, 15, 29, 45]) {
      expect(ticksToLock(['rotateCw'], every), `every ${every}`).toBeLessThanOrEqual(
        LOCK_DELAY_TICKS + gravityTicks(1),
      );
    }
  });

  it('does not allow floor kicks to extend the landing timer at level 30', () => {
    for (const every of [1, 15, 29]) {
      expect(ticksToLock(['rotateCw'], every, 'T', 30)).toBe(LOCK_DELAY_TICKS);
    }
  });

  it.each([30, 10000])('handles gravity, soft drop and Haste safely at level %s', (level) => {
    let state = started(1);
    state.stats.level = level;
    state = applyHaste(state, 4);
    state = soloTick(state, ['softDropStart']).state;
    state = soloTick(state, ['softDropStop']).state;
    state = advance(state, LOCK_DELAY_TICKS);
    expect(state.status).toBe('playing');
    expect(state.stats.piecesPlaced).toBeGreaterThan(0);
    expect(Number.isFinite(pilotOfIndex(state).gravityAccum)).toBe(true);
  });

  it('applies extra Haste gravity above level 20', () => {
    const state = started(1);
    state.stats.level = 30;
    pilotOfIndex(state).gravityAccum = gravityTicks(30) / 2;
    const hasted = applyHaste(state, 4);
    expect(pilotOfIndex(hasted).gravityAccum).toBeCloseTo(
      gravityTicks(30 + HASTE_LEVELS) / 2, 12,
    );
    expect(pilotOfIndex(hasted).gravityAccum).toBeLessThan(pilotOfIndex(state).gravityAccum);
  });

  it('restarts the landing clock when the piece falls off a ledge to a new lowest row', () => {
    let state = started(1);
    const pilot = pilotOfIndex(state);
    pilot.active = { type: 'O', rotation: 0, x: 3, y: 23 };
    pilot.lowestRow = bottomRow(pilot.active);
    state.grid.cells[cellIndex(STANDARD_BOARD, 4, 25)] = 1;
    state = advance(state, LOCK_DELAY_TICKS - 1);
    expect(pilotOfIndex(state).lockTimer).toBe(LOCK_DELAY_TICKS - 1);

    state = soloTick(state, ['moveRight']).state;
    expect(pilotOfIndex(state).grounded).toBe(false);
    expect(state.stats.piecesPlaced).toBe(0);

    let ticks = 0;
    while (!pilotOfIndex(state).grounded && ticks++ < 1200) {
      state = soloTick(state).state;
      expect(state.stats.piecesPlaced).toBe(0);
    }
    expect(pilotOfIndex(state).lockTimer).toBe(1);
    expect(pilotOfIndex(state).lowestRow).toBe(STANDARD_BOARD.height - 1);

    // The landing below the ledge gets the whole allowance again.
    let grounded = 1;
    while (state.stats.piecesPlaced === 0 && grounded < 1200) {
      state = soloTick(state).state;
      grounded++;
    }
    expect(grounded).toBe(LOCK_DELAY_TICKS);
  });

  it('restarts the landing clock when a rotation lowers the piece into a gap', () => {
    const state = started(1);
    const pilot = pilotOfIndex(state);
    const floor = STANDARD_BOARD.height - 1;
    pilot.active = { type: 'I', rotation: 0, x: 3, y: floor - 3 };
    pilot.lowestRow = floor - 2;
    pilot.grounded = true;
    pilot.lockTimer = 20;
    for (const column of [3, 4, 6]) state.grid.cells[cellIndex(STANDARD_BOARD, column, floor - 1)] = 1;

    const result = soloTick(state, ['rotateCw']).state;
    expect(active(result)!.rotation).toBe(1);
    expect(pilotOfIndex(result).lowestRow).toBe(floor);
    expect(pilotOfIndex(result).lockTimer).toBe(1);
    expect(pilotOfIndex(state).lockTimer).toBe(20);
  });

  it('leaves a piece that is still falling alone, however long the drop takes', () => {
    let state = soloTick(soloState(MARATHON, 1)).state;
    for (let i = 0; i < LOCK_DELAY_TICKS * 8; i++) state = soloTick(state).state;

    // Well past the settling allowance, but it has never touched anything.
    expect(state.stats.piecesPlaced).toBe(0);
    expect(active(state)).not.toBeNull();
  });
});

describe('end conditions', () => {
  it('ends the game when a piece cannot spawn', () => {
    const state = soloState(MARATHON, 2);
    // A piece spawns onto the top visible row, so blocking that row is what ends a game.
    for (let y = STANDARD_BOARD.visibleTop; y < STANDARD_BOARD.visibleTop + 3; y++) {
      fillRow(state, y);
    }
    const { state: ended, events } = soloTick(state);

    expect(ended.status).toBe('gameOver');
    expect(ended.endReason).toBe('blockOut');
    expect(events.some((e) => e.kind === 'gameOver')).toBe(true);
  });

  it('keeps playing while the top visible row is still clear', () => {
    const state = soloState(MARATHON, 2);
    for (let y = STANDARD_BOARD.visibleTop + 1; y < STANDARD_BOARD.height; y++) {
      fillRow(state, y);
    }

    // The complaint this addresses: a stack one row short of the ceiling ended the run.
    expect(soloTick(state).state.status).toBe('playing');
  });

  it('stops advancing once the game is over', () => {
    const ended = topOut(soloState(MARATHON, 2));
    const after = soloTick(ended, ['hardDrop']);

    expect(after.state).toBe(ended);
    expect(after.events).toHaveLength(0);
  });

  it('ends sprint once the line goal is reached', () => {
    const state = soloState(SPRINT, 9);
    state.stats.lines = 40;
    expect(soloTick(state).state.endReason).toBe('goalReached');
  });

  it('ends ultra when the time limit elapses', () => {
    const state = soloState(new UltraMode(5 / 60), 9);
    expect(advance(state, 4).status).toBe('playing');
    expect(advance(state, 5).endReason).toBe('timeUp');
  });

  it('plays the full Blitz minute and freezes the board at the deadline', () => {
    const before = advance(soloState(createGameMode('blitz'), 9), 3_599);
    expect(before.status).toBe('playing');
    expect(before.stats.elapsedTicks).toBe(3_599);
    const { state, events } = soloTick(before);
    expect(state.endReason).toBe('timeUp');
    expect(state.stats.elapsedTicks).toBe(3_600);
    expect(events.filter((event) => event.kind === 'gameOver')).toHaveLength(1);
    expect(soloTick(state, ['hardDrop']).state).toEqual(state);
  });
});

describe('race milestones', () => {
  /** Twelve ticks long, so the marks land on ticks six and nine. */
  const SHORT_ULTRA = new UltraMode(12 / 60);

  function milestones(events: readonly { kind: string }[]): string[] {
    return events.filter((event) => event.kind === 'milestone').map((event) => event.kind);
  }

  it('calls the ultra clock as it passes each mark, once', () => {
    let state = soloState(SHORT_ULTRA, 9);
    const called: string[] = [];

    for (let tick = 1; tick <= 11; tick++) {
      const result = soloTick(state);
      state = result.state;
      for (const event of result.events) {
        if (event.kind === 'milestone') called.push(`${tick}:${event.milestone}`);
      }
    }

    expect(called).toEqual(['6:half', '9:final']);
  });

  it('calls the sprint mark on the tick the clear resolves', () => {
    const state = soloState(SPRINT, 4);
    state.stats.lines = 19;
    fillRow(state, 39, [4, 5]);
    pilotOfIndex(state).active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.height - 2 };

    const result = soloTick(state, ['hardDrop']);
    const cue = result.events.find((event) => event.kind === 'milestone');

    expect(result.state.tick).toBe(1);
    expect(result.state.clearDelay).toBe(0);
    expect(result.state.pendingClearRows).toEqual([]);
    expect(result.state.stats.lines).toBe(20);
    expect(cue).toEqual({ kind: 'milestone', playerId: null, milestone: 'half', progress: 0.5 });
  });

  it('says nothing in an open-ended mode', () => {
    let state = soloState(MARATHON, 4);
    state.stats.lines = 19;

    for (let tick = 0; tick < 30; tick++) {
      const result = soloTick(state);
      state = result.state;
      expect(milestones(result.events)).toEqual([]);
    }
  });
});

describe('progression', () => {
  it.each([9, 199, 209, 9_999])('raises the level after %i lines and scores at the prior level', (lines) => {
    const state = started(4);
    const level = 1 + Math.floor(lines / 10);

    fillRow(state, 39, [4, 5]);
    pilotOfIndex(state).active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.height - 2 };
    pilotOfIndex(state).spawnDropRows = 0;
    state.stats.lines = lines;
    state.stats.level = level;

    const { state: cleared, events } = soloTick(state, ['hardDrop']);
    expect(cleared.stats.lines).toBe(lines + 1);
    expect(cleared.stats.level).toBe(level + 1);
    expect(cleared.stats.score).toBe(100 * level);
    expect(pilotOfIndex(cleared).stats.score).toBe(cleared.stats.score);
    expect(events).toContainEqual({ kind: 'levelUp', playerId: null, level: level + 1 });
    expect(cleared.status).toBe('playing');
  });
});

describe('input handling', () => {
  it('moves the piece horizontally', () => {
    const start = started(6);
    const x = active(start)!.x;

    expect(active(soloTick(start, ['moveLeft']).state)?.x).toBe(x - 1);
    expect(active(soloTick(start, ['moveRight']).state)?.x).toBe(x + 1);
  });

  it('rotates the piece', () => {
    const start = started(8);
    const rotated = soloTick(start, ['rotateCw']).state;
    expect(active(rotated)?.rotation).toBe(1);
  });

  it('steps the piece down one cell at a time', () => {
    const start = started(6);
    const y = active(start)!.y;

    const stepped = soloTick(start, ['moveDown']).state;
    expect(active(stepped)!.y).toBe(y + 1);
    expect(stepped.stats.score).toBe(start.stats.score + 1);
  });

  it('refuses to step down into the floor and never scores for it', () => {
    const steps: InputAction[] = Array.from({ length: 30 }, () => 'moveDown');
    const floored = soloTick(started(6), steps).state;
    const y = active(floored)!.y;
    const before = floored.stats.score;

    // Further steps at the bottom must neither move the piece nor pay out.
    const pressed = soloTick(floored, ['moveDown', 'moveDown']).state;
    expect(active(pressed)!.y).toBe(y);
    expect(pressed.stats.score).toBe(before);
  });

  it('accelerates the piece while soft dropping', () => {
    const start = started(10);
    const spawnY = active(start)!.y;
    const dropped = advance(soloTick(start, ['softDropStart']).state, 10);
    expect(active(dropped)!.y).toBeGreaterThan(spawnY + 1);
  });

  it('ignores input after the game ends', () => {
    const ended = topOut(soloState(MARATHON, 2));
    expect(soloTick(ended, ['moveLeft', 'rotateCw', 'hardDrop']).state.status).toBe('gameOver');
  });

  it('ignores input addressed to a pilot that is not on the board', () => {
    const start = started(6);
    const x = active(start)!.x;
    const result = tickBoard(start, [{ playerId: 'nobody', actions: ['moveLeft'] }]);
    expect(active(result.state)?.x).toBe(x);
  });

  it('handles every declared action without throwing', () => {
    const actions: InputAction[] = [
      'moveLeft',
      'moveRight',
      'rotateCw',
      'rotateCcw',
      'rotateFlip',
      'softDropStart',
      'softDropStop',
      'hardDrop',
      'hold',
    ];
    let state = started(13);
    for (const action of actions) state = soloTick(state, [action]).state;
    expect(state.status).toBe('playing');
  });
});

describe('stable rotation gameplay', () => {
  function stableStart(type: PieceType): BoardState {
    const state = started(8);
    const pilot = pilotOfIndex(state);
    pilot.config = { ...pilot.config, rotationMode: 'stable' };
    pilot.active = { type, rotation: 0, x: 3, y: 24 };
    return state;
  }

  function occupied(state: BoardState, ghost = false): number[] {
    const piece = active(state)!;
    return absoluteCells(piece.type, piece.rotation, piece.x, ghost ? pilotOfIndex(state).ghostY : piece.y)
      .map((cell) => cellIndex(state.grid.dimensions, cell.x, cell.y)).sort((left, right) => left - right);
  }

  it.each(['S', 'Z', 'I'] as const)('keeps %s shapes and ghost landings aligned', (type) => {
    for (const action of ['rotateCw', 'rotateCcw'] as const) {
      const start = stableStart(type);
      const first = soloTick(start, [action]);
      const third = soloTick(start, [action, action, action]);
      expect(occupied(first.state)).toEqual(occupied(third.state));
      expect(occupied(first.state, true)).toEqual(occupied(third.state, true));
      expect(first.events).toContainEqual({ kind: 'rotate', playerId: SOLO, kicked: false });
      expect(third.events.filter((event) => event.kind === 'rotate' && event.kicked)).toEqual([]);
      const returned = soloTick(start, [action, action, action, action]).state;
      expect(active(returned)).toEqual(active(start));
      const dropped = soloTick(third.state, ['hardDrop']).state;
      for (const index of occupied(third.state, true)) expect(dropped.grid.cells[index]).not.toBe(0);
      expect(dropped.stats.piecesPlaced).toBe(1);
    }
  });

  it.each(['S', 'Z', 'I'] as const)('keeps %s flips still and preserves horizontal input', (type) => {
    const start = stableStart(type);
    const flipped = soloTick(start, ['rotateFlip']).state;
    expect(occupied(flipped)).toEqual(occupied(start));
    const moved = soloTick(start, ['rotateCw', 'moveRight', 'rotateCw', 'rotateCw']).state;
    const vertical = soloTick(start, ['rotateCw']).state;
    expect(occupied(moved)).toEqual(occupied(vertical).map((index) => index + 1));
  });

  it.each(['S', 'Z', 'I'] as const)('still wall-kicks %s into a legal placement', (type) => {
    const start = stableStart(type);
    pilotOfIndex(start).active = { type, rotation: 1, x: type === 'I' ? -2 : -1, y: 24 };
    const result = soloTick(start, ['rotateCcw']);
    const piece = active(result.state)!;
    expect(piece.rotation).toBe(0);
    expect(piece.x).toBe(0);
    expect(result.events).toContainEqual({ kind: 'rotate', playerId: SOLO, kicked: true });
    expect(collides(result.state.grid, type, piece.rotation, piece.x, piece.y)).toBe(false);
  });

  it.each(['S', 'Z', 'I'] as const)('floor-kicks %s without renewing lock delay', (type) => {
    const start = stableStart(type);
    const pilot = pilotOfIndex(start);
    pilot.active!.y = STANDARD_BOARD.height - 2;
    pilot.lowestRow = bottomRow(pilot.active!);
    pilot.grounded = true;
    pilot.lockTimer = 10;
    const result = soloTick(start, ['rotateCw']);
    expect(active(result.state)!.rotation).toBe(1);
    expect(result.events).toContainEqual({ kind: 'rotate', playerId: SOLO, kicked: true });
    expect(pilotOfIndex(result.state).lockTimer).toBe(11);
    expect(Math.max(...absoluteCells(type, 1, active(result.state)!.x, active(result.state)!.y)
      .map((cell) => cell.y))).toBe(STANDARD_BOARD.height - 1);
  });

  it('refuses a turn when every kick collides', () => {
    const start = stableStart('I');
    pilotOfIndex(start).active = { type: 'I', rotation: 1, x: 2, y: 25 };
    for (let row = 24; row <= 30; row++) fillRow(start, row, [4]);
    const result = soloTick(start, ['rotateCw']);
    expect(active(result.state)).toEqual(active(start));
    expect(result.events.some((event) => event.kind === 'rotate')).toBe(false);
  });

  it('leaves the standard Z offset available by default', () => {
    const start = started(8);
    pilotOfIndex(start).active = { type: 'Z', rotation: 0, x: 3, y: 24 };
    const first = soloTick(start, ['rotateCw']).state;
    const third = soloTick(start, ['rotateCw', 'rotateCw', 'rotateCw']).state;
    expect(occupied(first).map((index) => index - 1)).toEqual(occupied(third));
    expect(active(first)!.x).toBe(active(third)!.x);
  });
});

describe('projected Tilt placement', () => {
  function footprint(state: BoardState): string[] {
    const piece = active(state)!;
    return absoluteCells(piece.type, piece.rotation, piece.x, piece.y, piece.projectedOrientation)
      .map((cell) => `${cell.x},${cell.y}`).sort();
  }

  function columns(state: BoardState): number[] {
    return [...new Set(footprint(state).map((cell) => Number(cell.split(',')[0])))].sort((a, b) => a - b);
  }

  it.each(PIECE_TYPES)('keeps a projected %s in its columns and returns it home after four Tilts', (type) => {
    for (const turn of [[], ['rotateCw'], ['rotateFlip'], ['rotateCcw']] as InputAction[][]) {
      const base = started(8);
      pilotOfIndex(base).active = { type, rotation: 0, x: 3, y: 24, projectedOrientation: 0 };
      const start = soloTick(base, turn).state;
      let state = start;
      for (let index = 0; index < 4; index++) {
        state = soloTick(state, ['tilt']).state;
        expect(columns(state)).toEqual(columns(start));
      }
      expect(footprint(soloTick(start, ['tilt', 'tilt', 'tilt', 'tilt']).state))
        .toEqual(footprint(soloTick(start).state));
    }
  });
});

describe('event attribution', () => {
  it('names the pilot on piece events and leaves board events unattributed', () => {
    const { events } = soloTick(started(6), ['moveLeft']);
    const move = events.find((event) => event.kind === 'move');
    expect(move?.playerId).toBe(SOLO);
  });

  it('reports level ups without a player', () => {
    const state = started(4);
    fillRow(state, 39, [4, 5]);
    pilotOfIndex(state).active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.visibleTop };
    state.stats.lines = 9;

    const { events } = soloTick(state, ['hardDrop']);
    expect(events.find((event) => event.kind === 'levelUp')?.playerId).toBeNull();
  });
});

describe('wide boards', () => {
  it('needs the full width to clear a row', () => {
    const state = soloState(MARATHON, 3, undefined, { ...STANDARD_BOARD, width: 20 });
    const spawned = advance(state, 1);
    for (let x = 0; x < 20; x++) {
      if (x !== 4 && x !== 5) spawned.grid.cells[cellIndex(spawned.grid.dimensions, x, 39)] = 1;
    }
    pilotOfIndex(spawned).active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.visibleTop };

    expect(soloTick(spawned, ['hardDrop']).state.stats.lines).toBe(1);
  });
});

/**
 * These counters exist so a run can be read back afterwards. Nothing in the engine consumes
 * them, so what matters is that every kind of clear lands in exactly one bucket.
 */
describe('what a run is made of', () => {
  /** No clear delay, so a second clear can be set up on the very next tick. */
  function instant(seed: number): BoardState {
    return advance(soloState(MARATHON, seed, undefined, undefined, 0), 1);
  }

  /** Fills the floor four deep with a one-column gap, ready for a standing I. */
  function wellForFourLines(state: BoardState): void {
    for (let y = 36; y <= 39; y++) fillRow(state, y, [0]);
  }

  /** A standing I drops into the gap. Rotation 1 puts the bar at column x + 2. */
  function dropStandingI(state: BoardState): BoardState {
    pilotOfIndex(state).active = { type: 'I', rotation: 1, x: -2, y: STANDARD_BOARD.visibleTop };
    return soloTick(state, ['hardDrop']).state;
  }

  it('files a single under singles and nothing else', () => {
    const state = instant(11);
    fillRow(state, 39, [4, 5]);
    pilotOfIndex(state).active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.visibleTop };

    const dropped = soloTick(state, ['hardDrop']).state;

    expect(dropped.stats.singles).toBe(1);
    expect(dropped.stats.doubles).toBe(0);
    expect(dropped.stats.fourLineClears).toBe(0);
    expect(dropped.stats.tSpins).toBe(0);
  });

  it('files four rows at once under four-line clears', () => {
    const state = instant(12);
    wellForFourLines(state);

    const dropped = dropStandingI(state);

    expect(dropped.stats.fourLineClears).toBe(1);
    expect(dropped.stats.singles).toBe(0);
    expect(dropped.stats.lines).toBe(4);
  });

  it('counts emptying the well as a perfect clear', () => {
    const state = instant(13);
    wellForFourLines(state);

    expect(dropStandingI(state).stats.perfectClears).toBe(1);
  });

  it('counts consecutive four-line clears as one back to back run', () => {
    const first = instant(14);
    wellForFourLines(first);
    const after = dropStandingI(first);
    expect(after.stats.backToBackChain).toBe(1);

    wellForFourLines(after);
    const second = dropStandingI(after);

    expect(second.stats.fourLineClears).toBe(2);
    expect(second.stats.backToBackChain).toBe(2);
    expect(second.stats.maxBackToBack).toBe(2);
  });

  it('remembers the best run after a plain clear breaks it', () => {
    const first = instant(15);
    wellForFourLines(first);
    const after = dropStandingI(first);

    // A single is not difficult, so it ends the run without erasing what it reached.
    fillRow(after, 39, [4, 5]);
    pilotOfIndex(after).active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.visibleTop };
    const broken = soloTick(after, ['hardDrop']).state;

    expect(broken.stats.backToBackChain).toBe(0);
    expect(broken.stats.maxBackToBack).toBe(1);
  });

  it('remembers the best combo after the chain is dropped', () => {
    const state = instant(16);
    fillRow(state, 39, [4, 5]);
    pilotOfIndex(state).active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.visibleTop };
    const first = soloTick(state, ['hardDrop']).state;

    fillRow(first, 39, [4, 5]);
    pilotOfIndex(first).active = { type: 'O', rotation: 0, x: 3, y: STANDARD_BOARD.visibleTop };
    const second = soloTick(first, ['hardDrop']).state;
    expect(second.stats.maxCombo).toBe(1);

    // Locking without clearing resets the live combo; the best reached stands.
    const dropped = soloTick(second, ['hardDrop']).state;
    expect(dropped.stats.combo).toBe(-1);
    expect(dropped.stats.maxCombo).toBe(1);
  });

  it('counts a T-spin double under both the total and its own name', () => {
    const state = instant(17);
    fillRow(state, 38, [3, 4, 5]);
    fillRow(state, 39, [4]);
    // One cell overhanging the slot, which is the third blocked corner a spin needs.
    state.grid.cells[cellIndex(state.grid.dimensions, 3, 37)] = 1;

    const pilot = pilotOfIndex(state);
    pilot.active = { type: 'T', rotation: 2, x: 3, y: 37 };
    // It is already resting in the slot, so the drop is zero cells and the spin stands.
    pilot.rotatedLast = true;

    const dropped = soloTick(state, ['hardDrop']).state;

    expect(dropped.stats.lines).toBe(2);
    expect(dropped.stats.tSpins).toBe(1);
    expect(dropped.stats.tSpinDoubles).toBe(1);
    // A spin is never also a plain double.
    expect(dropped.stats.doubles).toBe(0);
  });

  it('counts holding a piece, once per piece', () => {
    const state = instant(18);

    const held = soloTick(state, ['hold']).state;
    expect(held.stats.holds).toBe(1);

    // Hold is locked until the next piece locks, so asking again changes nothing.
    expect(soloTick(held, ['hold']).state.stats.holds).toBe(1);
  });
});
