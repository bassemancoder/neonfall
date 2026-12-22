import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { absoluteCells, cellIndex } from '@neonfall/core/engine/board';
import {
  applyTacticsTurn, TACTICS_BLOW_BONUS, TACTICS_BOARD, TACTICS_BURN_COST, TACTICS_DANGER_ROWS, TACTICS_FINISHER_BONUS, TACTICS_OPEN_BONUS,
  TACTICS_OVERFLOW_PENALTY, TACTICS_PERFECT_CLEAR_BONUS, tacticsPlacements, type TacticsPiece,
} from '@neonfall/core/engine/tactics';
import { setLanguage, translate } from '@/i18n';
import { LANGUAGES } from '@/i18n/languages';
import { DIAGRAM_ROWS } from './diagrams';
import { TacticsDiagram } from './TacticsDiagram';
import { tacticsDiagramState, tacticsPicture, TACTICS_DIAGRAM_IDS, TACTICS_DIAGRAMS, type TacticsDiagramId } from './tacticsDiagrams';

afterEach(() => setLanguage('en'));

const cellKey = (piece: TacticsPiece) =>
  absoluteCells(piece.type, piece.rotation, piece.x, piece.y).map(({ x, y }) => `${x},${y}`).sort().join(' ');

function picture(id: TacticsDiagramId) {
  return tacticsPicture(TACTICS_DIAGRAMS[id]);
}

