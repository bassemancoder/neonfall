import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Match, soloMatchConfig, teamWarMatchConfig, versusMatchConfig, type MatchMode } from '@neonfall/core/game';
import { DEFAULT_INPUT_SETTINGS } from '@/input/settings';
import { setLanguage, translate } from '@/i18n';
import { computeMatchLayout } from '@/render/layout';
import * as store from '../store';
import { Hud } from './Hud';
import { GameStartupOverlay, MatchOverOverlay, OnlineMenuOverlay, PauseOverlay, ReplayMenuOverlay } from './Overlay';

it('keeps HUD completion text separate from the uppercase canvas label', () => {
  const snapshot = new Match(soloMatchConfig({ gameMode: 'ultra', seed: 7 })).snapshot();
  snapshot.boards[0].status = 'gameOver';
  snapshot.boards[0].endReason = 'timeUp';
  const state = { ...store.useMatchStore.getInitialState(), ...store.hudFromMatch(snapshot) };
  const hook = vi.spyOn(store, 'useMatchStore').mockImplementation((select) => select(state));
  const layout = computeMatchLayout(320, 640, [{ dimensions: snapshot.boards[0].dimensions, pilotCount: 1 }]);
  try {
    for (const [language, status, canvas] of [
      ['en', 'done', 'DONE'], ['fr', 'terminé', 'FINI'], ['ja', '完了', '完了'], ['ru', 'готово', 'ГОТОВО'],
    ] as const) {
      setLanguage(language);
      const markup = renderToStaticMarkup(createElement(Hud, { layout }));
      expect(markup).toContain(`>${status}</span>`);
      expect(translate('DONE')).toBe(canvas);
      if (status !== canvas) expect(markup).not.toContain(`>${canvas}</span>`);
    }
  } finally {
    hook.mockRestore();
    setLanguage('en');
  }
});

