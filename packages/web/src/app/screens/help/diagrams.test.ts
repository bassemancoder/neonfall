import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  architectPlacementProgress, architectSurface, BLUEPRINT_IDS, BLUEPRINTS, LOW_PROFILE_MAX_HEIGHT, ROOFLINE_MAX_SPREAD,
  type BlueprintId,
} from '@neonfall/core/engine/architect';
import { cellIndex, type Grid } from '@neonfall/core/engine/board';
import { createGameMode } from '@neonfall/core/engine/modes';
import { PIECE_CELL_VALUE, type PieceType } from '@neonfall/core/engine/pieces';
import { tickBoard } from '@neonfall/core/engine/reducer';
import { createBoardState, type BoardState } from '@neonfall/core/engine/state';
import { setLanguage, translate } from '@/i18n';
import { LANGUAGES } from '@/i18n/languages';
import { BoardDiagram } from './BoardDiagram';
import { BLUEPRINT_DIAGRAMS, DIAGRAM_ROWS, diagramFrames, poseCells, T_SPIN_DIAGRAM, type HelpDiagram } from './diagrams';
import { diagramGrid } from './powerDiagrams';

afterEach(() => setLanguage('en'));

/** The diagram's rows sit on the floor of a real standard well. */
function engineState(diagram: HelpDiagram): { state: BoardState; top: number } {
  let state = createBoardState({ mode: createGameMode('marathon'), seed: 1, seats: [{ playerId: 'p1' }], clearDelayTicks: 0 });
  state = tickBoard(state, [{ playerId: 'p1', actions: [] }]).state;
  const top = state.grid.dimensions.height - DIAGRAM_ROWS;
  state.grid.cells.fill(0);
  diagram.rows.forEach((row, y) => [...row].forEach((letter, x) => {
    if (letter !== '.') state.grid.cells[cellIndex(state.grid.dimensions, x, top + y)] = PIECE_CELL_VALUE[letter as PieceType];
  }));
  return { state, top };
}

function occupancy(grid: Grid, top: number): string[] {
  const { width, height } = grid.dimensions;
  return Array.from({ length: height - top }, (_, row) =>
    Array.from({ length: width }, (_, x) => (grid.cells[cellIndex(grid.dimensions, x, top + row)] ? '#' : '.')).join(''));
}

/** Plays the pictured placement through the real reducer and reports what it scored. */
function play(diagram: HelpDiagram) {
  const frames = diagramFrames(diagram);
  const { state, top } = engineState(diagram);
  const before = structuredClone(state.grid);
  const pilot = state.pilots[0]!;
  const start = frames.start;
  pilot.active = { type: start.type, rotation: start.rotation, x: start.x, y: start.y + top };
  pilot.lowestRow = top + Math.max(...poseCells(start).map((cell) => cell.y));
  let current = state;
  if (diagram.spin) {
    current = tickBoard(current, [{ playerId: 'p1', actions: [diagram.spin.turn === 'cw' ? 'rotateCw' : 'rotateCcw'] }]).state;
    const turned = current.pilots[0]!.active!;
    expect({ rotation: turned.rotation, x: turned.x, y: turned.y - top })
      .toEqual({ rotation: frames.landing.rotation, x: frames.landing.x, y: frames.landing.y });
  }
  const dropped = tickBoard(current, [{ playerId: 'p1', actions: ['hardDrop'] }]);
  const clear = dropped.events.find((event) => event.kind === 'lineClear');
  const placement = clear?.kind === 'lineClear'
    ? { lines: clear.rows.length, tSpin: clear.tSpin, perfectClear: clear.perfectClear, settledGrid: dropped.state.grid }
    : { lines: 0, tSpin: 'none' as const, perfectClear: false, settledGrid: dropped.state.grid };
  return { frames, top, before, placement, grid: dropped.state.grid };
}

function pictured(frames: ReturnType<typeof diagramFrames>): string[] {
  const rows = Array.from({ length: DIAGRAM_ROWS }, () => [...'..........']);
  for (const cell of frames.after) rows[cell.y]![cell.x] = '#';
  return rows.map((row) => row.join(''));
}

describe('help diagrams', () => {
  it('draws the full T-spin the engine scores as a T-spin double', () => {
    const { frames, top, placement, grid } = play(T_SPIN_DIAGRAM);
    expect(placement).toMatchObject({ lines: 2, tSpin: 'full' });
    expect(frames.corners).toHaveLength(3);
    expect(occupancy(grid, top)).toEqual(pictured(frames));
    expect(occupancy(grid, 0).slice(0, top).every((row) => !row.includes('#'))).toBe(true);
  });

  it.each(BLUEPRINT_IDS)('draws a %s placement that the rules credit, matching the engine board', (id: BlueprintId) => {
    const diagram = BLUEPRINT_DIAGRAMS[id];
    const { frames, top, before, placement, grid } = play(diagram);
    expect(occupancy(grid, top)).toEqual(pictured(frames));
    expect(placement.lines).toBe(frames.clearedRows.length);
    expect(architectPlacementProgress({ current: id, progress: 0 }, placement)).toBeGreaterThanOrEqual(1);
    if (id === 'roofline') {
      const surface = architectSurface(before);
      expect(surface.maxHeight - surface.minHeight).toBeGreaterThan(ROOFLINE_MAX_SPREAD);
    }
    if (id === 'lowProfile') expect(architectSurface(before).maxHeight).toBeGreaterThan(LOW_PROFILE_MAX_HEIGHT);
    if (id === 'twist') expect(placement.tSpin).toBe('full');
  });

  it('rejects a mistyped cell instead of drawing an empty one', () => {
    expect(() => diagramFrames({ ...T_SPIN_DIAGRAM, rows: T_SPIN_DIAGRAM.rows.map((row, y) => (y === 7 ? `X${row.slice(1)}` : row)) }))
      .toThrow('Bad diagram cell: X');
    expect(() => diagramGrid(['X.........', ...Array.from({ length: DIAGRAM_ROWS - 1 }, () => '..........')]))
      .toThrow('Bad diagram cell: X');
  });

  it.each(LANGUAGES)('labels and captions every picture in %s', (language) => {
    setLanguage(language);
    for (const id of BLUEPRINT_IDS) {
      const values = { total: BLUEPRINTS[id].target, spread: ROOFLINE_MAX_SPREAD, height: LOW_PROFILE_MAX_HEIGHT };
      const markup = renderToStaticMarkup(createElement(BoardDiagram, { diagram: BLUEPRINT_DIAGRAMS[id], values }));
      expect(markup).toContain(translate(BLUEPRINT_DIAGRAMS[id].caption, values));
      expect(markup).toContain(`>${translate('Before')}</text>`);
      expect(markup).toContain(`>${translate('After')}</text>`);
      expect(markup).toContain('aria-hidden="true"');
      expect(markup).not.toContain('{{');
    }
  });
});
