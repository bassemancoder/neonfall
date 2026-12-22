import { describe, expect, it } from 'vitest';
import type { InputAction } from './actions';
import {
  advanceArchitect, architectExpired, architectRemainingTicks, architectSnapshot, architectSurface,
  BLUEPRINT_IDS, BLUEPRINTS, blueprintSpeedBonus, createArchitectState, expireArchitect, EXPIRY_PENALTY,
  nextBlueprint, type ArchitectPlacement, type ArchitectState, type BlueprintId,
} from './architect';
import { createGrid, lockCells, packCell, type Grid } from './board';
import { EXTENDED_BOARD, STANDARD_BOARD } from './constants';
import { advance, fillRow, pilotOfIndex, soloState, soloTick } from './__tests__/support';
import { createGameMode } from './modes';
import { bottomRow, tickBoard } from './reducer';
import { toBoardSnapshot } from './snapshot';
import { createBoardState, type BoardState } from './state';
import { LINE_CLEAR_DELAY_TICKS, LOCK_DELAY_TICKS } from './timing';

function board(): BoardState {
  const state = soloState(createGameMode('architect'), 42);
  state.architect = objectiveState();
  return state;
}

/** Select a known bag for mechanics tests; shuffled-deal tests use the real seeded initialization. */
function objectiveState(): ArchitectState {
  return { ...createArchitectState(42), current: 'foundation', remaining: BLUEPRINT_IDS.slice(1) };
}

function prepareClear(state: BoardState, lines: number, pilotIndex = 0): BoardState {
  state.grid.cells.fill(0);
  for (let y = 40 - lines; y < 40; y++) fillRow(state, y, [4]);
  const pilot = pilotOfIndex(state, pilotIndex);
  pilot.active = { type: 'I', rotation: 1, x: 2, y: 36 };
  pilot.lowestRow = bottomRow(pilot.active);
  pilot.spawnDropRows = 0;
  return state;
}

function placement(lines: number, overrides: Partial<ArchitectPlacement> = {}): ArchitectPlacement {
  return { lines, tSpin: 'none', perfectClear: false, settledGrid: createGrid(STANDARD_BOARD), ...overrides };
}

function finishingPlacement(id: BlueprintId): ArchitectPlacement {
  return placement(id === 'tower' || id === 'momentum' || id === 'cleanSlate' ? 4 : id === 'reinforcement' ? 2 : 1, {
    tSpin: id === 'twist' ? 'full' : 'none',
    perfectClear: id === 'cleanSlate',
  });
}

function gridWithHeights(heights: number[]): Grid {
  const grid = createGrid(STANDARD_BOARD);
  for (const [x, height] of heights.entries()) {
    // Only the top cell matters: holes must not change the surface definition.
    if (height > 0) grid.cells[(40 - height) * 10 + x] = 1;
  }
  return grid;
}

function prepareSpin(state: BoardState, kind: 'full' | 'mini', clear: boolean, pilotIndex = 0): BoardState {
  state.grid.cells.fill(0);
  if (clear) fillRow(state, 38, [3, 4, 5]);
  const width = state.grid.dimensions.width;
  state.grid.cells[37 * width + 3] = 1;
  state.grid.cells[39 * width + 3] = 1;
  state.grid.cells[(kind === 'full' ? 39 : 37) * width + 5] = 1;
  const pilot = pilotOfIndex(state, pilotIndex);
  pilot.active = { type: 'T', rotation: 2, x: 3, y: 37 };
  pilot.spawnDropRows = 0;
  pilot.rotatedLast = true;
  return state;
}