describe('in-game audio menus', () => {
  const audio = {
    settings: { ...DEFAULT_INPUT_SETTINGS, music: true, sound: false },
    onSettingsChange: () => undefined,
  };

  it.each(['en', 'fr', 'ja', 'ru'] as const)('labels replay Menu closing as Back rather than unconditional Resume in %s', (language) => {
    setLanguage(language);
    try {
      const markup = renderToStaticMarkup(createElement(ReplayMenuOverlay, {
        ...audio, architectBoards: [], onClose: () => undefined, onExit: () => undefined,
      }));
      expect(markup).toContain('data-testid="replay-menu"');
      expect(markup).toContain('data-replay-menu-close');
      expect(markup).toContain(`>${translate('Back to replay')}</button>`);
      expect(markup).toContain(`>${translate('Exit replay')}</button>`);
      expect(markup).not.toContain(`>${translate('Resume')}</button>`);
      expect(markup).toContain('id="replay-music"');
      expect(markup).not.toContain('data-leaderboard=');
    } finally {
      setLanguage('en');
    }
  });

  it.each([false, true])('offers local audio and leaving without claiming to pause online (spectator=%s)', (spectator) => {
    const markup = renderToStaticMarkup(createElement(OnlineMenuOverlay, {
      ...audio, spectator, onClose: () => undefined, onLeave: () => undefined,
    }));
    expect(markup).toContain('Match menu');
    expect(markup).toContain('The match continues while this menu is open.');
    expect(markup).toContain(spectator ? 'Back to watching' : 'Back to match');
    expect(markup).toContain(spectator ? 'Stop watching' : 'Leave match');
    expect(markup).toContain('id="online-music"');
    expect(markup).toContain('id="online-sound"');
    expect(markup.match(/role="switch"/g)).toHaveLength(2);
    expect(markup.match(/checked=""/g)).toHaveLength(1);
    expect(markup).not.toContain('Paused');
    expect(markup).not.toContain('Restart');
    expect(markup).not.toContain('data-online-say');
  });

  it('offers Say between returning and leaving only when the room accepts presets', () => {
    const markup = renderToStaticMarkup(createElement(OnlineMenuOverlay, {
      ...audio, spectator: false, onClose: () => undefined, onLeave: () => undefined, onSay: () => undefined,
    }));
    const back = markup.indexOf('Back to match');
    const say = markup.indexOf('data-online-say');
    expect(say).toBeGreaterThan(back);
    expect(markup.indexOf('Leave match')).toBeGreaterThan(say);
    expect(markup).toMatch(/data-online-say="true"[^>]*aria-haspopup="dialog"[^>]*>Say</);
  });

  describe('local results replay action', () => {
    it('keeps Architect summary, ordinary records, ranks, bounded replay and review', () => {
      const match = new Match(soloMatchConfig({ gameMode: 'architect', seed: 7 }));
      const architect = { ...match.snapshot().boards[0].architect!, current: 'foundation' as const,
        next: 'tower' as const, target: 6, completed: 3, progress: 4 };
      const markup = renderToStaticMarkup(createElement(MatchOverOverlay, {
        mode: 'architect', matchMode: 'solo', solo: true, architect,
        outcome: match.outcome(), best: { score: 999, lines: 10, elapsedTicks: 600 },
        isRecord: true, rank: 1, scoreStatus: 'Score saved.',
        onRestart: () => undefined, onQuit: () => undefined,
        onWatchReplay: null, replayError: 'missing',
      }));
      expect(markup).toContain('Architect');
      expect(markup).not.toContain('Prototype');
      expect(markup).toContain('Blueprints completed: 3');
      expect(markup).toContain('Blueprint: Foundation');
      expect(markup).toContain('Progress 4 / 6');
      expect(markup).toContain('Base 500');
      expect(markup).toContain('Play again');
      expect(markup).toContain('>Back</button>');
      expect(markup).toContain('See the board');
      expect(markup).toContain('>Replay</button>');
      expect(markup).not.toContain('Replay with match code');
      expect(markup).toContain('The replay could not be recorded.');
      expect(markup).toContain('<dt>Best</dt>');
      expect(markup).toContain('new best');
      expect(markup).toContain('in the world');
      expect(markup).toContain('Score saved.');
    });

    it.each(['ready', 'limit', 'missing', 'memory', 'unreceived', 'absent'] as const)('renders the %s recording state without replacing other actions', (state) => {
      const markup = renderToStaticMarkup(createElement(MatchOverOverlay, {
        mode: 'marathon', matchMode: 'solo', solo: true,
        outcome: new Match(soloMatchConfig({ gameMode: 'marathon', seed: 7 })).outcome(),
        best: null, isRecord: false, onRestart: () => undefined, onQuit: () => undefined,
        ...(state === 'absent' ? {} : { onWatchReplay: state === 'ready' ? () => undefined : null }),
        ...(state !== 'ready' && state !== 'absent' ? { replayError: state } : {}),
      }));
      expect(markup).toContain('Play again');
      expect(markup).toContain('>Back</button>');
      expect(markup).not.toContain('match code');
      expect(markup).toContain('See the board');
      expect(markup.includes('>Replay</button>')).toBe(state !== 'absent');
      expect(markup.includes('aria-describedby="local-replay-error"')).toBe(state !== 'ready' && state !== 'absent');
      if (state === 'limit') expect(markup).toContain('exceeded 60 minutes or 120,000 input frames');
      if (state === 'missing') expect(markup).toContain('The replay could not be recorded.');
      if (state === 'memory') expect(markup).toContain('too long to keep on this device');
      if (state === 'unreceived') expect(markup).toContain('this device did not receive this game');
    });

    /** A match ends under the player's own drop presses, so the next one must not restart it. */
    it.each(['solo', 'versus', 'teamWar'] as const)('opens %s results on the score instead of a button', (matchMode) => {
      const markup = resultsMarkup(matchMode);
      expect(markup.match(/data-pad-initial/g)).toHaveLength(1);
      const tag = markup.match(/<[^>]*data-pad-initial[^>]*>/)![0];
      expect(tag).toContain('data-results-scroll');
      expect(tag).toContain('aria-label="Player statistics"');
      expect(tag.startsWith('<div')).toBe(true);
      expect(markup).toContain('<dt>Score</dt>');
      expect(markup).toContain('Play again');
    });
  });

  it('offers Retry first, then an unranked game, when a ranked start cannot reach the leaderboard', () => {
    const markup = renderToStaticMarkup(createElement(GameStartupOverlay, {
      error: null, onRetry: () => undefined, onQuit: () => undefined, onPlayUnranked: () => undefined,
    }));
    expect(markup).toContain('>Leaderboard unavailable</h2>');
    expect(markup).toContain('role="alert">Couldn&#x27;t reach the leaderboard server. Retry, or play this game unranked.</p>');
    expect([...markup.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((button) => button[1])).toEqual(['Retry', 'Play unranked', 'Back']);
    expect(markup.match(/data-pad-initial/g)).toHaveLength(1);
    expect(markup).toMatch(/<button[^>]*data-pad-initial[^>]*>Retry<\/button>/);
    const waiting = renderToStaticMarkup(createElement(GameStartupOverlay, { error: null, onRetry: () => undefined, onQuit: () => undefined }));
    expect(waiting).toContain('>Starting game</h2>');
    expect(waiting).not.toContain('Play unranked');
  });

  it('keeps the existing local pause controls', () => {
    const markup = renderToStaticMarkup(createElement(PauseOverlay, {
      ...audio, onResume: () => undefined, onQuit: () => undefined,
    }));
    expect(markup).toContain('Paused');
    expect(markup).toContain('The clock is stopped.');
    expect(markup).toContain('Resume');
    expect(markup).toContain('Quit to menu');
    expect(markup).toContain('id="pause-music"');
    expect(markup).toContain('id="pause-sound"');
  });

  it('puts full Architect details in pause without adding gameplay controls', () => {
    const snapshot = new Match(soloMatchConfig({ gameMode: 'architect', seed: 7 })).snapshot();
    const architect = { ...snapshot.boards[0].architect!, completed: 2,
      lastCompletion: { blueprint: 'foundation' as const, reward: 750, tick: 1800 } };
    const markup = renderToStaticMarkup(createElement(PauseOverlay, {
      ...audio, architect, onResume: () => undefined, onQuit: () => undefined,
    }));
    expect(markup).toContain('data-testid="architect-details"');
    expect(markup).toContain('Clear 2 or more lines at once, 2 times.');
    expect(markup).toContain('Base 500');
    expect(markup).toContain('Blueprints completed: 2');
    expect(markup).toContain('Foundation complete! +750');
    expect(markup).toContain('Resume');
    expect(markup).toContain('Quit to menu');
    expect(markup).not.toContain('data-testid="architect-panel"');
  });
});

function resultsMarkup(matchMode: MatchMode, zero = false, legacy = false): string {
  const outcome = new Match(versusMatchConfig({
    gameMode: 'marathon', seed: 7, playerCount: 2,
  })).outcome();
  if (!zero) {
    Object.assign(outcome.results[0]!, { attackSent: 999, garbageSent: 1234, garbageReceived: 56 });
    Object.assign(outcome.results[1]!, { attackSent: 888, garbageSent: 56, garbageReceived: 1234 });
  }
  if (legacy) {
    for (const result of outcome.results) {
      Reflect.deleteProperty(result, 'garbageSent');
      Reflect.deleteProperty(result, 'garbageReceived');
    }
  }
  return renderToStaticMarkup(createElement(MatchOverOverlay, {
    mode: 'marathon', matchMode, outcome, solo: matchMode === 'solo',
    best: null, isRecord: false, onRestart: () => undefined,
  }));
}

describe('versus results garbage totals', () => {
  it.each([false, true].flatMap((draw) => [false, true].flatMap((ranked) =>
    (['local', 'online'] as const).map((scoreSource) => ({ draw, ranked, scoreSource })),
  )))('shows $scoreSource team results with ranked=$ranked and draw=$draw', ({ draw, ranked, scoreSource }) => {
    const match = new Match(teamWarMatchConfig({ gameMode: 'marathon', seed: 5, playerCount: 4 }));
    for (let tick = 0; tick < 600 && !match.finished; tick++) {
      match.enqueue('p1', ['hardDrop']);
      if (draw) match.enqueue('p3', ['hardDrop']);
      match.advance();
    }
    const markup = renderToStaticMarkup(createElement(MatchOverOverlay, {
      mode: 'marathon', matchMode: 'teamWar', outcome: match.outcome(), solo: false,
      best: null, isRecord: false, scoreScope: 'teamWar', scoreSource,
      rank: ranked ? 4 : null, scoreStatus: ranked ? 'Saved' : null, botAssisted: !ranked,
      onRestart: () => undefined,
    }));
    expect(markup).toContain(draw ? 'Draw' : 'Team B wins');
    expect(markup).toContain('aria-label="Team results"');
    expect(markup).toContain('Team A');
    expect(markup).toContain('Team B');
    expect(markup).toContain('See the board');
    expect(markup).not.toContain('in the world');
    if (ranked) {
      const owner = scoreSource === 'local' ? 'P1 team' : 'Host team';
      expect(markup).toContain(`${owner} #4 in Team War 2v2`);
      expect(markup).toContain(`${owner}: Saved`);
      expect(markup).not.toContain('CPU substitute used');
    } else {
      expect(markup).not.toContain('#4');
      expect(markup).not.toContain('Saved');
      expect(markup).toContain('CPU substitute used. This round is unranked.');
    }
  });

  it.each(['versus', 'versusWar'] as const)('shows each player totals in %s', matchMode => {
    const markup = resultsMarkup(matchMode);
    expect(markup.match(/Total lines sent/g)).toHaveLength(1);
    expect(markup.match(/Total lines received/g)).toHaveLength(1);
    expect(markup).toContain('<dt>Total lines sent</dt><dd>1,234</dd>');
    expect(markup).toContain('<dt>Total lines received</dt><dd>56</dd>');
  });

  it('shows zero totals rather than omitting them', () => {
    const markup = resultsMarkup('versusWar', true);
    expect(markup).toContain('<dt>Total lines sent</dt><dd>0</dd>');
    expect(markup).toContain('<dt>Total lines received</dt><dd>0</dd>');
  });

  it('reports unavailable counters from older online shards without breaking results', () => {
    const markup = resultsMarkup('versusWar', false, true);
    expect(markup.match(/<dd>Unavailable<\/dd>/g)).toHaveLength(2);
    expect(markup).toContain('See the board');
  });

  it.each(['solo', 'coop'] as const)('does not add garbage totals to %s results', matchMode => {
    const markup = resultsMarkup(matchMode);
    expect(markup).not.toContain('Total lines sent');
    expect(markup).not.toContain('Total lines received');
  });
});
