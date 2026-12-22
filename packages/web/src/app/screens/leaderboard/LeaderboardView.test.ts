import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { DailyLeaderboardPage, LeaderboardPage } from '@neonfall/core/net';
import { setLanguage } from '@/i18n';
import { filterLeaderboardEntries, LeaderboardView, selectDailyPersonalEntry, type LeaderboardFilters } from './LeaderboardView';
import { LeaderboardTable } from './LeaderboardTable';

afterEach(() => setLanguage('en'));

const entries: LeaderboardPage['entries'] = [
  { rank: 1, isMine: false, name: 'Alex', country: 'CA', playerCount: 1, score: 300, lines: 40, level: 4,
    elapsedTicks: 1200, piecesPlaced: 100, createdAt: 1, source: 'local', controlType: 'keyboard', blockGeometry: 'planar',
    replayId: '00000000-0000-4000-8000-000000000001' },
  { rank: 2, isMine: true, name: 'Blair', country: 'GB', playerCount: 1, score: 200, lines: 40, level: 4,
    elapsedTicks: 1800, piecesPlaced: 100, createdAt: 2, source: 'online', controlType: 'gamepad', blockGeometry: 'planar' },
  { rank: 3, isMine: false, name: 'Casey', country: 'FR', playerCount: 1, score: 100, lines: 40, level: 4,
    elapsedTicks: 2400, piecesPlaced: 100, createdAt: 3, source: 'online', controlType: 'touch', blockGeometry: 'projected3d' },
  { rank: 4, isMine: false, name: 'Dee', country: 'US', playerCount: 1, score: 50, lines: 40, level: 4,
    elapsedTicks: 3000, piecesPlaced: 100, createdAt: 4, source: 'local', controlType: 'unknown', blockGeometry: 'planar' },
];

