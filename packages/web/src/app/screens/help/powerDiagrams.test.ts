import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { Grid } from '@neonfall/core/engine/board';
import { createGameMode } from '@neonfall/core/engine/modes';
import { POWER_IDS, QUAKE_ROWS, type PowerId } from '@neonfall/core/engine/powers';
import { applyCargo, tickBoard } from '@neonfall/core/engine/reducer';
import { createRng } from '@neonfall/core/engine/rng';
import { toBoardSnapshot } from '@neonfall/core/engine/snapshot';
import { createBoardState, type BoardState } from '@neonfall/core/engine/state';
import { setLanguage, translate } from '@/i18n';
import { LANGUAGES } from '@/i18n/languages';
import { DIAGRAM_ROWS, poseCells, type DiagramPose } from './diagrams';
import { PowerDiagram } from './PowerDiagram';
import { DUMP_SEED, PICTURE_SLOT, powerPicture, QUAKE_SEED, type BoardPicture, type QueuePicture } from './powerDiagrams';

afterEach(() => setLanguage('en'));

function fresh(): BoardState {
  return createBoardState({ mode: createGameMode('marathon'), seed: 1, seats: [{ playerId: 'p1' }], powers: true, clearDelayTicks: 0 });
}

/** A real standard well with the picture's rows on its floor. */
function withRows(state: BoardState, grid: Grid): number {
  const top = state.grid.dimensions.height - DIAGRAM_ROWS;
  state.grid.cells.fill(0);
  state.grid.cells.set(grid.cells, top * state.grid.dimensions.width);
  return top;
}

function bottom(state: BoardState, top: number): Uint8Array {
  return state.grid.cells.slice(top * state.grid.dimensions.width);
}

function place(state: BoardState, top: number, pose: DiagramPose): void {
  const pilot = state.pilots[0]!;
  pilot.active = { type: pose.type, rotation: pose.rotation, x: pose.x, y: pose.y + top };
  pilot.lowestRow = top + Math.max(...poseCells(pose).map((cell) => cell.y));
}

function boardPicture(id: PowerId): BoardPicture {
  const picture = powerPicture(id);
  if (picture?.kind !== 'board') throw new Error(`${id} has no board picture`);
  return picture;
}

function queuePicture(id: PowerId): QueuePicture {
  const picture = powerPicture(id);
  if (picture?.kind !== 'queue') throw new Error(`${id} has no queue picture`);
  return picture;
}

/** Plays the pictured piece through the real reducer, with `prepare` arming the power. */
function dropped(id: PowerId, prepare: (state: BoardState) => void): { state: BoardState; top: number; picture: BoardPicture } {
  const picture = boardPicture(id);
  let state = tickBoard(fresh(), [{ playerId: 'p1', actions: [] }]).state;
  const top = withRows(state, picture.before);
  place(state, top, picture.piece!.start);
  prepare(state);
  state = tickBoard(state, [{ playerId: 'p1', actions: ['hardDrop'] }]).state;
  return { state, top, picture };
}

function expectOnlyFloorRows(state: BoardState, top: number): void {
  expect(state.grid.cells.slice(0, top * state.grid.dimensions.width).every((cell) => cell === 0)).toBe(true);
}

describe('power pictures', () => {
  it('draws Purge taking the rows beneath the line its charged piece completes', () => {
    const { state, top, picture } = dropped('purge', (state) => {
      state.charges.push({ slot: PICTURE_SLOT, power: 'purge', placementsLeft: 4, ownerId: 'p1' });
      state.pilots[0]!.activeCharge = PICTURE_SLOT;
    });
    expect(state.stats.lines).toBe(1);
    expect(state.stats.powersFired).toBe(1);
    expect(bottom(state, top)).toEqual(picture.after.cells);
    expectOnlyFloorRows(state, top);
  });

  it('draws Dump settling loose blocks exactly as an incoming dump lands', () => {
    const picture = boardPicture('dump');
    const state = fresh();
    const top = withRows(state, picture.before);
    state.onTopQueue = 2;
    state.garbageRng = createRng(DUMP_SEED);
    const next = tickBoard(state, [{ playerId: 'p1', actions: [] }]).state;
    expect(bottom(next, top)).toEqual(picture.after.cells);
    expectOnlyFloorRows(next, top);
  });

  it('draws Drift sliding the stack one column left after their piece locks', () => {
    const { state, top, picture } = dropped('drift', (state) => { state.driftingFor = 1; });
    expect(bottom(state, top)).toEqual(picture.after.cells);
  });

  it('draws Quake shaking the top rows after their piece settles', () => {
    const { state, top, picture } = dropped('quake', (state) => {
      state.quakingFor = 1;
      state.garbageRng = createRng(QUAKE_SEED);
    });
    expect(bottom(state, top)).toEqual(picture.after.cells);
    expect(picture.shakenRows).toHaveLength(QUAKE_ROWS);
  });

  it('draws Reverse moving the piece right on a left press', () => {
    const picture = boardPicture('reverse');
    const state = tickBoard(fresh(), [{ playerId: 'p1', actions: [] }]).state;
    const top = withRows(state, picture.before);
    place(state, top, picture.piece!.start);
    state.reversedFor = 1;
    const moved = tickBoard(state, [{ playerId: 'p1', actions: ['moveLeft'] }]).state.pilots[0]!.active!;
    expect(moved.x).toBe(picture.afterPiece!.pose.x);
    expect(picture.afterPiece!.expected.x).toBe(picture.piece!.start.x - 1);
  });

  it('draws Blackout as the blank queue the receiving board publishes', () => {
    const picture = queuePicture('blackout');
    const state = fresh();
    state.blindFor = 1;
    expect(toBoardSnapshot(state).pilots[0]!.next).toEqual([]);
    expect(picture.after.every((type) => type === null)).toBe(true);
  });

  it('draws Cargo overwriting the front of the queue with squares', () => {
    const picture = queuePicture('cargo');
    const state = fresh();
    picture.before.forEach((type, index) => { state.pilots[0]!.queue[index] = { type: type!, power: null }; });
    const loaded = applyCargo(state, picture.after.filter((type) => type === 'O').length);
    expect(loaded.pilots[0]!.queue.slice(0, picture.after.length).map((entry) => entry.type)).toEqual(picture.after);
  });

  it.each(LANGUAGES)('captions every pictured power in %s and leaves Haste without one', (language) => {
    setLanguage(language);
    for (const id of POWER_IDS) {
      const markup = renderToStaticMarkup(createElement(PowerDiagram, { power: id }));
      const picture = powerPicture(id);
      if (!picture) {
        expect(id).toBe('haste');
        expect(markup).toBe('');
        continue;
      }
      expect(markup).toContain(translate(picture.caption, picture.values));
      expect(markup).toContain(`>${translate('Before')}</text>`);
      expect(markup).not.toContain('{{');
    }
  });
});