describe('Architect blueprints', () => {
  function sequence(seed: number, count: number, ticksPerCompletion = 1): BlueprintId[] {
    let state = createArchitectState(seed);
    const order: BlueprintId[] = [];
    for (let completed = 0; completed < count; completed++) {
      order.push(state.current);
      const before = structuredClone(state);
      const ready = { ...state, progress: BLUEPRINTS[state.current].target - 1 };
      const result = advanceArchitect(ready, finishingPlacement(state.current), (completed + 1) * ticksPerCompletion);
      expect(result.state.current).toBe(architectSnapshot(state, completed).next);
      expect(state).toEqual(before);
      expect(result.state.remaining.length).toBeGreaterThanOrEqual(1);
      expect(result.state.remaining.length).toBeLessThanOrEqual(10);
      state = result.state;
    }
    return order;
  }

  it.each([0, 1, 7, 42, 0xffffffff])('uses each blueprint exactly once per fresh bag for seed %s', (seed) => {
    const order = sequence(seed, 100);
    for (let start = 0; start < order.length; start += 10) {
      expect(order.slice(start, start + 10).sort()).toEqual([...BLUEPRINT_IDS].sort());
    }
    expect(new Set(Array.from({ length: 10 }, (_, index) => order.slice(index * 10, index * 10 + 10).join(','))).size)
      .toBeGreaterThan(1);
  });

  it.each([0, 7, 42])('keeps the full private objective stream independent of width, board index and pilot order for seed %s', (seed) => {
    const expected = createArchitectState(seed);
    for (const boardIndex of [0, 1, 3]) for (const dimensions of [STANDARD_BOARD, EXTENDED_BOARD]) {
      const state = createBoardState({
        mode: createGameMode('architect'), seed, boardIndex, dimensions, clearDelayTicks: 0,
        seats: [{ playerId: 'remote-p4' }, { playerId: 'remote-p1' }],
      });
      expect(state.architect).toEqual(expected);
      expect(state.architect).not.toBe(expected);
      expect(state.architect!.rng).not.toBe(expected.rng);
    }
  });

  describe('Architect shared wells and powers', () => {
    function shared(extended = false, garbageOnLock = false): BoardState {
      return createBoardState({
        mode: createGameMode('architect'), seed: 42,
        dimensions: extended ? EXTENDED_BOARD : STANDARD_BOARD,
        seats: [{ playerId: 'p3' }, { playerId: 'p1' }],
        clearDelayTicks: 0, garbageOnLock,
      });
    }

    it.each(BLUEPRINT_IDS.flatMap((current) => [false, true].flatMap((extended) =>
      [0, 1].map((finisher) => ({ current, extended, finisher })),
    )))('shares $current progress and credits pilot $finisher once on wide=$extended', ({ current, extended, finisher }) => {
      let state = shared(extended);
      state.architect = { ...state.architect!, current };
      const target = BLUEPRINTS[current].target;
      for (let placed = 1; placed <= target; placed++) {
        const actor = (finisher + target - placed) % 2;
        state = current === 'twist' ? prepareSpin(state, 'full', true, actor)
          : prepareClear(state, ['foundation', 'precision', 'rhythm'].includes(current) ? 1
            : current === 'reinforcement' || current === 'roofline' ? 2
              : current === 'lowProfile' ? 0 : 4, actor);
        const playerId = state.pilots[actor].playerId;
        const inputs = [{ playerId, actions: ['hardDrop', 'hardDrop'] as InputAction[] }];
        const before = structuredClone({ ...state, mode: undefined });
        const { architect: _architect, ...ordinary } = state;
        ordinary.mode = createGameMode('marathon');
        const normal = tickBoard(ordinary, inputs);
        const result = tickBoard(state, inputs);
        const reward = placed === target ? 500 + blueprintSpeedBonus(current, placed) : 0;
        expect(tickBoard(state, inputs)).toEqual(result);
        expect({ ...state, mode: undefined }).toEqual(before);
        expect(result.state.grid).toEqual(normal.state.grid);
        expect(result.state.bag).toEqual(normal.state.bag);
        expect(result.state.powerRng).toEqual(normal.state.powerRng);
        expect(result.state.garbageRng).toEqual(normal.state.garbageRng);
        expect(result.state.stats).toEqual({ ...normal.state.stats, score: normal.state.stats.score + reward });
        expect(result.state.pilots.map((pilot) => pilot.stats.score)).toEqual(
          normal.state.pilots.map((pilot, index) => pilot.stats.score + (index === actor ? reward : 0)),
        );
        expect(result.state.stats.score).toBe(result.state.pilots.reduce((sum, pilot) => sum + pilot.stats.score, 0));
        expect(result.state.clearDelay).toBe(0);
        expect(result.state.pendingClearRows).toEqual([]);
        expect(result.state.architect).toMatchObject({
          completed: placed === target ? 1 : 0, progress: placed === target ? 0 : placed,
        });
        expect(result.events.filter((event) => event.kind === 'blueprintComplete')).toEqual(reward === 0 ? [] : [
          { kind: 'blueprintComplete', playerId, blueprint: current, reward },
        ]);
        state = result.state;
      }
    });

    it('allows two separate pilots to finish successive goals on the same tick without reusing either placement', () => {
      const state = shared();
      state.architect = { ...state.architect!, current: 'foundation', progress: 5, remaining: ['roofline', 'tower'] };
      fillRow(state, 39, [0, 1, 2, 3]);
      fillRow(state, 38, [6, 7, 8, 9]);
      state.pilots[0].active = { type: 'I', rotation: 0, x: 0, y: 38 };
      state.pilots[1].active = { type: 'I', rotation: 0, x: 6, y: 37 };
      const inputs = state.pilots.map((pilot) => ({ playerId: pilot.playerId, actions: ['hardDrop', 'hardDrop'] as InputAction[] }));
      const before = structuredClone({ ...state, mode: undefined });
      const { architect: _architect, ...ordinary } = state;
      ordinary.mode = createGameMode('marathon');
      const normal = tickBoard(ordinary, inputs);
      const result = tickBoard(state, inputs);
      expect(result.events.filter((event) => event.kind === 'blueprintComplete')).toEqual([
        { kind: 'blueprintComplete', playerId: 'p3', blueprint: 'foundation', reward: 999 },
        { kind: 'blueprintComplete', playerId: 'p1', blueprint: 'roofline', reward: 1000 },
      ]);
      expect(result.state.architect).toMatchObject({ current: 'tower', completed: 2, progress: 0, activatedAtTick: 1 });
      expect(result.state.stats.piecesPlaced).toBe(2);
      expect(result.state.stats.lines).toBe(2);
      expect(result.state.stats.score - normal.state.stats.score).toBe(1999);
      expect(result.state.pilots.map((pilot, index) => pilot.stats.score - normal.state.pilots[index].stats.score)).toEqual([999, 1000]);
      expect(result.state.stats.score).toBe(result.state.pilots.reduce((sum, pilot) => sum + pilot.stats.score, 0));
      expect(result.state.grid.cells.every((cell) => cell === 0)).toBe(true);
      expect(tickBoard(state, inputs)).toEqual(result);
      expect({ ...state, mode: undefined }).toEqual(before);
    });

    it.each(['rhythm', 'momentum', 'lowProfile'] as const)('applies either partner’s %s reset rule to their shared streak', (current) => {
      let state = shared();
      state.architect = { ...state.architect!, current, progress: current === 'lowProfile' ? 2 : 1 };
      const before = structuredClone(state.architect);
      state = tickBoard(state, [{ playerId: 'p1', actions: ['hold', 'rotateCw', 'moveRight'] }]).state;
      expect(state.architect).toEqual(before);
      state = prepareClear(state, 0, 1);
      if (current === 'lowProfile') state.grid.cells[33 * 10 + 9] = 1;
      state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
      expect(state.architect).toMatchObject({ current, completed: 0, progress: current === 'momentum' ? 1 : 0 });
      if (current === 'momentum') {
        state = prepareClear(state, 1, 0);
        state = tickBoard(state, [{ playerId: 'p3', actions: ['hardDrop'] }]).state;
        expect(state.architect).toMatchObject({ current, completed: 0, progress: 0 });
      }
    });

    it.each([
      { current: 'roofline', height: 2, completed: 1 },
      { current: 'roofline', height: 3, completed: 0 },
      { current: 'roofline', height: 21, completed: 0 },
      { current: 'lowProfile', height: 6, completed: 1 },
      { current: 'lowProfile', height: 7, completed: 0 },
      { current: 'lowProfile', height: 21, completed: 0 },
    ] as const)('includes the twentieth column for $current at height $height', ({ current, height, completed }) => {
      const state = shared(true);
      state.architect = { ...state.architect!, current, progress: BLUEPRINTS[current].target - 1 };
      state.pilots[1].active = { type: 'O', rotation: 0, x: 0, y: 38 };
      state.grid.cells[(40 - height) * 20 + 19] = 1;
      const result = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]);
      expect(result.state.architect!.completed).toBe(completed);
      expect(result.state.architect!.progress).toBe(0);
    });

    it.each([false, true])('requires a real wide-well perfect clear including hidden rightmost occupancy=%s', (hidden) => {
      const state = prepareClear(shared(true), 4, 1);
      state.architect = { ...state.architect!, current: 'cleanSlate' };
      if (hidden) state.grid.cells[19 * 20 + 19] = 1;
      const result = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]);
      expect(result.state.architect!.completed).toBe(hidden ? 0 : 1);
      expect(result.events).toContainEqual(expect.objectContaining({ kind: 'lineClear', playerId: 'p1', perfectClear: !hidden }));
    });

    it.each(['foundation', 'tower', 'precision', 'reinforcement', 'roofline', 'cleanSlate'] as const)(
      'excludes Purge’s extra rows from %s and from normal perfect-clear classification', (current) => {
        const state = board();
        state.powers = true;
        state.architect = { ...state.architect!, current };
        state.charges = [{ slot: 1, power: 'purge', placementsLeft: 4, ownerId: 'p1' }];
        fillRow(state, 35, [0, 1, 2, 3]);
        state.grid.cells[35 * 10 + 4] = packCell(1, 1);
        for (let y = 36; y < 40; y++) fillRow(state, y, [9]);
        state.pilots[0].active = { type: 'I', rotation: 0, x: 0, y: 34 };
        const before = structuredClone({ ...state, mode: undefined });
        const result = soloTick(state, ['hardDrop']);
        expect(result.state.pendingClearRows).toEqual([]);
        expect(result.state.clearDelay).toBe(0);
        expect(result.state.grid.cells.every((cell) => cell === 0)).toBe(true);
        expect(pilotOfIndex(result.state).active).not.toBeNull();
        expect(result.state.stats.lines).toBe(1);
        expect(result.events).toContainEqual(expect.objectContaining({ kind: 'lineClear', rows: [35], perfectClear: false }));
        expect(result.state.architect).toMatchObject({
          current, progress: current === 'foundation' || current === 'precision' ? 1 : 0, completed: 0,
        });
        const settled = advance(result.state, 1);
        expect(settled.grid.cells.every((cell) => cell === 0)).toBe(true);
        expect(settled.architect).toEqual(result.state.architect);
        expect({ ...state, mode: undefined }).toEqual(before);
        expect(soloTick(state, ['hardDrop'])).toEqual(result);
      },
    );

    it('evaluates the accepted placement before incoming team garbage, then uses that stack on the next lock', () => {
      let state = shared(false, true);
      state.architect = { ...state.architect!, current: 'lowProfile', progress: 1 };
      state.garbageQueue = 6;
      state.pilots[0].active = { type: 'O', rotation: 0, x: 0, y: 38 };
      state = tickBoard(state, [{ playerId: 'p3', actions: ['hardDrop'] }]).state;
      expect(state.garbageQueue).toBe(0);
      expect(architectSurface(state.grid).maxHeight).toBe(8);
      expect(state.architect).toMatchObject({ current: 'lowProfile', progress: 2, completed: 0 });
      const waiting = tickBoard(state).state;
      expect(waiting.architect).toEqual(state.architect);
      state = tickBoard(waiting, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
      expect(state.architect).toMatchObject({ current: 'lowProfile', progress: 0, completed: 0 });
    });

    it('does not complete a newly flat roof from actual garbage arrival without an accepted placement', () => {
      const state = board();
      state.architect = { ...state.architect!, current: 'roofline' };
      state.garbageQueue = 1;
      const before = structuredClone({ ...state, mode: undefined });
      const received = soloTick(state);
      expect(received.state.garbageQueue).toBe(0);
      expect(architectSurface(received.state.grid)).toEqual({ minHeight: 0, maxHeight: 1 });
      expect(received.state.architect).toEqual(state.architect);
      expect(received.state.stats.piecesPlaced).toBe(0);
      expect(received.state.stats.score).toBe(0);
      expect(received.events.some((event) => event.kind === 'blueprintComplete')).toBe(false);
      expect({ ...state, mode: undefined }).toEqual(before);
    });

    it.each([0, 1])('keeps pilot %s completion before garbage top-out, but awards nothing after early lock-out', (actor) => {
      const state = shared(false, true);
      state.architect = { ...state.architect!, current: 'roofline' };
      state.garbageQueue = 41;
      const pilot = state.pilots[actor];
      pilot.active = { type: 'O', rotation: 0, x: 0, y: 38 };
      const completed = tickBoard(state, [
        { playerId: pilot.playerId, actions: ['hardDrop'] },
        { playerId: state.pilots[1 - actor].playerId, actions: ['hardDrop'] },
      ]);
      expect(completed.state.endReason).toBe('blockOut');
      expect(completed.state.stats.piecesPlaced).toBe(1);
      expect(completed.state.architect).toMatchObject({ completed: 1, lastCompletion: { blueprint: 'roofline', reward: 999 } });
      expect(completed.events.filter((event) => event.kind === 'blueprintComplete')).toEqual([
        { kind: 'blueprintComplete', playerId: pilot.playerId, blueprint: 'roofline', reward: 999 },
      ]);
      expect(tickBoard(completed.state).state).toBe(completed.state);

      state.garbageQueue = 0;
      pilot.active = { type: 'O', rotation: 0, x: 3, y: 16 };
      fillRow(state, 18);
      const rejected = tickBoard(state, [{ playerId: pilot.playerId, actions: ['hardDrop'] }]);
      expect(rejected.state.endReason).toBe('lockOut');
      expect(rejected.state.architect).toEqual(state.architect);
      expect(rejected.events.some((event) => event.kind === 'blueprintComplete')).toBe(false);
    });
  });

  it('reproduces the entire shuffle from the seed regardless of completion timing', () => {
    const fast = sequence(42, 50);
    expect(sequence(42, 50)).toEqual(fast);
    expect(sequence(42, 50, 20000)).toEqual(fast);
    expect(fast.slice(0, 10)).toEqual([
      'roofline', 'rhythm', 'momentum', 'twist', 'reinforcement',
      'precision', 'tower', 'lowProfile', 'foundation', 'cleanSlate',
    ]);
    expect(sequence(43, 50)).not.toEqual(fast);
    const starts = Array.from({ length: 100 }, (_, seed) => createArchitectState(seed).current);
    expect([...new Set(starts)].sort()).toEqual([...BLUEPRINT_IDS].sort());
  });

  it('allows an occasional repeat across a bag boundary instead of biasing the next shuffle', () => {
    const repeated = sequence(34, 20);
    expect(repeated.slice(9, 11)).toEqual(['lowProfile', 'lowProfile']);
    const sequences = [...Array.from({ length: 32 }, (_, seed) => sequence(seed, 20)), repeated];
    for (const order of sequences) {
      for (let index = 1; index < 20; index++) {
        if (index !== 10) expect(order[index]).not.toBe(order[index - 1]);
      }
    }
  });

  it('keeps the boundary preview stable and starts repeated objectives with fresh progress', () => {
    let state = createArchitectState(34);
    for (let tick = 1; tick <= 9; tick++) {
      state = advanceArchitect({ ...state, progress: BLUEPRINTS[state.current].target - 1 }, finishingPlacement(state.current), tick).state;
    }
    expect(state).toMatchObject({ current: 'lowProfile', completed: 9, progress: 0 });
    expect(nextBlueprint(state)).toBe('lowProfile');
    const before = structuredClone(state);
    for (const tick of [9, 100, 10000]) expect(architectSnapshot(state, tick).next).toBe('lowProfile');
    expect(state).toEqual(before);
    const completed = advanceArchitect({ ...state, progress: 2 }, finishingPlacement('lowProfile'), 100);
    expect(completed.reward).toBeGreaterThan(500);
    expect(completed.state).toMatchObject({ current: 'lowProfile', progress: 0, completed: 10, activatedAtTick: 100 });
    const firstNewPlacement = advanceArchitect(completed.state, finishingPlacement('lowProfile'), 101);
    expect(firstNewPlacement.reward).toBe(0);
    expect(firstNewPlacement.state).toMatchObject({ current: 'lowProfile', progress: 1, completed: 10 });
  });

  it.each([
    ['foundation', 3600], ['tower', 5400], ['precision', 3600], ['twist', 7200],
    ['reinforcement', 4500], ['roofline', 3600], ['rhythm', 2700], ['momentum', 7200],
    ['lowProfile', 2700], ['cleanSlate', 10800],
  ] as const)('uses exact integer bonuses for %s and preserves its base indefinitely', (id, window) => {
    expect(BLUEPRINTS[id]).toMatchObject({ baseReward: 500, maxSpeedBonus: 500, windowTicks: window });
    for (const [ticks, expected] of [
      [0, 500], [1, 499], [window / 4, 375], [window / 2, 250], [window * 3 / 4, 125],
      [window - 8, Math.floor(4000 / window)], [window - 1, 0], [window, 0],
      [window + 1, 0], [window * 100, 0],
    ]) {
      expect(blueprintSpeedBonus(id, ticks)).toBe(expected);
      const initial = { ...objectiveState(), current: id, progress: BLUEPRINTS[id].target - 1 };
      const result = advanceArchitect(initial, finishingPlacement(id), ticks);
      expect(result.reward).toBe(500 + expected);
    }
    expect(Object.isFrozen(BLUEPRINTS)).toBe(true);
    expect(Object.isFrozen(BLUEPRINTS[id])).toBe(true);
  });

  it('deals each objective once per shuffled bag with fresh progress and one finish per placement', () => {
    expect(BLUEPRINT_IDS).toEqual([
      'foundation', 'tower', 'precision', 'twist', 'reinforcement',
      'roofline', 'rhythm', 'momentum', 'lowProfile', 'cleanSlate',
    ]);
    expect(Object.isFrozen(BLUEPRINT_IDS)).toBe(true);
    let state = createArchitectState(42);
    let tick = 0;
    for (let cycle = 0; cycle < 3; cycle++) {
      const bag: BlueprintId[] = [];
      for (let index = 0; index < 10; index++) {
        const id = state.current;
        bag.push(id);
        const completed = cycle * 10 + index;
        expect(state).toMatchObject({ current: id, progress: 0, completed });
        for (let count = 1; count <= BLUEPRINTS[id].target; count++) {
          const before = structuredClone(state);
          const preview = nextBlueprint(state);
          const input = finishingPlacement(id);
          const result = advanceArchitect(state, input, ++tick);
          expect(state).toEqual(before);
          expect(advanceArchitect(state, input, tick)).toEqual(result);
          state = result.state;
          if (count < BLUEPRINTS[id].target) {
            expect(result.reward).toBe(0);
            expect(state).toMatchObject({ current: id, progress: count, completed });
          } else {
            expect(result.reward).toBeGreaterThan(500);
            expect(state).toMatchObject({
              current: preview, progress: 0, completed: completed + 1,
              activatedAtTick: tick, lastCompletion: { blueprint: id, tick, reward: result.reward },
            });
          }
        }
      }
      expect([...bag].sort()).toEqual([...BLUEPRINT_IDS].sort());
    }
  });

  it('does not expire or drain score when the bonus reaches zero', () => {
    const state = { ...objectiveState(), progress: 2 };
    for (const tick of [3600, 4500, 216000]) {
      expect(architectSnapshot(state, tick)).toMatchObject({
        current: 'foundation', next: 'tower', progress: 2, speedBonus: 0, baseReward: 500, completed: 0,
      });
      expect(advanceArchitect(state, placement(0), tick)).toEqual({ state, reward: 0 });
      expect(advanceArchitect(state, placement(4), tick).reward).toBe(500);
    }
  });

  it('measures the next blueprint from its own activation, not match start or the previous bonus window', () => {
    const foundation = { ...objectiveState(), progress: 5 };
    const activated = advanceArchitect(foundation, placement(1), 10000).state;
    expect(architectSnapshot(activated, 10000).speedBonus).toBe(500);
    const first = advanceArchitect(activated, placement(3), 11000);
    expect(first.reward).toBe(0);
    const second = advanceArchitect(first.state, placement(4), 12700);
    expect(second.reward).toBe(750);
    expect(second.state).toMatchObject({
      current: 'precision', activatedAtTick: 12700, completed: 2, progress: 0,
      lastCompletion: { blueprint: 'tower', reward: 750, tick: 12700 },
    });
  });
});

