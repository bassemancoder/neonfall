import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localMatchConfig, Match, type LocalMatchRequest } from '@neonfall/core/game';
import { GAME_MODE_IDS } from '@neonfall/core/engine/modes';
import { BLUEPRINTS, LOW_PROFILE_MAX_HEIGHT, ROOFLINE_MAX_SPREAD, type BlueprintId } from '@neonfall/core/engine/architect';
import { translate } from '@/i18n';
import { architectHeaderLayout, computeMatchLayout } from '@/render/layout';
import { DEFAULT_INPUT_SETTINGS } from '@/input/settings';
import { BLUEPRINT_DIAGRAMS } from '../screens/help/diagrams';
import * as store from '../store';
import { Hud } from './Hud';
import { MatchOverOverlay, OnlineMenuOverlay, PauseOverlay } from './Overlay';
import { blueprintName } from '../architectLabels';

afterEach(() => vi.restoreAllMocks());

const variants: Partial<LocalMatchRequest>[] = [
  { matchMode: 'solo', playerCount: 1 },
  { matchMode: 'coop', playerCount: 4 },
  { matchMode: 'coop', playerCount: 4, extended: true },
  { matchMode: 'versus', playerCount: 4 },
  { matchMode: 'versusWar', playerCount: 4 },
  { matchMode: 'versusWar', playerCount: 4, powers: true },
  { matchMode: 'teamWar', playerCount: 4, playerOrder: [2, 3, 0, 1] },
];

function fixture(variant: Partial<LocalMatchRequest>, owner: string | null = null) {
  const match = new Match(localMatchConfig({ gameMode: 'architect', seed: 7, matchMode: 'solo', playerCount: 1, ...variant }));
  const snapshot = match.snapshot();
  snapshot.boards.forEach((board, index) => {
    if (board.architect) board.architect = { ...board.architect, speedBonus: 300 + index, completed: index };
  });
  const state = { ...store.useMatchStore.getInitialState(), ...store.hudFromMatch(snapshot), localPlayerId: owner };
  vi.spyOn(store, 'useMatchStore').mockImplementation((select) => select(state));
  return { snapshot, state, match };
}

