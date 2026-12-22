import { describe, expect, it } from 'vitest';
import { absoluteCells, dropDistance, findFullRows, packCell } from './board';
import { EXTENDED_BOARD, STANDARD_BOARD } from './constants';
import { advanceCosmic, COSMIC_DEBRIS_CELL, COSMIC_SPLASH_RISE, cosmicIntervalBounds, createCosmicState, type CosmicWarning } from './cosmic';
import type { GameEvent } from './events';
import { GARBAGE_CELL } from './garbage';
import { createGameMode } from './modes';
import { bottomRow, tickBoard } from './reducer';
import { toBoardSnapshot } from './snapshot';
import { createBoardState, type BoardState } from './state';

function board(seed = 7, pilots = 1): BoardState {
  return createBoardState({
    mode: createGameMode('cosmic'), seed,
    seats: Array.from({ length: pilots }, (_, index) => ({ playerId: `p${index + 1}` })),
  });
}

function warning(kind: CosmicWarning['kind'], cells: CosmicWarning['cells'], impactTick = 945): CosmicWarning {
  return { id: 1, kind, cells, fromLeft: true, warningTick: impactTick - 45, impactTick };
}

function impact(state: BoardState, shot: CosmicWarning): GameEvent[] {
  state.cosmic!.warning = shot;
  state.tick = shot.impactTick;
  const events: GameEvent[] = [];
  advanceCosmic(state, events);
  return events;
}

/** Plans the first shot for each seed and keeps the boards that drew a splash. */
function plannedSplashes(prepare: (state: BoardState) => void, dimensions = STANDARD_BOARD, seeds = 40): BoardState[] {
  const planned: BoardState[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const state = createBoardState({ mode: createGameMode('cosmic'), seed, dimensions, seats: [{ playerId: 'p1' }] });
    prepare(state);
    state.tick = 900;
    advanceCosmic(state, []);
    if (state.cosmic!.warning?.kind === 'splash') planned.push(state);
  }
  return planned;
}

function fillRows(state: BoardState, fromRow: number, gapColumn = 0): void {
  const { width, height } = state.grid.dimensions;
  for (let row = fromRow; row < height; row++) {
    for (let column = 0; column < width; column++) if (column !== gapColumn) state.grid.cells[row * width + column] = 1;
  }
}