describe('Architect objective conditions', () => {
  it.each([
    ['tower', [0, 1, 2, 3, 5], 4],
    ['precision', [0, 2, 3, 4], 1],
    ['reinforcement', [0, 1], 2],
  ] as const)('%s ignores nonqualifying clear sizes without losing accumulated counts', (id, ignored, qualifies) => {
    const state = { ...objectiveState(), current: id, progress: BLUEPRINTS[id].target - 1 };
    for (const lines of ignored) {
      expect(advanceArchitect(state, placement(lines), 100)).toEqual({ state, reward: 0 });
    }
    expect(advanceArchitect(state, placement(qualifies), 100).state.completed).toBe(1);
  });

  it.each(['none', 'mini', 'full'] as const)('Twist uses the existing %s spin classification and requires a clear', (tSpin) => {
    const state = { ...objectiveState(), current: 'twist' as const };
    for (const lines of [0, 1, 2, 3]) {
      const result = advanceArchitect(state, placement(lines, { tSpin }), 100);
      expect(result.state.completed).toBe(tSpin === 'full' && lines > 0 ? 1 : 0);
    }
  });

  it('keeps Momentum separate from a placement combo and resets only on an ordinary line clear', () => {
    const initial = { ...objectiveState(), current: 'momentum' as const };
    const first = advanceArchitect(initial, placement(4), 1).state;
    expect(first.progress).toBe(1);
    for (const tSpin of ['none', 'mini', 'full'] as const) {
      expect(advanceArchitect(first, placement(0, { tSpin }), 2)).toEqual({ state: first, reward: 0 });
    }
    for (const lines of [1, 2, 3]) {
      expect(advanceArchitect(first, placement(lines), 3).state).toMatchObject({ current: 'momentum', progress: 0, completed: 0 });
    }
    for (const input of [placement(4), placement(1, { tSpin: 'mini' }), placement(1, { tSpin: 'full' })]) {
      expect(advanceArchitect(first, input, 4).state).toMatchObject({ current: nextBlueprint(first), progress: 0, completed: 1 });
    }
  });

  it('requires a fresh positive perfect clear, not an empty board or a nonempty clearing board', () => {
    const state = { ...objectiveState(), current: 'cleanSlate' as const };
    expect(advanceArchitect(state, placement(0, { perfectClear: true }), 1)).toEqual({ state, reward: 0 });
    expect(advanceArchitect(state, placement(4), 2)).toEqual({ state, reward: 0 });
    expect(advanceArchitect(state, placement(4, { perfectClear: true }), 3).state).toMatchObject({
      current: nextBlueprint(state), progress: 0, completed: 1,
    });
  });

  it.each([
    { heights: Array<number>(10).fill(0), minimum: 0, maximum: 0, qualifies: true },
    { heights: Array<number>(10).fill(5), minimum: 5, maximum: 5, qualifies: true },
    { heights: [7, 5, 5, 5, 5, 5, 5, 5, 5, 5], minimum: 5, maximum: 7, qualifies: true },
    { heights: [8, 5, 5, 5, 5, 5, 5, 5, 5, 5], minimum: 5, maximum: 8, qualifies: false },
    { heights: [2, 2, 2, 0, 0, 0, 0, 0, 0, 0], minimum: 0, maximum: 2, qualifies: true },
    { heights: [3, 3, 3, 0, 0, 0, 0, 0, 0, 0], minimum: 0, maximum: 3, qualifies: false },
    { heights: [21, 18, 18, 18, 18, 18, 18, 18, 18, 18], minimum: 18, maximum: 21, qualifies: false },
  ])('Roofline checks every column including holes, empty columns and hidden rows: $heights', ({ heights, minimum, maximum, qualifies }) => {
    const grid = gridWithHeights(heights);
    const before = new Uint8Array(grid.cells);
    const state = { ...objectiveState(), current: 'roofline' as const };
    expect(architectSurface(grid)).toEqual({ minHeight: minimum, maxHeight: maximum });
    expect(advanceArchitect(state, placement(0, { settledGrid: grid }), 1).state.completed).toBe(Number(qualifies));
    expect(grid.cells).toEqual(before);
  });

  it.each([5, 6, 7, 21])('Low Profile tests height %s, with a three-placement streak and reset', (height) => {
    const initial = { ...objectiveState(), current: 'lowProfile' as const };
    const low = placement(0, { settledGrid: gridWithHeights([height]) });
    const first = advanceArchitect(initial, low, 1).state;
    const second = advanceArchitect(first, low, 2).state;
    expect(second).toMatchObject({ current: 'lowProfile', progress: height <= 6 ? 2 : 0, completed: 0 });
    const third = advanceArchitect(second, low, 3).state;
    expect(third.completed).toBe(height <= 6 ? 1 : 0);
    const streak = { ...initial, progress: 2 };
    const taller = placement(0, { settledGrid: gridWithHeights([7]) });
    expect(advanceArchitect(streak, taller, 4).state).toMatchObject({ current: 'lowProfile', progress: 0, completed: 0 });
  });
});