describe('reusable leaderboard view', () => {
  it.each([
    ['en', 'Unknown country', 'Unknown'], ['fr', 'Pays inconnu', 'Inconnue'],
    ['ja', '国不明', '不明'], ['ru', 'Страна неизвестна', 'Неизвестен'],
  ] as const)('distinguishes unknown countries from unknown input in %s without changing metadata', (language, country, input) => {
    setLanguage(language);
    const rows = [{ ...entries[3], country: 'XX' }];
    const original = structuredClone(rows);
    const markup = renderToStaticMarkup(createElement(LeaderboardView, {
      entries: rows, mode: 'marathon',
      filtering: { value: { controlType: 'unknown' }, onChange: () => undefined },
    }));
    expect(markup).toContain(`<abbr title="${country}">XX</abbr>`);
    expect(markup).toContain(`<option value="unknown" selected="">${input}</option>`);
    expect(markup).toContain('data-score-input="unknown"');
    expect(rows).toEqual(original);
  });

  it.each([
    [{ controlType: 'all' }, [1, 2, 3, 4]],
    [{ controlType: 'keyboard' }, [1]],
    [{ controlType: 'gamepad' }, [2]],
    [{ controlType: 'touch' }, [3]],
    [{ controlType: 'unknown' }, [4]],
  ] satisfies Array<[LeaderboardFilters, number[]]>)('filters %j without reranking or mutating entries', (filters, ranks) => {
    const original = structuredClone(entries);
    expect(filterLeaderboardEntries(entries, filters).map((entry) => entry.rank)).toEqual(ranks);
    expect(entries).toEqual(original);
  });

  it('filters geometry with Input without reranking, whatever the source', () => {
    expect(filterLeaderboardEntries(entries, { controlType: 'all', blockGeometry: 'projected3d' })
      .map((entry) => entry.rank)).toEqual([3]);
    expect(filterLeaderboardEntries(entries, { controlType: 'touch', blockGeometry: 'projected3d' })
      .map((entry) => entry.rank)).toEqual([3]);
    expect(filterLeaderboardEntries(entries, { controlType: 'keyboard', blockGeometry: 'projected3d' })).toEqual([]);
    expect(filterLeaderboardEntries(entries, { controlType: 'all', blockGeometry: 'planar' })
      .map((entry) => entry.rank)).toEqual([1, 2, 4]);
  });

  it('offers Input and Geometry filters but no Source filter', () => {
    const markup = renderToStaticMarkup(createElement(LeaderboardView, {
      entries, mode: 'marathon', showSource: true,
      filtering: { value: { controlType: 'all', blockGeometry: 'all' }, onChange: () => undefined },
    }));
    expect(markup).toContain('aria-label="Input"');
    expect(markup).toContain('aria-label="Geometry"');
    expect(markup).not.toContain('aria-label="Source"');
    expect(markup).toContain('data-score-source="local"');
    expect(markup).toContain('data-score-source="online"');
  });

  it('accepts supplied controls and rows without ordinary-board fetching or selectors', () => {
    const markup = renderToStaticMarkup(createElement(LeaderboardView, {
      entries, mode: 'sprint', controls: createElement('div', null, 'Supplied date controls'),
    }));
    expect(markup).toContain('Supplied date controls');
    expect(markup).toContain('Time');
    expect(markup).toContain('0:20.00');
    expect(markup).not.toContain('<select');
    expect(markup).not.toContain('Match type');
    expect(markup).not.toContain('data-score-source');
  });

  it('keeps source indicators opt-in so existing table consumers remain unchanged', () => {
    const rowsWithoutSource = entries.map(({ source: _source, ...entry }) => entry);
    const markup = renderToStaticMarkup(createElement(LeaderboardTable, { entries: rowsWithoutSource, mode: 'ultra' }));
    expect(markup).not.toContain('data-score-source');
    const ordinary = renderToStaticMarkup(createElement(LeaderboardView, { entries, mode: 'ultra', showSource: true }));
    expect(ordinary).toContain('data-score-source="local"');
    expect(ordinary).toContain('data-score-source="online"');
    expect(ordinary).not.toContain('data-score-source="unknown"');
    expect(ordinary).toContain('Controller');
      expect(ordinary).toContain('data-score-geometry="projected3d"');
  });

  it('does not promote a filtered row to the overall leader or expose its replay action', () => {
    const markup = renderToStaticMarkup(createElement(LeaderboardView, {
      entries, mode: 'marathon', showSource: true, onWatchLeader: () => undefined,
      filtering: { value: { controlType: 'gamepad' }, onChange: () => undefined },
    }));
    expect(markup).toContain('<td>2</td>');
    expect(markup).not.toContain('<td>3</td>');
    expect(markup).not.toContain('Watch #1');
    expect(markup).not.toContain('title="Alex"');
  });

  it('shares input-only Daily filters without source metadata or promoting another replay', () => {
    const daily: DailyLeaderboardPage['entries'] = entries.map(({ source: _source, ...entry }) => entry);
    const original = structuredClone(daily);
    for (const [controlType, ranks] of [
      ['all', [1, 2, 3, 4]], ['keyboard', [1]], ['touch', [3]], ['gamepad', [2]], ['unknown', [4]],
    ] as const) {
      expect(filterLeaderboardEntries(daily, { controlType }).map((entry) => entry.rank)).toEqual(ranks);
    }
    expect(daily).toEqual(original);
    const render = (controlType: LeaderboardFilters['controlType']) => renderToStaticMarkup(createElement(LeaderboardView, {
      entries: daily, mode: 'ultra', onWatchLeader: () => undefined,
      filtering: { value: { controlType }, onChange: () => undefined, includeGeometry: false },
    }));
    const touch = render('touch');
    expect(touch).toContain('aria-label="Input"');
    expect(touch).not.toContain('aria-label="Source"');
    expect(touch).not.toContain('aria-label="Geometry"');
    expect(touch).not.toContain('data-score-source');
    expect(touch).toContain('<td>3</td>');
    expect(touch).not.toContain('Watch #1');
    expect(render('keyboard')).toContain('Watch #1 replay by Alex');
  });

  it('matches explicit Daily Unknown input without inventing a source', () => {
    const { source: _source, ...daily } = entries[3]!;
    const filtered = filterLeaderboardEntries([daily], { controlType: 'unknown' });
    expect(filtered).toEqual([daily]);
    expect(filtered[0]).not.toHaveProperty('source');
    expect(filtered[0]).toHaveProperty('controlType', 'unknown');
    const markup = renderToStaticMarkup(createElement(LeaderboardView, { entries: filtered, mode: 'marathon' }));
    expect(markup).toContain('Unknown');
    expect(markup).not.toContain('data-score-source');
  });

  it('selects a personal input best by overall rank without fetching, reranking or changing rows', () => {
    const own: DailyLeaderboardPage['own'] = entries.map(({ source: _source, replayId: _replayId, ...entry }) => ({
      ...entry, name: 'Alex', isMine: true, rank: entry.rank + 250,
    })).reverse();
    const original = structuredClone(own);
    expect(selectDailyPersonalEntry(own, 'all')).toEqual(own[3]);
    expect(selectDailyPersonalEntry(own, 'keyboard')?.rank).toBe(251);
    expect(selectDailyPersonalEntry(own, 'gamepad')?.rank).toBe(252);
    expect(selectDailyPersonalEntry(own, 'touch')?.rank).toBe(253);
    expect(selectDailyPersonalEntry(own, 'unknown')?.rank).toBe(254);
    expect(selectDailyPersonalEntry(own.filter((entry) => entry.controlType !== 'touch'), 'touch')).toBeNull();
    expect(selectDailyPersonalEntry([], 'all')).toBeNull();
    expect(own).toEqual(original);
  });

  it('renders all input-specific own rows independently under the same public name', () => {
    const own = entries.map((entry) => ({ ...entry, name: 'Alex', isMine: true }));
    const markup = renderToStaticMarkup(createElement(LeaderboardView, { entries: own, mode: 'marathon', showSource: true }));
    expect(markup.match(/title="Alex"/g)).toHaveLength(4);
    for (const controlType of ['keyboard', 'touch', 'gamepad', 'unknown']) {
      expect(markup).toContain(`data-score-input="${controlType}"`);
    }
    expect(filterLeaderboardEntries(own, { controlType: 'touch' })).toEqual([own[2]]);
  });

  it('uses caller loading and refresh content within the shared status panel', () => {
    const loading = renderToStaticMarkup(createElement(LeaderboardView, {
      entries: [], mode: 'ultra', loading: true, loadingMessage: 'Loading standings...',
    }));
    expect(loading).toContain('Loading standings...');
    expect(loading).toContain('aria-busy="true"');
    const error = renderToStaticMarkup(createElement(LeaderboardView, {
      entries: [], mode: 'ultra', error: createElement('button', { type: 'button' }, 'Refresh daily challenge'),
    }));
    expect(error).toContain('role="status"');
    expect(error).toContain('<button type="button">Refresh daily challenge</button>');
    expect(error).not.toContain('<table');
  });

  it('distinguishes loading, unavailable, empty-board and filtered-empty states', () => {
    const render = (props: Partial<Parameters<typeof LeaderboardView>[0]>) => renderToStaticMarkup(createElement(LeaderboardView, {
      entries, mode: 'marathon', ...props,
    }));
    expect(render({ loading: true })).toContain('aria-busy="true"');
    expect(render({ loading: true })).not.toContain('<table');
    expect(render({ error: 'Unavailable' })).toContain('Unavailable');
    expect(render({ error: 'Unavailable' })).not.toContain('<table');
    expect(render({ entries: [], emptyMessage: 'No scores yet' })).toContain('No scores yet');
    expect(render({ filtering: { value: { controlType: 'keyboard', blockGeometry: 'projected3d' }, onChange: () => undefined } }))
      .toContain('No results match these filters.');
  });
});