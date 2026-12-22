import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localMatchConfig, Match } from '@neonfall/core/game';
import { computeMatchLayout } from '@/render/layout';
import { setLanguage, translate } from '@/i18n';
import * as store from '../store';
import { Hud } from './Hud';

afterEach(() => {
  setLanguage('en');
  vi.restoreAllMocks();
});

function render(
  streaks: store.MatchHudState['streaks'], playerCount = 1, width = 1440,
  chains: { combo: number; backToBack: boolean } = { combo: -1, backToBack: false },
) {
  const config = localMatchConfig({ gameMode: 'marathon', seed: 7, matchMode: playerCount === 1 ? 'solo' : 'versus', playerCount });
  const snapshot = new Match(config).snapshot();
  const hud = store.hudFromMatch(snapshot);
  const state = {
    ...store.useMatchStore.getInitialState(), ...hud, localPlayerId: 'p1', streaks,
    boards: hud.boards.map((board) => ({ ...board, ...chains })),
  };
  vi.spyOn(store, 'useMatchStore').mockImplementation((select) => select(state));
  const layout = computeMatchLayout(width, 900, snapshot.boards.map((board) => ({
    dimensions: board.dimensions, pilotCount: board.pilots.length,
  })));
  return renderToStaticMarkup(createElement(Hud, { layout }));
}

describe('streak chip', () => {
  it('shows nothing while cold', () => {
    expect(render({})).not.toContain('data-streak-tier');
    expect(render({ b1: { tier: 0, rises: 2 } })).not.toContain('data-streak-tier');
  });

  it.each([
    [1, 'Warm'], [2, 'Hot'], [3, 'On fire'],
  ] as const)('labels tier %i as %s under its own well', (tier, label) => {
    const markup = render({ b1: { tier, rises: 1 } });
    expect(markup).toContain(`data-streak-tier="${tier}"`);
    expect(markup).toContain(`aria-label="${translate(label)}"`);
    expect(markup).toContain(`>${translate(label)}</span>`);
  });

  it('marks only the board that is on a streak', () => {
    const markup = render({ b1: { tier: 0, rises: 0 }, b2: { tier: 2, rises: 1 } }, 2);
    expect(markup.match(/data-streak-tier/g)).toHaveLength(1);
    expect(markup).toContain('data-streak-tier="2"');
  });

  it('keeps compact lanes to two badges by letting the flame yield to combo and back-to-back', () => {
    const hot = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`b${index + 1}`, { tier: 2 as const, rises: 1 }]));
    const badges = (markup: string) => markup.match(/class="[^"]*badge(?!s)[^"]*"/g)?.length ?? 0;
    const both = render(hot, 6, 390, { combo: 2, backToBack: true });
    expect(both).not.toContain('data-streak-tier');
    expect(badges(both)).toBe(12);
    const combo = render(hot, 6, 390, { combo: 2, backToBack: false });
    expect(combo.match(/data-streak-tier/g)).toHaveLength(6);
    expect(badges(combo)).toBe(12);
    const roomy = render({ b1: { tier: 2, rises: 1 } }, 1, 1440, { combo: 2, backToBack: true });
    expect(roomy).toContain('data-streak-tier="2"');
  });

  it('keeps the accessible name in every language', () => {
    for (const language of ['fr', 'ja', 'ru'] as const) {
      setLanguage(language);
      const markup = render({ b1: { tier: 3, rises: 1 } });
      expect(markup).toContain(`aria-label="${translate('On fire')}"`);
      expect(translate('On fire')).not.toBe('On fire');
    }
  });
});

describe('rival alert', () => {
  it('shows a hidden-from-readers alert on a rival name after a tier-up, never on the own board', () => {
    const markup = render({ b1: { tier: 1, rises: 1 }, b2: { tier: 2, rises: 1, rival: true, alert: true } }, 2);
    expect(markup.match(/data-rival-alert/g)).toHaveLength(1);
    expect(markup).toMatch(/data-rival-alert="2"[^>]*aria-hidden="true"/);
    expect(markup).toContain(`>${translate('Hot')}</span>`);
  });

  it('stays away without a live tier-up and while the rival is cold', () => {
    expect(render({ b2: { tier: 1, rises: 0, rival: true } }, 2)).not.toContain('data-rival-alert');
    expect(render({ b2: { tier: 2, rises: 3, rival: true } }, 2)).not.toContain('data-rival-alert');
    expect(render({ b2: { tier: 0, rises: 3, rival: true, alert: true } }, 2)).not.toContain('data-rival-alert');
  });

  it('fits narrow six-player labels with the flame alone in every language', () => {
    const rivals = Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`b${index + 2}`, { tier: 3 as const, rises: 1, rival: true as const, alert: true as const }]));
    for (const language of ['en', 'fr', 'ja', 'ru'] as const) {
      setLanguage(language);
      const markup = render(rivals, 6, 390);
      expect(markup.match(/data-rival-alert="3"/g)).toHaveLength(5);
    }
  });
});