describe('Architect authoritative placements', () => {
  it('completes a whole shuffled bag through locks without editing objective progress', () => {
    let state = soloState(createGameMode('architect'), 42);
    const bag: BlueprintId[] = [];
    for (let index = 0; index < 10; index++) {
      const id = state.architect!.current;
      const preview = nextBlueprint(state.architect!);
      bag.push(id);
      expect(state.architect).toMatchObject({ current: id, progress: 0, completed: index });
      for (let placement = 1; placement <= BLUEPRINTS[id].target; placement++) {
        state = id === 'twist' ? prepareSpin(state, 'full', true)
          : prepareClear(state, ['foundation', 'precision', 'rhythm'].includes(id) ? 1 : 4);
        state = soloTick(state, ['hardDrop']).state;
        expect(state.stats.score).toBe(pilotOfIndex(state).stats.score);
        if (placement < BLUEPRINTS[id].target) {
          expect(state.architect).toMatchObject({ current: id, progress: placement, completed: index });
        } else {
          expect(state.architect).toMatchObject({ current: preview, progress: 0, completed: index + 1 });
        }
        state = advance(state, LINE_CLEAR_DELAY_TICKS);
      }
    }
    expect([...bag].sort()).toEqual([...BLUEPRINT_IDS].sort());
    expect(state.architect).toMatchObject({
      progress: 0, completed: 10, lastCompletion: { blueprint: bag[9] },
    });
  });

  it.each(BLUEPRINT_IDS)('credits %s at the lock tick, once, without altering ordinary scoring or cells', (current) => {
    let start = board();
    start.architect = { ...start.architect!, current, progress: BLUEPRINTS[current].target - 1 };
    start = current === 'twist' ? prepareSpin(start, 'full', true)
      : prepareClear(start, current === 'precision' ? 1 : current === 'reinforcement' ? 2 : 4);
    const { architect: _architect, ...ordinary } = start;
    ordinary.mode = createGameMode('marathon');
    const before = structuredClone({ ...start, mode: undefined });
    const normal = soloTick(ordinary, ['hardDrop']);
    const result = soloTick(start, ['hardDrop', 'hardDrop']);
    expect(soloTick(start, ['hardDrop', 'hardDrop'])).toEqual(result);
    expect({ ...start, mode: undefined }).toEqual(before);
    expect(result.state.grid).toEqual(normal.state.grid);
    expect(result.state.bag).toEqual(normal.state.bag);
    expect(result.state.garbageRng).toEqual(normal.state.garbageRng);
    expect(result.state.powerRng).toEqual(normal.state.powerRng);
    expect(result.state.stats).toEqual({ ...normal.state.stats, score: normal.state.stats.score + 999 });
    expect(result.state.stats.score).toBe(pilotOfIndex(result.state).stats.score);
    expect(result.state.architect).toMatchObject({
      current: nextBlueprint(start.architect!), progress: 0, completed: 1, activatedAtTick: 1,
      lastCompletion: { blueprint: current, tick: 1, reward: 999 },
    });
    expect(result.events.filter((event) => event.kind === 'blueprintComplete')).toHaveLength(1);
    const resolved = advance(result.state, LINE_CLEAR_DELAY_TICKS);
    expect(resolved.architect).toEqual(result.state.architect);
    expect(resolved.stats.score).toBe(result.state.stats.score);
    expect(toBoardSnapshot(resolved).architect!.speedBonus).toBe(
      blueprintSpeedBonus(nextBlueprint(start.architect!), LINE_CLEAR_DELAY_TICKS),
    );
  });

  it.each([
    { kind: 'full', clears: true, completed: 1 },
    { kind: 'mini', clears: true, completed: 0 },
    { kind: 'full', clears: false, completed: 0 },
    { kind: 'mini', clears: false, completed: 0 },
  ] as const)('Twist follows real detected $kind spins with clears=$clears', ({ kind, clears, completed }) => {
    const start = prepareSpin(board(), kind, clears);
    start.architect = { ...start.architect!, current: 'twist' };
    const result = soloTick(start, ['hardDrop']);
    expect(result.state.stats.tSpins).toBe(1);
    expect(result.state.architect!.completed).toBe(completed);
    if (clears) expect(result.events).toContainEqual(expect.objectContaining({ kind: 'lineClear', tSpin: kind }));
    const unrotated = prepareSpin(board(), kind, clears);
    unrotated.architect = { ...unrotated.architect!, current: 'twist' };
    pilotOfIndex(unrotated).rotatedLast = false;
    expect(soloTick(unrotated, ['hardDrop']).state.architect!.completed).toBe(0);
  });

  it('does not inherit ordinary back-to-back history and preserves Momentum through nonclear locks', () => {
    let state = prepareClear(board(), 4);
    state.architect = { ...state.architect!, current: 'momentum' };
    state.stats.backToBack = true;
    state.stats.backToBackChain = 9;
    state = soloTick(state, ['hardDrop']).state;
    expect(state.architect).toMatchObject({ current: 'momentum', progress: 1, completed: 0 });
    state = advance(state, LINE_CLEAR_DELAY_TICKS);
    state = soloTick(prepareClear(state, 0), ['hardDrop']).state;
    expect(state.architect!.progress).toBe(1);
    state = soloTick(prepareClear(state, 1), ['hardDrop']).state;
    expect(state.architect!.progress).toBe(0);
    for (const kind of ['mini', 'full'] as const) {
      state = advance(state, LINE_CLEAR_DELAY_TICKS);
      state = soloTick(prepareSpin(state, kind, true), ['hardDrop']).state;
    }
    expect(state.architect).toMatchObject({ current: 'tower', progress: 0, completed: 1 });
  });

  it('checks shapes against the immediately collapsed grid and spawns without a clear wait', () => {
    const roof = prepareClear(board(), 2);
    roof.architect = { ...roof.architect!, current: 'roofline' };
    const roofResult = soloTick(roof, ['hardDrop']).state;
    expect(architectSurface(roofResult.grid)).toEqual({ minHeight: 0, maxHeight: 2 });
    expect(roofResult.architect!.completed).toBe(1);
    expect(roofResult.clearDelay).toBe(0);
    expect(roofResult.pendingClearRows).toEqual([]);
    expect(pilotOfIndex(roofResult).active).not.toBeNull();

    const low = prepareClear(board(), 1);
    low.architect = { ...low.architect!, current: 'lowProfile', progress: 2 };
    low.grid.cells[33 * 10] = 1;
    expect(architectSurface(low.grid).maxHeight).toBe(7);
    const lowResult = soloTick(low, ['hardDrop']).state;
    expect(architectSurface(lowResult.grid).maxHeight).toBe(6);
    expect(lowResult.architect).toMatchObject({ current: nextBlueprint(low.architect!), progress: 0, completed: 1 });
    expect(lowResult.clearDelay).toBe(0);
    expect(pilotOfIndex(lowResult).active).not.toBeNull();
  });

  it('does not award Roofline for a flat full row that uncovers an uneven stack when removed', () => {
    const start = board();
    start.architect = { ...start.architect!, current: 'roofline' };
    fillRow(start, 35, [4]);
    start.grid.cells[38 * 10 + 4] = 1;
    const pilot = pilotOfIndex(start);
    pilot.active = { type: 'I', rotation: 1, x: 2, y: 34 };
    pilot.spawnDropRows = 0;
    const active = pilot.active;
    const beforeCollapse = architectSurface(lockCells(start.grid, active.type, active.rotation, active.x, active.y));
    expect(beforeCollapse.maxHeight - beforeCollapse.minHeight).toBe(1);
    const result = soloTick(start, ['hardDrop']).state;
    expect(result.architect).toMatchObject({ current: 'roofline', progress: 0, completed: 0 });
    const settled = architectSurface(result.grid);
    expect(settled.maxHeight - settled.minHeight).toBe(5);
    expect(result.clearDelay).toBe(0);
    expect(result.pendingClearRows).toEqual([]);
  });

  it('counts an explicitly configured custom clear delay toward the next bonus without awarding twice', () => {
    const start = prepareClear(board(), 1);
    start.clearDelayTicks = 3;
    start.architect = { ...start.architect!, progress: 5 };
    const cleared = soloTick(start, ['hardDrop']).state;
    expect(cleared.clearDelay).toBe(3);
    expect(cleared.pendingClearRows).toEqual([39]);
    expect(pilotOfIndex(cleared).active).toBeNull();
    expect(cleared.architect).toMatchObject({
      current: 'tower', progress: 0, completed: 1,
      lastCompletion: { blueprint: 'foundation', reward: 999, tick: 1 },
    });
    const waiting = advance(cleared, 2);
    expect(waiting.clearDelay).toBe(1);
    expect(waiting.architect).toEqual(cleared.architect);
    expect(toBoardSnapshot(waiting).architect!.speedBonus).toBe(blueprintSpeedBonus('tower', 2));
    const resolved = soloTick(waiting).state;
    expect(resolved.clearDelay).toBe(0);
    expect(resolved.pendingClearRows).toEqual([]);
    expect(pilotOfIndex(resolved).active).not.toBeNull();
    expect(resolved.architect).toEqual(cleared.architect);
    expect(resolved.stats.score).toBe(cleared.stats.score);
    expect(resolved.stats.elapsedTicks).toBe(4);
    expect(toBoardSnapshot(resolved).architect!.speedBonus).toBe(blueprintSpeedBonus('tower', 3));
  });

  it.each(['roofline', 'lowProfile', 'cleanSlate'] as const)('never advances %s on an empty opening, Hold, rotation or snapshots', (current) => {
    const initial = board();
    initial.architect = { ...initial.architect!, current };
    let state = soloTick(initial).state;
    for (const actions of [[], ['hold'], ['moveLeft'], ['rotateCw']] satisfies InputAction[][]) {
      state = soloTick(state, actions).state;
      toBoardSnapshot(state);
      expect(state.architect).toMatchObject({ current, progress: 0, completed: 0 });
    }
  });

  it.each([false, true])('Clean Slate includes hidden occupancy: hidden cell=%s', (hidden) => {
    const start = prepareClear(board(), 4);
    start.architect = { ...start.architect!, current: 'cleanSlate' };
    if (hidden) start.grid.cells[19 * 10] = 1;
    const result = soloTick(start, ['hardDrop']);
    expect(result.state.architect!.completed).toBe(hidden ? 0 : 1);
    expect(result.events).toContainEqual(expect.objectContaining({ kind: 'lineClear', perfectClear: !hidden }));
  });

  it.each([
    [900, 875], [1800, 750], [2700, 625], [3599, 500], [3600, 500], [5000, 500],
  ])('awards exactly %s-tick completion points, once, to board and pilot (%s)', (tick, reward) => {
    const start = prepareClear(board(), 1);
    start.architect = { ...start.architect!, progress: 5 };
    start.tick = tick - 1;
    start.stats.elapsedTicks = tick - 1;
    const { architect: _architect, ...ordinary } = start;
    ordinary.mode = createGameMode('marathon');
    const normal = soloTick(ordinary, ['hardDrop']);
    const before = structuredClone({ ...start, mode: undefined });
    const first = soloTick(start, ['hardDrop', 'hardDrop']);
    expect(soloTick(start, ['hardDrop', 'hardDrop'])).toEqual(first);
    expect({ ...start, mode: undefined }).toEqual(before);
    expect(first.state.stats).toEqual({ ...normal.state.stats, score: normal.state.stats.score + reward });
    expect(pilotOfIndex(first.state).stats).toEqual({
      ...pilotOfIndex(normal.state).stats, score: pilotOfIndex(normal.state).stats.score + reward,
    });
    expect(first.state.stats.score).toBe(pilotOfIndex(first.state).stats.score);
    expect(first.state.architect).toMatchObject({
      current: 'tower', progress: 0, activatedAtTick: tick, completed: 1,
      lastCompletion: { blueprint: 'foundation', reward, tick },
    });
    expect(first.events.filter((event) => event.kind === 'blueprintComplete')).toEqual([
      { kind: 'blueprintComplete', playerId: 'p1', blueprint: 'foundation', reward },
    ]);
    expect(first.state.clearDelay).toBe(LINE_CLEAR_DELAY_TICKS);
    const resolved = advance(first.state, LINE_CLEAR_DELAY_TICKS);
    expect(resolved.stats.score).toBe(first.state.stats.score);
    expect(resolved.architect).toEqual(first.state.architect);
    expect(toBoardSnapshot(resolved).architect!.speedBonus).toBe(
      blueprintSpeedBonus('tower', LINE_CLEAR_DELAY_TICKS),
    );
    expect(resolved.stats.elapsedTicks).toBe(tick + LINE_CLEAR_DELAY_TICKS);
  });

  it('counts real locks, ignores existing totals and combo, and resets Rhythm only on a nonclear lock', () => {
    let state = board();
    state.stats.lines = 20;
    state.stats.combo = 10;
    state = soloTick(prepareClear(state, 4), ['hardDrop']).state;
    expect(state.architect).toMatchObject({ current: 'foundation', progress: 4, completed: 0 });
    expect(state.stats.level).toBe(3);
    state = advance(state, LINE_CLEAR_DELAY_TICKS);
    state = soloTick(prepareClear(state, 2), ['hardDrop']).state;
    expect(state.architect).toMatchObject({ current: 'tower', progress: 0, completed: 1 });
    state.architect = { ...state.architect!, current: 'reinforcement' };
    for (const lines of [4, 1, 2]) {
      state = advance(state, LINE_CLEAR_DELAY_TICKS);
      state = soloTick(prepareClear(state, lines), ['hardDrop']).state;
    }
    expect(state.architect).toMatchObject({ current: 'precision', progress: 0, completed: 2 });
    state.architect = { ...state.architect!, current: 'rhythm' };
    state = advance(state, LINE_CLEAR_DELAY_TICKS);
    state = soloTick(prepareClear(state, 1), ['hardDrop']).state;
    state = advance(state, LINE_CLEAR_DELAY_TICKS);
    state = soloTick(state, ['hold', 'moveLeft', 'rotateCw']).state;
    expect(state.architect).toMatchObject({ current: 'rhythm', progress: 1 });
    state = soloTick(prepareClear(state, 0), ['hardDrop']).state;
    expect(state.architect).toMatchObject({ current: 'rhythm', progress: 0, completed: 2 });
    for (const lines of [1, 1]) {
      state = advance(state, LINE_CLEAR_DELAY_TICKS);
      state = soloTick(prepareClear(state, lines), ['hardDrop']).state;
    }
    expect(state.architect).toMatchObject({ current: 'twist', progress: 0, completed: 3 });
  });

  it('uses the same reward boundary for gravity locks without resetting lock delay', () => {
    const start = prepareClear(board(), 1);
    start.architect = { ...start.architect!, progress: 5 };
    start.tick = 1799;
    start.stats.elapsedTicks = 1799;
    pilotOfIndex(start).lockTimer = LOCK_DELAY_TICKS - 1;
    const result = soloTick(start);
    expect(result.state.architect!.lastCompletion).toEqual({ blueprint: 'foundation', reward: 750, tick: 1800 });
    expect(result.state.stats.score).toBe(850);
    expect(result.state.stats.score).toBe(pilotOfIndex(result.state).stats.score);
  });

  it.each([2, 7, 21])('does not multiply the blueprint reward by level %s or ordinary combo scoring', (level) => {
    const start = prepareClear(board(), 4);
    start.stats.level = level;
    start.stats.combo = 5;
    start.stats.backToBack = true;
    start.stats.elapsedTicks = 899;
    start.tick = 899;
    start.architect = { ...start.architect!, progress: 2 };
    const { architect: _architect, ...ordinary } = start;
    ordinary.mode = createGameMode('marathon');
    const result = soloTick(start, ['hardDrop']);
    const normal = soloTick(ordinary, ['hardDrop']);
    expect(result.state.stats.score - normal.state.stats.score).toBe(875);
    expect(pilotOfIndex(result.state).stats.score - pilotOfIndex(normal.state).stats.score).toBe(875);
  });

  it('keeps piece/garbage/power streams, hold, inputs, gravity, lock timing and ordinary stats unchanged', () => {
    let prototype = board();
    let ordinary = soloState(createGameMode('marathon'), 42);
    const actions: InputAction[][] = [[], ['hold'], ['moveLeft'], ['rotateCw'], [], ['hardDrop']];
    for (let tick = 0; tick < 240; tick++) {
      const inputs = actions[tick % actions.length];
      const first = soloTick(prototype, inputs);
      const normal = soloTick(ordinary, inputs);
      expect(first.state.bag).toEqual(normal.state.bag);
      expect(first.state.garbageRng).toEqual(normal.state.garbageRng);
      expect(first.state.powerRng).toEqual(normal.state.powerRng);
      expect(first.state.pilots).toEqual(normal.state.pilots);
      expect(first.state.stats).toEqual(normal.state.stats);
      expect(first.state.grid).toEqual(normal.state.grid);
      expect(first.events).toEqual(normal.events);
      prototype = first.state;
      ordinary = normal.state;
    }
  });

  it('freezes after lock-out without awarding a pre-existing full row, and restarts from zero', () => {
    const start = board();
    start.architect = { ...start.architect!, progress: 5 };
    fillRow(start, 18);
    pilotOfIndex(start).active = { type: 'O', rotation: 0, x: 3, y: 16 };
    const result = soloTick(start, ['hardDrop']);
    expect(result.state.endReason).toBe('lockOut');
    expect(result.state.architect).toEqual(start.architect);
    expect(result.events.some((event) => event.kind === 'blueprintComplete')).toBe(false);
    expect(soloTick(result.state).state).toBe(result.state);
    expect(toBoardSnapshot(result.state).architect).toEqual(toBoardSnapshot(advance(result.state, 600)).architect);
    expect(board().architect).toEqual(objectiveState());
  });

  it('retains a valid earned reward before the next spawn tops out in the same clearing tick', () => {
    const start = prepareClear(board(), 1);
    start.architect = { ...start.architect!, progress: 5 };
    // Occupied but non-full spawn rows remain after the bottom row collapses.
    for (let y = 16; y <= 22; y++) fillRow(start, y, [0]);
    const cleared = soloTick(start, ['hardDrop']);
    expect(cleared.state.status).toBe('gameOver');
    expect(cleared.state.clearDelay).toBe(0);
    expect(cleared.state.pendingClearRows).toEqual([]);
    expect(cleared.state.architect).toMatchObject({
      current: 'tower', completed: 1, lastCompletion: { blueprint: 'foundation', reward: 999, tick: 1 },
    });
    expect(cleared.state.stats.score).toBe(1099);
    const completion = cleared.events.findIndex((event) => event.kind === 'blueprintComplete');
    const topOut = cleared.events.findIndex((event) => event.kind === 'gameOver');
    expect(completion).toBeGreaterThanOrEqual(0);
    expect(topOut).toBeGreaterThan(completion);
    const ended = advance(cleared.state, 1);
    expect(ended.endReason).toBe('blockOut');
    expect(ended).toBe(cleared.state);
    expect(ended.architect).toEqual(cleared.state.architect);
    expect(ended.stats.score).toBe(cleared.state.stats.score);
    expect(soloTick(ended).state).toBe(ended);
  });

  it('copies board state and public snapshots without sharing completion objects or mode counters', () => {
    const start = prepareClear(board(), 1);
    start.architect = { ...start.architect!, progress: 5 };
    const completed = soloTick(start, ['hardDrop']).state;
    const snapshot = toBoardSnapshot(completed);
    expect(snapshot.architect).toEqual(architectSnapshot(completed.architect!, completed.stats.elapsedTicks));
    expect(snapshot.architect!.lastCompletion).not.toBe(completed.architect!.lastCompletion);
    expect(snapshot.architect).not.toHaveProperty('rng');
    expect(snapshot.architect).not.toHaveProperty('remaining');
    const next = soloTick(completed).state;
    expect(next.architect).not.toBe(completed.architect);
    expect(next.architect!.lastCompletion).not.toBe(completed.architect!.lastCompletion);
    expect(next.architect!.rng).not.toBe(completed.architect!.rng);
    expect(next.architect!.remaining).not.toBe(completed.architect!.remaining);
    expect(board().architect).toEqual(objectiveState());
    expect(board().mode).toBe(completed.mode);
    expect(toBoardSnapshot(soloState(createGameMode('marathon'), 42)).architect).toBeUndefined();
  });

  it.each([0, 7, 42])('keeps real seeded Architect piece, hold, garbage and power streams identical to Marathon for seed %s', (seed) => {
    let prototype = soloState(createGameMode('architect'), seed);
    let ordinary = soloState(createGameMode('marathon'), seed);
    let rewards = 0;
    for (let tick = 0; tick < 120; tick++) {
      const actions: InputAction[] = tick % 7 === 0 ? ['hold'] : tick % 5 === 0 ? ['rotateCw', 'hardDrop'] : ['moveLeft'];
      const first = soloTick(prototype, actions);
      const normal = soloTick(ordinary, actions);
      for (const event of first.events) if (event.kind === 'blueprintComplete') rewards += event.reward;
      expect(first.state.bag).toEqual(normal.state.bag);
      expect(first.state.powerRng).toEqual(normal.state.powerRng);
      expect(first.state.garbageRng).toEqual(normal.state.garbageRng);
      expect(first.state.grid).toEqual(normal.state.grid);
      expect(first.state.stats).toEqual({ ...normal.state.stats, score: normal.state.stats.score + rewards });
      expect(first.state.pilots).toEqual(normal.state.pilots.map((pilot) => ({
        ...pilot, stats: { ...pilot.stats, score: pilot.stats.score + rewards },
      })));
      expect(first.events.filter((event) => event.kind !== 'blueprintComplete')).toEqual(normal.events);
      prototype = first.state;
      ordinary = normal.state;
    }
  });
});