describe('Tactics scoring pictures', () => {
  it.each(TACTICS_DIAGRAM_IDS)('pictures %s as a legal turn the real rules score the same way', (id) => {
    const diagram = TACTICS_DIAGRAMS[id];
    const shown = picture(id);
    const placement = tacticsPlacements(shown.before, diagram.piece)
      .find((option) => cellKey(option.piece) === cellKey(shown.landing) && option.tSpin === shown.score.tSpin);
    expect(placement, 'reachable from spawn').toBeDefined();
    const base = tacticsDiagramState(diagram, shown.before);
    const state = { ...base, market: [diagram.piece, ...base.market.slice(1)] };
    const result = applyTacticsTurn(state, {
      turn: 0, pick: 0, fromHold: false, path: placement!.path, burn: diagram.burn === true, blow: diagram.blow === true,
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.outcome.awards).toEqual(shown.score.awards);
    expect(result.state.grid.cells).toEqual(shown.score.grid.cells);
    // Every pictured turn changes someone's score, so the After strip always has a badge.
    expect(shown.score.awards.some((points) => points !== 0)).toBe(true);
  });

  it('pays cell points and the finisher bonus for a single', () => {
    const { score } = picture('finisher');
    expect(score.clearedRows).toHaveLength(1);
    expect(score.bonus).toBe(TACTICS_FINISHER_BONUS[1]);
    expect(score.awards[1]).toBeGreaterThan(0);
    expect(score.holeTax).toBe(0);
  });

  it('doubles the bonus for a full T-spin double', () => {
    const { score } = picture('tSpin');
    expect(score.tSpin).toBe('full');
    expect(score.clearedRows).toHaveLength(2);
    expect(score.bonus).toBe(TACTICS_FINISHER_BONUS[2]! * 2);
  });

  it('adds the perfect clear bonus when the well empties', () => {
    const { score } = picture('perfect');
    expect(score.perfectClear).toBe(true);
    expect(score.bonus).toBe(TACTICS_FINISHER_BONUS[2]! + TACTICS_PERFECT_CLEAR_BONUS);
  });

  it('matches the worked heat example', () => {
    const { score, values } = picture('heat');
    expect(score.perfectClear).toBe(false);
    expect(score.holeTax).toBe(0);
    expect(values).toMatchObject({ yours: 12, theirs: 8, bonus: 10, total: 22 });
  });

  it('pays the pot to the finisher', () => {
    const { score } = picture('pot');
    expect(score.potWon).toBe(TACTICS_DIAGRAMS.pot.pot);
    expect(score.clearedRows).toHaveLength(1);
  });

  it('charges and marks every newly covered hole', () => {
    const { score, newHoles } = picture('holeTax');
    expect(score.newHoles).toBe(2);
    expect(newHoles).toHaveLength(2);
    expect(score.awards).toEqual([-2, 0]);
  });

  it('wipes the danger zone and charges the placer', () => {
    const shown = picture('danger');
    expect(shown.dangerRows).toBe(TACTICS_DANGER_ROWS);
    expect(picture('finisher').dangerRows).toBe(TACTICS_DANGER_ROWS - (TACTICS_BOARD.visibleHeight - DIAGRAM_ROWS));
    expect(shown.score.overflow).toBe(true);
    expect(shown.score.awards).toEqual([-TACTICS_OVERFLOW_PENALTY, 0]);
  });

  it('charges a burn that opens nothing, never the burned blocks owner', () => {
    const { score } = picture('burn');
    expect(score.burned.length).toBeGreaterThan(0);
    expect(score.opened).toBe(0);
    expect(score.awards).toEqual([-TACTICS_BURN_COST, 0]);
  });

  const keys = (cells: readonly { x: number; y: number }[], top: number) => cells.map(({ x, y }) => `${x},${y - top}`).sort();

  it('drops each block of a piece over the gap and keeps the one still resting on a block', () => {
    const { before, score, top, falling } = picture('fall');
    const at = (grid: typeof before, x: number, y: number) => grid.cells[cellIndex(grid.dimensions, x, top + y)];
    expect(keys(score.burned, top)).toEqual(['3,6', '3,7']);
    expect(keys(falling, top)).toEqual(['3,4', '3,5', '4,5']);
    expect([at(score.grid, 3, 6), at(score.grid, 3, 7), at(score.grid, 4, 6)]).toEqual([at(before, 3, 4), at(before, 3, 5), at(before, 4, 5)]);
    expect(at(score.grid, 5, 5)).toBe(at(before, 5, 5));
    expect(score.clearedRows).toHaveLength(0);
    expect(score.awards).toEqual([TACTICS_OPEN_BONUS, 0]);
  });

  it('paints fall arrows beneath the seat numbers, so falling blocks keep a readable owner', () => {
    const markup = renderToStaticMarkup(createElement(TacticsDiagram, { id: 'fall' }));
    expect(markup.indexOf('stroke="#ffe94b"')).toBeGreaterThan(-1);
    expect(markup.indexOf('stroke="#ffe94b"')).toBeLessThan(markup.indexOf('paint-order="stroke"'));
  });

  it('crumbles a hanging piece so each block lands as far as it can', () => {
    const { before, score, top, openedColumns, falling } = picture('hang');
    const at = (grid: typeof before, x: number, y: number) => grid.cells[cellIndex(grid.dimensions, x, top + y)];
    expect(keys(falling, top)).toEqual(['2,5', '3,5', '4,5', '5,5']);
    expect([at(score.grid, 2, 7), at(score.grid, 3, 6), at(score.grid, 4, 7), at(score.grid, 5, 6)])
      .toEqual([2, 3, 4, 5].map((x) => at(before, x, 5)));
    for (const x of [2, 3, 4, 5]) expect(at(score.grid, x, 5)).toBe(0);
    expect(openedColumns).toEqual([2, 3, 4, 5]);
    expect(score.awards).toEqual([TACTICS_OPEN_BONUS, 0]);
  });

  it('blows their wall blocks out, drops what lost its support and pays for fewer holes', () => {
    const { before, score, top, falling, pushedLeft, pushedRight } = picture('blow');
    const at = (grid: typeof before, x: number, y: number) => grid.cells[cellIndex(grid.dimensions, x, top + y)];
    expect(keys(score.knocked, top)).toEqual(['0,6', '0,7']);
    expect(keys(pushedLeft, top)).toEqual(['1,6', '1,7', '2,6', '2,7']);
    expect(keys(pushedRight, top)).toEqual(['5,6', '6,6']);
    expect(keys(falling, top)).toEqual(['5,5', '6,6']);
    // Their O past the gap is not part of the touching line, so it stays exactly where it was.
    for (const [x, y] of [[8, 6], [9, 6], [8, 7], [9, 7]] as const) expect(at(score.grid, x, y)).toBe(at(before, x, y));
    expect(score).toMatchObject({ blow: true, blowBonus: TACTICS_BLOW_BONUS, newHoles: 0, clearedRows: [] });
    expect(score.awards).toEqual([TACTICS_BLOW_BONUS, 0]);
  });

  it('pays a burn that opens a column', () => {
    const { score, openedColumns } = picture('open');
    expect(score.opened).toBeGreaterThan(0);
    expect(openedColumns.length).toBeGreaterThan(0);
    expect(score.awards).toEqual([TACTICS_OPEN_BONUS, 0]);
  });

  it.each(LANGUAGES)('captions every picture in %s', (language) => {
    setLanguage(language);
    for (const id of TACTICS_DIAGRAM_IDS) {
      const markup = renderToStaticMarkup(createElement(TacticsDiagram, { id }));
      expect(markup).toContain(`>${translate('Before')}</text>`);
      expect(markup).toContain('<figcaption>');
      expect(markup).not.toContain('{{');
    }
  });
});