describe('Cosmic scheduling', () => {
  it('separates well streams while preserving the original solo stream and other random draws', () => {
    const solo = createCosmicState(7);
    expect(createCosmicState(7, 0)).toEqual(solo);
    const streams = [0, 1, 2, 3].map((boardIndex) => createBoardState({
      mode: createGameMode('cosmic'), seed: 7, boardIndex, seats: [{ playerId: 'p1' }], powers: true,
    }));
    expect(new Set(streams.map((state) => state.cosmic!.rng.seed)).size).toBe(4);
    for (const state of streams) {
      expect(state.bag).toEqual(streams[0].bag);
      expect(state.powerRng).toEqual(streams[0].powerRng);
      expect(state.garbageRng).toEqual(streams[0].garbageRng);
      const power = { ...state.powerRng };
      const cosmic = structuredClone(state.cosmic);
      const first = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]);
      expect(tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }])).toEqual(first);
      expect(state.powerRng).toEqual(power);
      expect(state.cosmic).toEqual(cosmic);
    }
  });

  it.each([
    [1, 720, 1080], [2, 660, 1020], [5, 480, 840], [7, 360, 720],
    [8, 300, 660], [9, 300, 600], [10, 300, 540], [13, 300, 360],
    [14, 300, 300], [15, 300, 300], [20, 300, 300], [1000, 300, 300],
  ])(
    'keeps bounded level %s intervals', (level, minimum, maximum) => {
      expect(cosmicIntervalBounds(level)).toEqual([minimum, maximum]);
    },
  );

  it('waits for tick 900, warns for 45 ticks, and schedules from the actual impact', () => {
    const state = board();
    state.grid.cells.fill(1, 38 * 10);
    const events: GameEvent[] = [];
    state.tick = 899;
    advanceCosmic(state, events);
    expect(state.cosmic!.warning).toBeNull();
    state.tick = 900;
    advanceCosmic(state, events);
    expect(state.cosmic!.warning).toMatchObject({ warningTick: 900, impactTick: 945 });
    expect(events.map((event) => event.kind)).toEqual(['cosmicWarning']);
    const shot = state.cosmic!.warning;
    state.stats.level = 14;
    state.hastedFor = 10;
    state.tick = 944;
    advanceCosmic(state, events);
    expect(state.cosmic!.warning).toBe(shot);
    state.tick = 945;
    advanceCosmic(state, events);
    expect(events.map((event) => event.kind)).toEqual(['cosmicWarning', 'cosmicImpact']);
    expect(state.cosmic!.warning).toBeNull();
    expect(state.cosmic!.nextWarningTick + 45).toBe(945 + 300);
    state.tick = 1199;
    advanceCosmic(state, events);
    expect(state.cosmic!.warning).toBeNull();
    state.tick = 1200;
    advanceCosmic(state, events);
    expect(state.cosmic!.warning).toMatchObject({ warningTick: 1200, impactTick: 1245 });
    state.tick = 1244;
    advanceCosmic(state, events);
    expect(events.filter((event) => event.kind === 'cosmicImpact')).toHaveLength(1);
    state.tick = 1245;
    advanceCosmic(state, events);
    expect(events.filter((event) => event.kind === 'cosmicImpact')).toHaveLength(2);
    expect(state.cosmic!.nextWarningTick + 45).toBe(1245 + 300);
  });

  it('keeps an already scheduled interval fixed when the level rises', () => {
    const state = board();
    state.grid.cells.fill(1, 38 * 10);
    impact(state, warning('laser', [{ x: 0, y: 39 }]));
    const scheduled = state.cosmic!.nextWarningTick;
    expect(scheduled + 45).toBeGreaterThanOrEqual(945 + 720);
    expect(scheduled + 45).toBeLessThanOrEqual(945 + 1080);
    state.stats.level = 14;
    state.tick = scheduled - 1;
    advanceCosmic(state, []);
    expect(state.cosmic!.nextWarningTick).toBe(scheduled);
    expect(state.cosmic!.warning).toBeNull();
    state.tick = scheduled;
    advanceCosmic(state, []);
    expect(state.cosmic!.warning?.impactTick).toBe(scheduled + 45);
    state.tick = scheduled + 45;
    advanceCosmic(state, []);
    expect(state.cosmic!.nextWarningTick + 45).toBe(state.tick + 300);
  });

  it('clones its stream and warning snapshots without changing the piece, garbage, or power streams', () => {
    const start = board();
    start.tick = 899;
    start.grid.cells[39 * 10] = 1;
    const before = structuredClone(start.cosmic);
    const first = tickBoard(start);
    const second = tickBoard(start);
    expect(first).toEqual(second);
    expect(start.cosmic).toEqual(before);
    const ordinary = createBoardState({ mode: createGameMode('marathon'), seed: 7, seats: [{ playerId: 'p1' }] });
    ordinary.tick = 899;
    ordinary.grid = start.grid;
    const normal = tickBoard(ordinary).state;
    expect(first.state.bag).toEqual(normal.bag);
    expect(first.state.pilots.map((pilot) => pilot.queue)).toEqual(normal.pilots.map((pilot) => pilot.queue));
    expect(first.state.garbageRng).toEqual(normal.garbageRng);
    expect(first.state.powerRng).toEqual(normal.powerRng);
    expect(normal.cosmic).toBeUndefined();
    const snapshot = toBoardSnapshot(first.state);
    expect(snapshot.cosmicWarning).toEqual(first.state.cosmic!.warning);
    expect(snapshot.cosmicWarning).not.toBe(first.state.cosmic!.warning);
    expect(snapshot.cosmicWarning?.cells).not.toBe(first.state.cosmic!.warning?.cells);
  });

  it('uses reproducible hazard streams without sharing the piece sequence', () => {
    expect(createCosmicState(7)).toEqual(createCosmicState(7));
    expect(createCosmicState(7).rng).not.toEqual(createCosmicState(8).rng);
    const patterns = [7, 8, 9, 10].map((seed) => {
      const state = board(seed);
      state.grid.cells.fill(1, 38 * 10);
      state.tick = 900;
      advanceCosmic(state, []);
      return JSON.stringify(state.cosmic!.warning);
    });
    expect(new Set(patterns).size).toBe(4);
  });

  it('keeps warned coordinates during clear delay and applies once after collapse', () => {
    const start = tickBoard(board()).state;
    start.tick = 944;
    start.clearDelay = 2;
    start.pendingClearRows = [39];
    start.grid.cells.fill(1, 39 * 10);
    start.cosmic!.warning = warning('splash', [{ x: 0, y: 28 }, { x: 1, y: 28 }]);
    const waiting = tickBoard(start);
    expect(waiting.state.cosmic!.warning).toEqual(start.cosmic!.warning);
    expect(waiting.events.some((event) => event.kind === 'cosmicImpact')).toBe(false);
    const resolved = tickBoard(waiting.state);
    expect(resolved.state.clearDelay).toBe(0);
    expect(resolved.state.pendingClearRows).toEqual([]);
    expect(resolved.state.grid.cells[280]).toBe(COSMIC_DEBRIS_CELL);
    expect(resolved.events.filter((event) => event.kind === 'cosmicImpact')).toHaveLength(1);
    expect(resolved.state.cosmic!.nextWarningTick + 45).toBeGreaterThanOrEqual(946 + 720);
    expect(tickBoard(resolved.state).events.some((event) => event.kind === 'cosmicImpact')).toBe(false);
  });

  it('applies an impact after an immediate clear on the same tick without moving warned coordinates', () => {
    const start = tickBoard(board()).state;
    start.tick = 944;
    start.grid.cells.fill(1, 39 * 10);
    start.grid.cells[394] = 0;
    start.grid.cells[395] = 0;
    start.pilots[0].active = { type: 'O', rotation: 0, x: 3, y: 38 };
    start.pilots[0].spawnDropRows = 0;
    const shot = warning('splash', [{ x: 0, y: 28 }, { x: 1, y: 28 }]);
    start.cosmic!.warning = shot;
    const result = tickBoard(start, [{ playerId: 'p1', actions: ['hardDrop'] }]);
    expect(result.state.tick).toBe(945);
    expect(result.state.clearDelay).toBe(0);
    expect(result.state.pendingClearRows).toEqual([]);
    expect(result.state.stats).toMatchObject({ lines: 1, score: 100 });
    expect(result.state.grid.cells[280]).toBe(COSMIC_DEBRIS_CELL);
    expect(result.state.grid.cells[281]).toBe(COSMIC_DEBRIS_CELL);
    expect(result.state.grid.cells[394]).toBe(4);
    expect(result.state.grid.cells[395]).toBe(4);
    expect(result.events.map(event => event.kind)).toEqual(['hardDrop', 'lock', 'lineClear', 'spawn', 'cosmicImpact']);
    expect(result.events.at(-1)).toMatchObject({ kind: 'cosmicImpact', shot });
    expect(result.state.cosmic!.warning).toBeNull();
    expect(tickBoard(result.state).events.some(event => event.kind === 'cosmicImpact')).toBe(false);
    expect(tickBoard(start, [{ playerId: 'p1', actions: ['hardDrop'] }])).toEqual(result);
  });

  it('skips an unavailable target without retrying or changing other streams', () => {
    const state = board();
    state.grid.cells.fill(1);
    for (let row = 20; row < 40; row++) state.grid.cells[row * 10] = 0;
    const original = structuredClone(state.cosmic!.rng);
    for (let occurrence = 0; occurrence < 20; occurrence++) {
      state.tick = state.cosmic!.nextWarningTick;
      advanceCosmic(state, []);
      if (state.cosmic!.warning === null) {
        expect(state.cosmic!.nextWarningTick).toBeGreaterThan(state.tick);
        expect(state.cosmic!.rng).not.toEqual(original);
        return;
      }
      state.cosmic!.warning = null;
    }
    throw new Error('Expected a splash with no legal target');
  });
});