describe('per-well Architect presentation', () => {
  it.each([
    ...GAME_MODE_IDS.filter((gameMode) => gameMode !== 'architect')
      .map((gameMode) => ({ gameMode, matchMode: 'solo' as const, playerCount: 1 })),
    ...variants.slice(1).map((variant) => ({ ...variant, gameMode: 'marathon' as const })),
  ])('does not add an implicit status/live region to ordinary play: %j', (variant) => {
    const { snapshot, state } = fixture(variant, 'p1');
    const layout = computeMatchLayout(390, 700, snapshot.boards.map((board) => ({
      dimensions: board.dimensions, pilotCount: board.pilots.length,
    })));
    const render = () => renderToStaticMarkup(createElement(Hud, { layout }));
    expect(render()).not.toContain('<output');
    expect(render()).not.toContain('aria-live=');
    state.architectAnnouncement = { kind: 'complete', boardId: snapshot.boards[0]!.boardId, blueprint: 'foundation', reward: 500, tick: 1 };
    expect(render()).not.toContain('<output');
    expect(render()).not.toContain('complete!');
  });

  it.each(variants)('shows each well once and does not take over statistics selectors: %j', (variant) => {
    const { snapshot, state } = fixture(variant, 'p1');
    const layout = computeMatchLayout(390, 700, snapshot.boards.map((board) => ({
      dimensions: board.dimensions, pilotCount: board.pilots.length,
      gutter: snapshot.matchMode === 'versusWar' || snapshot.matchMode === 'teamWar',
    })));
    const markup = renderToStaticMarkup(createElement(Hud, { layout, online: true }));
    expect(markup.match(/data-testid="architect-panel"/g)).toHaveLength(state.boards.length);
    expect(markup.match(/data-board-id=/g)).toHaveLength(state.boards.length);
    for (const board of state.boards) {
      expect(markup).toContain(`data-architect-board-id="${board.boardId}"`);
      expect(markup).toContain(`data-speed-bonus="${board.architect!.speedBonus}"`);
    }
    expect(markup.match(/aria-live="polite"/g)).toHaveLength(1);
    expect(markup).toMatch(/<output[^>]*aria-live="polite"[^>]*><\/output>/);
    expect(markup).toContain('Match time');
  });

  it.each(['pause', 'online', 'results'] as const)('keeps all shared-team details and names in %s', (kind) => {
    const { state, match } = fixture(variants[6]!, 'p1');
    const audio = { settings: DEFAULT_INPUT_SETTINGS, onSettingsChange: () => undefined };
    const markup = renderToStaticMarkup(kind === 'pause'
      ? createElement(PauseOverlay, { ...audio, architectBoards: state.boards, onResume: () => undefined, onQuit: () => undefined })
      : kind === 'online'
        ? createElement(OnlineMenuOverlay, { ...audio, architectBoards: state.boards, spectator: true, onClose: () => undefined, onLeave: () => undefined })
        : createElement(MatchOverOverlay, {
          mode: 'architect', matchMode: 'teamWar', solo: false, outcome: match.outcome(),
          best: null, isRecord: false, onRestart: () => undefined, architectBoards: state.boards,
        }));
    expect(markup.match(/data-testid="architect-details"/g)).toHaveLength(2);
    expect(markup.match(/data-pad-scroll/g)!.length).toBeGreaterThanOrEqual(2);
    state.boards.forEach((board, index) => {
      expect(markup).toContain(`Well ${index + 1}: ${board.players.map((player) => player.name).join(' / ')}`);
      expect(markup).toContain(`data-architect-board-id="${board.boardId}"`);
      expect(markup).toContain(`Speed bonus +${300 + index}`);
    });
    if (kind === 'online') {
      expect(markup).toContain('The match continues while this menu is open.');
      expect(markup).not.toContain('The clock is stopped.');
    }
    const caption = (id: BlueprintId) => translate(BLUEPRINT_DIAGRAMS[id].caption, {
      total: BLUEPRINTS[id].target, spread: ROOFLINE_MAX_SPREAD, height: LOW_PROFILE_MAX_HEIGHT,
    });
    if (kind === 'results') {
      expect(markup).not.toContain('data-diagram');
    } else {
      expect(markup.match(/data-diagram/g)).toHaveLength(state.boards.length);
      for (const board of state.boards) expect(markup).toContain(caption(board.architect!.current));
    }
  });

  it('announces the owned team rather than the first displayed team and ignores snapshot-only catch-up', () => {
    const { snapshot, state } = fixture(variants[6]!, 'p1');
    const events = snapshot.boards.map((board, index) => ({
      boardId: board.boardId, events: [{ kind: 'blueprintComplete' as const, playerId: board.pilots[0]!.playerId,
        blueprint: index === 0 ? 'foundation' as const : 'tower' as const, reward: 600 + index }],
    }));
    const owned = store.architectAnnouncement(snapshot, events, 'p1');
    expect(owned).toMatchObject({ boardId: snapshot.boards[1]!.boardId, blueprint: 'tower', reward: 601 });
    expect(store.architectAnnouncement(snapshot, events, null)).toMatchObject({ boardId: snapshot.boards[0]!.boardId, blueprint: 'foundation' });
    expect(store.architectAnnouncement(snapshot, [], 'p1')).toBeNull();
    state.architectAnnouncement = owned;
    const layout = computeMatchLayout(390, 700, snapshot.boards.map((board) => ({ dimensions: board.dimensions, pilotCount: 2 })));
    const markup = renderToStaticMarkup(createElement(Hud, { layout, online: true }));
    expect(markup).toContain(`${blueprintName('tower')} complete! +601`);
    expect(markup).not.toContain(`${blueprintName('foundation')} complete! +600`);
    expect(markup.match(/complete! \+601/g)).toHaveLength(1);
    expect(markup.match(/aria-live="polite"/g)).toHaveLength(1);
    expect(markup).toMatch(/<output[^>]*aria-live="polite"[^>]*><span>Tower complete! \+601<\/span><\/output>/);
  });

  it('announces an expiry on the owned well and prefers the later event in the same batch', () => {
    const { snapshot, state } = fixture(variants[6]!, 'p1');
    const owned = snapshot.boards[1]!;
    const expiry = { kind: 'blueprintExpired' as const, playerId: null, blueprint: 'twist' as const, penalty: 250 };
    const complete = { kind: 'blueprintComplete' as const, playerId: owned.pilots[0]!.playerId,
      blueprint: 'tower' as const, reward: 600 };
    expect(store.architectAnnouncement(snapshot, [{ boardId: owned.boardId, events: [expiry] }], 'p1'))
      .toMatchObject({ kind: 'expired', boardId: owned.boardId, blueprint: 'twist', penalty: 250 });
    // A completion after an expiry in one batch is the message the pilot should hear.
    expect(store.architectAnnouncement(snapshot, [{ boardId: owned.boardId, events: [expiry, complete] }], 'p1'))
      .toMatchObject({ kind: 'complete', blueprint: 'tower', reward: 600 });
    expect(store.architectAnnouncement(snapshot, [{ boardId: snapshot.boards[0]!.boardId, events: [expiry] }], 'p1')).toBeNull();

    state.architectAnnouncement = { kind: 'expired', boardId: owned.boardId, blueprint: 'twist', penalty: 250, tick: 9 };
    const layout = computeMatchLayout(390, 700, snapshot.boards.map((board) => ({ dimensions: board.dimensions, pilotCount: 2 })));
    const markup = renderToStaticMarkup(createElement(Hud, { layout, online: true }));
    expect(markup).toContain(`${blueprintName('twist')} expired. -250`);
    expect(markup).not.toContain('complete!');
  });

  it.each([[320, 240], [320, 320], [320, 568], [320, 640], [320, 700], [375, 656], [375, 667], [390, 700],
    [390, 844], [414, 736], [480, 320], [568, 320], [1440, 900], [667, 375], [844, 390]])(
    'renders priority status and exact statistics for all four focused wells at %sx%s', (width, height) => {
      const { snapshot, state } = fixture({ matchMode: 'versus', playerCount: 4 }, 'p1');
      state.boards.forEach((board, index) => { board.score = 1200 + index; board.lines = 2 + index; board.level = 1; });
      const layout = computeMatchLayout(width!, height!, snapshot.boards.map((board) => ({
        dimensions: board.dimensions, pilotCount: 1,
      })), 2, 0);
      const markup = renderToStaticMarkup(createElement(Hud, { layout }));
      expect(markup.match(/data-testid="architect-panel"/g)).toHaveLength(4);
      expect(markup).not.toContain('details-only');
      expect(markup).not.toContain('unplaced');
      for (const [index, board] of state.boards.entries()) {
        const header = architectHeaderLayout(layout, index);
        const stats = markup.match(new RegExp(`<div[^>]*data-board-id="${board.boardId}"[^>]*>`))![0];
        expect(stats).toContain(`data-architect-stats-inset="${header.statsInset}"`);
        expect(stats).toContain(`top:${header.stats.y}px`);
        expect(stats).toContain(`height:${header.stats.height}px`);
        expect(stats).toContain(`grid-template-rows:${header.scoreHeight}px ${header.detailsHeight}px`);
        const details = markup.match(new RegExp(`<div[^>]*data-board-id="${board.boardId}"[\\s\\S]*?<div[^>]*data-stat-row="details"[^>]*>`))![0];
        expect(details).toContain(`line-height:${header.detailsHeight}px`);
        expect(markup).toContain(`data-stat="score">${(1200 + index).toLocaleString('en')}</span>`);
        expect(markup).toContain(`data-stat="lines">${2 + index}</span>`);
      }
      expect(markup.match(/data-stat-row="score"/g)).toHaveLength(4);
      expect(markup.match(/data-stat-row="details"/g)).toHaveLength(4);
    },
  );
});