describe('Architect blueprint expiry', () => {
  function shared(scores: number[]): BoardState {
    const state = createBoardState({
      mode: createGameMode('architect'), seed: 42, dimensions: STANDARD_BOARD,
      seats: [{ playerId: 'p3' }, { playerId: 'p1' }], clearDelayTicks: 0,
    });
    state.architect = objectiveState();
    scores.forEach((score, index) => { pilotOfIndex(state, index).stats.score = score; });
    state.stats.score = scores.reduce((sum, score) => sum + score, 0);
    return state;
  }

  /** Leaves two ticks in the window, so the second tick is the one that crosses the deadline. */
  function atDeadline(state: BoardState): BoardState {
    state.stats.elapsedTicks = BLUEPRINTS[state.architect!.current].windowTicks - 2;
    return state;
  }

  it.each(BLUEPRINT_IDS)('reports %s remaining time against its own speed-bonus window', (current) => {
    const state = { ...objectiveState(), current, activatedAtTick: 100 };
    const window = BLUEPRINTS[current].windowTicks;
    expect(architectRemainingTicks(state, 100)).toBe(window);
    expect(architectRemainingTicks(state, 100 + window - 1)).toBe(1);
    expect(architectExpired(state, 100 + window - 1)).toBe(false);
    expect(architectExpired(state, 100 + window)).toBe(true);
    // The window never reports negative time, however long the pilot stalls.
    expect(architectRemainingTicks(state, 100 + window * 3)).toBe(0);
  });

  it('holds the blueprint through the final tick and retires it exactly on the deadline', () => {
    const state = atDeadline(board());
    const window = BLUEPRINTS.foundation.windowTicks;
    const surviving = soloTick(state);
    expect(surviving.state.stats.elapsedTicks).toBe(window - 1);
    expect(surviving.state.architect).toMatchObject({ current: 'foundation', expired: 0, lastExpiry: null });
    expect(surviving.events.some((event) => event.kind === 'blueprintExpired')).toBe(false);

    const expired = soloTick(surviving.state);
    expect(expired.state.stats.elapsedTicks).toBe(window);
    expect(expired.state.architect).toMatchObject({
      current: 'tower', progress: 0, completed: 0, expired: 1,
      activatedAtTick: window, lastExpiry: { blueprint: 'foundation', penalty: EXPIRY_PENALTY, tick: window },
    });
    expect(nextBlueprint(expired.state.architect!)).toBe('precision');
    expect(expired.events).toContainEqual({
      kind: 'blueprintExpired', playerId: null, blueprint: 'foundation', penalty: EXPIRY_PENALTY,
    });
  });

  it('charges the penalty once and never drives a score below zero', () => {
    const rich = atDeadline(board());
    rich.stats.score = 1000;
    pilotOfIndex(rich).stats.score = 1000;
    const charged = advance(rich, 2);
    expect(charged.stats.score).toBe(1000 - EXPIRY_PENALTY);
    expect(pilotOfIndex(charged).stats.score).toBe(1000 - EXPIRY_PENALTY);

    const poor = atDeadline(board());
    poor.stats.score = 100;
    pilotOfIndex(poor).stats.score = 100;
    const clamped = advance(poor, 2);
    expect(clamped.stats.score).toBe(0);
    expect(pilotOfIndex(clamped).stats.score).toBe(0);
    expect(clamped.architect!.expired).toBe(1);
  });

  it('splits a shared-well penalty across pilots so the board total stays their sum', () => {
    const state = advance(atDeadline(shared([200, 30])), 2);
    // 125 each, but the second pilot can only pay 30.
    expect(state.pilots.map((pilot) => pilot.stats.score)).toEqual([75, 0]);
    expect(state.stats.score).toBe(state.pilots.reduce((sum, pilot) => sum + pilot.stats.score, 0));
    expect(state.architect).toMatchObject({ expired: 1, current: 'tower' });
  });

  it('lets a completion on the deadline tick win, keeping its base reward', () => {
    const state = board();
    state.architect = { ...state.architect!, current: 'tower' };
    prepareClear(state, 4);
    state.stats.elapsedTicks = BLUEPRINTS.tower.windowTicks - 1;
    const result = soloTick(state, ['hardDrop']);
    expect(result.state.stats.elapsedTicks).toBe(BLUEPRINTS.tower.windowTicks);
    expect(result.state.architect).toMatchObject({ completed: 1, expired: 0, lastExpiry: null });
    expect(result.state.architect!.lastCompletion).toMatchObject({ blueprint: 'tower', reward: 500 });
    expect(result.events.some((event) => event.kind === 'blueprintExpired')).toBe(false);
  });

  it('retires successive blueprints in bag order without borrowing the piece, garbage or power streams', () => {
    const state = atDeadline(board());
    const { architect: _architect, ...ordinary } = state;
    ordinary.mode = createGameMode('marathon');
    const normal = tickBoard(ordinary, []);
    const before = structuredClone({ ...state, mode: undefined });
    const result = soloTick(state);
    expect(soloTick(state)).toEqual(result);
    expect({ ...state, mode: undefined }).toEqual(before);
    expect(result.state.bag).toEqual(normal.state.bag);
    expect(result.state.garbageRng).toEqual(normal.state.garbageRng);
    expect(result.state.powerRng).toEqual(normal.state.powerRng);
    expect(result.state.grid).toEqual(normal.state.grid);

    const first = expireArchitect(objectiveState(), 100);
    const second = expireArchitect(first.state, 200);
    expect([first.state.current, second.state.current]).toEqual(['tower', 'precision']);
    expect(second.state).toMatchObject({ expired: 2, progress: 0, activatedAtTick: 200 });
    expect(second.state.lastCompletion).toBeNull();
  });

  it('publishes expiry state on the snapshot without sharing its objects or the private queue', () => {
    const state = advance(atDeadline(board()), 2);
    const snapshot = architectSnapshot(state.architect!, state.stats.elapsedTicks);
    expect(snapshot).toMatchObject({
      current: 'tower', expired: 1, remainingTicks: BLUEPRINTS.tower.windowTicks,
      lastExpiry: { blueprint: 'foundation', penalty: EXPIRY_PENALTY },
    });
    expect(snapshot.lastExpiry).not.toBe(state.architect!.lastExpiry);
    expect(snapshot).not.toHaveProperty('rng');
    expect(snapshot).not.toHaveProperty('remaining');
  });
});