describe('Cosmic splash placement', () => {
  const rows = (states: BoardState[]) => states.flatMap((state) => state.cosmic!.warning!.cells.map((cell) => cell.y));

  it('lands between one and five rows above the floor of an empty well', () => {
    const planned = plannedSplashes(() => {});
    expect(planned.length).toBeGreaterThan(5);
    const landed = rows(planned);
    expect(Math.min(...landed)).toBeGreaterThanOrEqual(40 - COSMIC_SPLASH_RISE);
    expect(Math.max(...landed)).toBeLessThan(40);
    expect(new Set(landed).size).toBeGreaterThan(2);
  });

  it('lands just above the tallest locked cell, never in covered holes or lower columns', () => {
    const planned = plannedSplashes((state) => {
      fillRows(state, 34);
      for (let row = 30; row < 34; row++) state.grid.cells[row * 10 + 9] = 2;
    });
    expect(planned.length).toBeGreaterThan(5);
    for (const state of planned) {
      for (const cell of state.cosmic!.warning!.cells) {
        expect(cell.y, JSON.stringify(cell)).toBeGreaterThanOrEqual(30 - COSMIC_SPLASH_RISE);
        expect(cell.y, JSON.stringify(cell)).toBeLessThan(30);
      }
    }
    expect(Math.min(...rows(planned))).toBe(25);
    expect(Math.max(...rows(planned))).toBe(29);
  });

  it('stops at the top-quarter ceiling and skips the splash when no row fits', () => {
    const clipped = plannedSplashes((state) => fillRows(state, 28));
    expect(clipped.length).toBeGreaterThan(5);
    expect(Math.min(...rows(clipped))).toBeGreaterThanOrEqual(25);
    expect(Math.max(...rows(clipped))).toBeLessThan(28);
    for (let seed = 1; seed <= 40; seed++) {
      const state = createBoardState({ mode: createGameMode('cosmic'), seed, seats: [{ playerId: 'p1' }] });
      fillRows(state, 25);
      state.tick = 900;
      advanceCosmic(state, []);
      expect(state.cosmic!.warning?.kind).not.toBe('splash');
      if (state.cosmic!.warning === null) expect(state.cosmic!.nextWarningTick).toBeGreaterThan(900);
    }
  });

  it('measures a wide well from its tallest column across all twenty columns', () => {
    const planned = plannedSplashes((state) => {
      for (let row = 32; row < 40; row++) state.grid.cells[row * 20 + 18] = 3;
    }, EXTENDED_BOARD, 80);
    expect(planned.length).toBeGreaterThan(5);
    const landed = rows(planned);
    expect(Math.min(...landed)).toBeGreaterThanOrEqual(32 - COSMIC_SPLASH_RISE);
    expect(Math.max(...landed)).toBeLessThan(32);
    expect(planned.some((state) => state.cosmic!.warning!.cells.some((cell) => cell.x < 10))).toBe(true);
  });

  it('applies warned cells unchanged when a clear lowers the stack before impact', () => {
    const [state] = plannedSplashes((candidate) => fillRows(candidate, 34));
    const shot = state.cosmic!.warning!;
    expect(shot.cells.every((cell) => cell.y >= 29 && cell.y < 34)).toBe(true);
    state.grid.cells.fill(0);
    const events = impact(state, shot);
    expect(events).toEqual([{ kind: 'cosmicImpact', playerId: null, shot, cells: shot.cells }]);
    for (const cell of shot.cells) expect(state.grid.cells[cell.y * 10 + cell.x]).toBe(COSMIC_DEBRIS_CELL);
  });

  it('reproduces the same splash for the same seed and board', () => {
    const first = plannedSplashes((state) => fillRows(state, 33, 4));
    const second = plannedSplashes((state) => fillRows(state, 33, 4));
    expect(second.map((state) => state.cosmic!.warning)).toEqual(first.map((state) => state.cosmic!.warning));
  });

  it('ignores earlier splash debris when measuring the stack top', () => {
    const planned = plannedSplashes((state) => {
      fillRows(state, 34);
      for (let row = 26; row < 34; row++) state.grid.cells[row * 10 + 9] = COSMIC_DEBRIS_CELL;
    });
    expect(planned.length).toBeGreaterThan(5);
    expect(Math.min(...rows(planned))).toBeGreaterThanOrEqual(34 - COSMIC_SPLASH_RISE);
    expect(Math.max(...rows(planned))).toBeLessThan(34);
  });

  it('measures a well holding only debris from its floor', () => {
    const planned = plannedSplashes((state) => {
      for (let row = 28; row < 40; row++) state.grid.cells[row * 10 + 5] = COSMIC_DEBRIS_CELL;
    });
    expect(planned.length).toBeGreaterThan(5);
    expect(Math.min(...rows(planned))).toBeGreaterThanOrEqual(40 - COSMIC_SPLASH_RISE);
  });

  it('still treats garbage as part of the stack', () => {
    const planned = plannedSplashes((state) => {
      fillRows(state, 34);
      for (let row = 30; row < 34; row++) state.grid.cells[row * 10 + 9] = GARBAGE_CELL;
    });
    expect(planned.length).toBeGreaterThan(5);
    expect(Math.min(...rows(planned))).toBe(25);
    expect(Math.max(...rows(planned))).toBe(29);
  });

  it('keeps repeated splashes within five rows of the stack instead of climbing on their own debris', () => {
    for (const dimensions of [STANDARD_BOARD, EXTENDED_BOARD]) {
      const state = createBoardState({ mode: createGameMode('cosmic'), seed: 11, dimensions, seats: [{ playerId: 'p1' }] });
      state.pilots[0].active = null;
      fillRows(state, 34);
      const { width, height } = dimensions;
      const stackTop = () => {
        for (let index = 0; index < state.grid.cells.length; index++) {
          const value = state.grid.cells[index];
          if (value !== 0 && value !== COSMIC_DEBRIS_CELL) return Math.floor(index / width);
        }
        return height;
      };
      let splashes = 0;
      for (let shot = 0; shot < 60; shot++) {
        state.tick = state.cosmic!.nextWarningTick;
        advanceCosmic(state, []);
        const warned = state.cosmic!.warning;
        if (!warned) continue;
        if (warned.kind === 'splash') {
          const top = stackTop();
          for (const cell of warned.cells) {
            expect(cell.y, JSON.stringify(cell)).toBeGreaterThanOrEqual(top - COSMIC_SPLASH_RISE);
            expect(cell.y, JSON.stringify(cell)).toBeLessThan(top);
          }
          splashes++;
        }
        impact(state, warned);
      }
      expect(splashes).toBeGreaterThan(10);
      const debrisRows = state.grid.cells.reduce<number[]>((found, value, index) =>
        value === COSMIC_DEBRIS_CELL ? [...found, Math.floor(index / width)] : found, []);
      expect(debrisRows.length).toBeGreaterThan(0);
      expect(Math.min(...debrisRows)).toBeGreaterThanOrEqual(34 - COSMIC_SPLASH_RISE);
    }
  });

  it('publishes debris as ordinary garbage in snapshots', () => {
    const state = board();
    impact(state, warning('splash', [{ x: 0, y: 36 }, { x: 1, y: 36 }]));
    expect(state.grid.cells[360]).toBe(COSMIC_DEBRIS_CELL);
    const cells = toBoardSnapshot(state).cells;
    expect(cells[360]).toBe(GARBAGE_CELL);
    expect(cells[361]).toBe(GARBAGE_CELL);
    expect(cells.includes(COSMIC_DEBRIS_CELL)).toBe(false);
    expect(state.grid.cells[360]).toBe(COSMIC_DEBRIS_CELL);
    impact(state, warning('laser', [{ x: 0, y: 36 }], 2000));
    expect(state.grid.cells[360]).toBe(0);
  });
});

describe('Cosmic impacts', () => {
  it.each((['laser', 'splash'] as const).flatMap((kind) => [2, 4].map((pilots) => ({ kind, pilots }))))(
    'doubles the warned and affected $kind cells only in wide wells with $pilots pilots', ({ kind, pilots }) => {
      let compared = 0;
      for (let seed = 1; seed <= 512 && compared < 8; seed++) {
        const states = [STANDARD_BOARD, EXTENDED_BOARD].map((dimensions) => {
          const state = createBoardState({ mode: createGameMode('cosmic'), seed, dimensions,
            seats: Array.from({ length: pilots }, (_, index) => ({ playerId: `p${index + 1}` })),
          });
          if (kind === 'laser') state.grid.cells.fill(1, dimensions.visibleTop * dimensions.width);
          state.tick = 900;
          advanceCosmic(state, []);
          return state;
        });
        const [standard, wide] = states;
        const standardShot = standard.cosmic!.warning;
        const wideShot = wide.cosmic!.warning;
        if (standardShot?.kind !== kind || wideShot?.kind !== kind) continue;
        expect(standardShot.cells.length).toBeLessThanOrEqual(4);
        expect(wideShot.cells.length).toBeLessThanOrEqual(8);
        expect(new Set(wideShot.cells.map((cell) => `${cell.x}:${cell.y}`)).size).toBe(wideShot.cells.length);
        for (const state of states) {
          const { width, visibleTop, visibleHeight } = state.grid.dimensions;
          const bottom = visibleTop + visibleHeight;
          const top = kind === 'splash' ? bottom - COSMIC_SPLASH_RISE : visibleTop;
          expect(state.cosmic!.warning!.cells.every((cell) => cell.x >= 0 && cell.x < width && cell.y >= top && cell.y < bottom)).toBe(true);
        }
        const interior = states.every((state) => {
          const anchor = state.cosmic!.warning!.cells[0];
          const { width, visibleTop, visibleHeight } = state.grid.dimensions;
          const bottom = visibleTop + visibleHeight;
          const top = kind === 'splash' ? bottom - COSMIC_SPLASH_RISE : visibleTop;
          return anchor.x >= 3 && anchor.x <= width - 4 && anchor.y >= top + 1 && anchor.y < bottom - 1;
        });
        if (!interior) continue;
        expect(wideShot.cells).toEqual(standardShot.cells.flatMap((cell) => [0, 1].map((offset) => ({
          x: wideShot.cells[0].x + (cell.x - standardShot.cells[0].x) * 2 + offset,
          y: wideShot.cells[0].y + cell.y - standardShot.cells[0].y,
        }))));
        expect(wideShot.cells).toHaveLength(standardShot.cells.length * 2);
        expect(toBoardSnapshot(wide).cosmicWarning).toEqual(wideShot);
        for (const state of states) {
          const shot = state.cosmic!.warning!;
          expect(shot).toMatchObject({ warningTick: 900, impactTick: 945 });
          const before = new Uint8Array(state.grid.cells);
          const stats = { ...state.stats };
          const events = impact(state, shot);
          expect(events).toEqual([{ kind: 'cosmicImpact', playerId: null, shot, cells: shot.cells }]);
          expect(state.grid.cells.reduce((count, value, index) => count + Number(value !== before[index]), 0)).toBe(shot.cells.length);
          expect(state.stats).toEqual(stats);
        }
        compared++;
      }
      expect(compared).toBe(8);
    },
  );

  it('cuts only warned locked cells, keeps unsupported blocks, and awards nothing', () => {
    const state = board();
    state.grid.cells[385] = 2;
    state.grid.cells[395] = 3;
    const original = new Uint8Array(state.grid.cells);
    const stats = { ...state.stats };
    const events = impact(state, warning('laser', [{ x: 5, y: 39 }, { x: 6, y: 39 }]));
    expect(state.grid.cells[395]).toBe(0);
    expect(state.grid.cells[385]).toBe(2);
    expect(original[395]).toBe(3);
    expect(state.stats).toEqual(stats);
    expect(events).toEqual([{ kind: 'cosmicImpact', playerId: null, shot: expect.any(Object), cells: [{ x: 5, y: 39 }] }]);
    expect(state.outgoingAttack).toBe(0);
  });

  it.each([STANDARD_BOARD, EXTENDED_BOARD])('adds floating uncharged cells only below the ceiling at width $width', (dimensions) => {
    const state = createBoardState({ mode: createGameMode('cosmic'), seed: 3, dimensions, seats: [{ playerId: 'p1' }] });
    const cells = [{ x: 0, y: 25 }, { x: 1, y: 25 }, { x: 2, y: 24 }, { x: dimensions.width - 1, y: 34 }, { x: 3, y: 39 }];
    const stats = { ...state.stats };
    impact(state, warning('splash', cells));
    expect(state.grid.cells[25 * dimensions.width]).toBe(COSMIC_DEBRIS_CELL);
    expect(state.grid.cells[25 * dimensions.width + 1]).toBe(COSMIC_DEBRIS_CELL);
    expect(state.grid.cells[24 * dimensions.width + 2]).toBe(0);
    expect(state.grid.cells[34 * dimensions.width + dimensions.width - 1]).toBe(COSMIC_DEBRIS_CELL);
    expect(state.grid.cells[39 * dimensions.width + 3]).toBe(COSMIC_DEBRIS_CELL);
    expect(state.grid.cells.slice(0, 25 * dimensions.width).every((cell) => cell === 0)).toBe(true);
    expect(state.stats).toEqual(stats);
  });

  it.each([STANDARD_BOARD, EXTENDED_BOARD])('protects active pilots, occupied cells and the last row gap at width $width', (dimensions) => {
    const { width } = dimensions;
    const state = createBoardState({ mode: createGameMode('cosmic'), seed: 7, dimensions,
      seats: [{ playerId: 'p1' }, { playerId: 'p2' }],
    });
    state.pilots[0].active = { type: 'O', rotation: 0, x: 0, y: 27 };
    state.pilots[1].active = { type: 'O', rotation: 0, x: width - 4, y: 27 };
    const protectedCells = state.pilots.flatMap((pilot) => {
      const active = pilot.active!;
      return absoluteCells(active.type, active.rotation, active.x, active.y);
    });
    state.grid.cells.fill(1, 29 * width, 30 * width - 2);
    state.grid.cells[28 * width + 4] = 5;
    const before = structuredClone(state.pilots);
    impact(state, warning('splash', [...protectedCells, { x: 4, y: 28 }, { x: width - 2, y: 29 }, { x: width - 1, y: 29 }]));
    for (const cell of protectedCells) expect(state.grid.cells[cell.y * width + cell.x]).toBe(0);
    expect(state.grid.cells[28 * width + 4]).toBe(5);
    expect(state.grid.cells[30 * width - 2]).toBe(COSMIC_DEBRIS_CELL);
    expect(state.grid.cells[30 * width - 1]).toBe(0);
    expect(findFullRows(state.grid)).toEqual([]);
    expect(state.pilots.map((pilot) => pilot.active)).toEqual(before.map((pilot) => pilot.active));
  });

  it('removes only orphaned charges without firing or ageing powers', () => {
    const state = board();
    state.charges = [1, 2, 3, 4].map((slot) => ({ slot, power: 'purge', placementsLeft: 3, ownerId: 'p1' }));
    state.grid.cells[391] = packCell(2, 1);
    state.grid.cells[392] = packCell(3, 2);
    state.grid.cells[382] = packCell(3, 2);
    state.pilots[0].activeCharge = 3;
    state.pilots[0].holdCharge = 4;
    const events = impact(state, warning('laser', [{ x: 1, y: 39 }, { x: 2, y: 39 }]));
    expect(state.charges.map((charge) => charge.slot)).toEqual([2, 3, 4]);
    expect(state.charges.every((charge) => charge.placementsLeft === 3)).toBe(true);
    expect(events.some((event) => event.kind === 'powerFired' || event.kind === 'powerFaded')).toBe(false);
  });

  it('refreshes ghosts/contact without moving pieces or resetting lock and gravity timing', () => {
    const start = tickBoard(board()).state;
    const pilot = start.pilots[0];
    pilot.active = { type: 'O', rotation: 0, x: 3, y: 26 };
    pilot.lowestRow = bottomRow(pilot.active);
    pilot.lockTimer = 5;
    pilot.gravityAccum = 0;
    start.tick = 944;
    start.cosmic!.warning = warning('splash', [{ x: 4, y: 29 }, { x: 5, y: 29 }]);
    const result = tickBoard(start).state;
    expect(result.pilots[0].active).toEqual(pilot.active);
    expect(result.pilots[0].lockTimer).toBe(6);
    expect(result.pilots[0].gravityAccum).toBe(1);
    const active = result.pilots[0].active!;
    expect(result.pilots[0].ghostY).toBe(active.y + dropDistance(result.grid, active.type, active.rotation, active.x, active.y));
    expect(result.pilots[0].ghostY).toBe(27);
    expect(start.grid.cells[294]).toBe(0);
  });

  it('does not retarget a missed warning or resurrect a finished board', () => {
    const state = board();
    const events = impact(state, warning('laser', [{ x: 0, y: 39 }]));
    expect(events[0]).toMatchObject({ kind: 'cosmicImpact', cells: [] });
    state.cosmic!.warning = warning('splash', [{ x: 0, y: 29 }]);
    state.status = 'gameOver';
    advanceCosmic(state, events);
    expect(state.cosmic!.warning).toBeNull();
    expect(state.grid.cells.every((cell) => cell === 0)).toBe(true);
    expect(tickBoard(state)).toEqual({ state, events: [] });
  });
});