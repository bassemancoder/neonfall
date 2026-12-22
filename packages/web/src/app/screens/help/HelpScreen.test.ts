import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { GAME_MODE_IDS } from '@neonfall/core/engine/modes';
import { POWER_IDS, POWERS } from '@neonfall/core/engine/powers';
import { setLanguage, translate, translateLabel } from '@/i18n';
import { LANGUAGES } from '@/i18n/languages';
import { LOCAL_MODES, modeLabel, MODE_BLURBS } from '../../format';
import { HelpScreen } from './HelpScreen';
import { HELP_TOPICS, LeaderboardsTopic, MultiplayerModesTopic, OnlineRoomsTopic, PowersTopic, SoloModesTopic, TacticsTopic } from './helpTopics';
import {
  applyTacticsTurn, TACTICS_BLOW_BONUS, TACTICS_BURN_COST, TACTICS_FINISHER_BONUS, TACTICS_HOLE_TAX, TACTICS_OPEN_BONUS, TACTICS_OVERFLOW_PENALTY, TACTICS_PERFECT_CLEAR_BONUS, TACTICS_POT_MAX,
  TACTICS_POT_PER_TURN,
} from '@neonfall/core/engine/tactics';
import { DEFAULT_BINDINGS } from '@/input/bindings';
import { PAD_BUTTON, padButtonRaw } from '@/input/gamepad/gamepad';
import { DEFAULT_PAD_LAYOUT } from '@/input/gamepad/padBindings';
import { draftTurn, nextAction } from '../../tactics/draft';
import { keyCommand, padCommand } from '../../tactics/tacticsInput';
import { tourAwards, tourDraft, tourFrame, tourState } from './tacticsTour';

afterEach(() => setLanguage('en'));

describe('the help index', () => {
  it.each(LANGUAGES)('offers every topic as its own entry in %s', (language) => {
    setLanguage(language);
    const markup = renderToStaticMarkup(createElement(HelpScreen, { onBack: () => undefined }));
    expect(markup).toContain(`>${translate('How to play')}</h1>`);
    const order = [...markup.matchAll(/data-help-topic="([^"]+)"/g)].map((match) => match[1]);
    expect(order).toEqual(HELP_TOPICS.map((topic) => topic.id));
    for (const topic of HELP_TOPICS) expect(markup).toContain(`>${translate(topic.label)}</span>`);
    expect(markup).toContain(`>${translate('Back')}</button>`);
    expect(markup).not.toContain('{{');
  });

  it('starts the controller on the first entry and keeps the page short', () => {
    const markup = renderToStaticMarkup(createElement(HelpScreen, { onBack: () => undefined }));
    expect(markup.match(/data-pad-initial/g)).toHaveLength(1);
    expect(markup.indexOf('data-pad-initial')).toBeLessThan(markup.indexOf('data-help-topic="solo"'));
    // None of the topic prose is on the index page any more.
    expect(markup).not.toContain(translate('Fill a row all the way across and it clears. Let the stack reach the top and the run is over.'));
    expect(markup).not.toContain(translateLabel(POWERS.purge.blurb));
    expect(markup).not.toContain('<section');
  });

  it.each(HELP_TOPICS.map((topic) => topic.id))('opens %s on a focusable heading that scrolls its own text', (id) => {
    const topic = HELP_TOPICS.find((entry) => entry.id === id)!;
    const markup = renderToStaticMarkup(createElement(topic.Content));
    expect(markup).toContain('<section');
    expect(markup).toContain(`>${translate(topic.label)}</h2>`);
    expect(markup).toContain('data-pad-scroll');
    expect(markup).toContain('data-pad-initial');
    expect(markup).not.toContain('{{');
  });
});

describe('the help topics', () => {
  it('explains every solo mode once, with its replay rules', () => {
    const markup = renderToStaticMarkup(createElement(SoloModesTopic));
    for (const mode of GAME_MODE_IDS) {
      expect(markup).toContain(modeLabel(mode, true));
      expect(markup).toContain(translateLabel(MODE_BLURBS[mode]));
    }
    expect(markup).toContain(translate('After any game, Replay in its results lets you watch it again, even Offline. Pause, seek, restart playback or choose a speed from 0.25x to 4x. Back returns to the results.'));
  });

  it('explains every local match type', () => {
    const markup = renderToStaticMarkup(createElement(MultiplayerModesTopic));
    for (const mode of LOCAL_MODES) expect(markup).toContain(translateLabel(mode.label));
  });

  it('keeps lobby closure with the online rules', () => {
    expect(renderToStaticMarkup(createElement(OnlineRoomsTopic))).toContain(
      translate('If the host leaves the lobby, the room closes for everyone and no new host takes over. If the host only loses connection, for example while sharing the invite from another app, the room waits {{seconds}} seconds for them to come back. During a round or its results, reconnecting and host changes still work.', { seconds: 60 }),
    );
  });

  it('keeps both eligibility icons with the leaderboard rules', () => {
    const markup = renderToStaticMarkup(createElement(LeaderboardsTopic));
    expect(markup).toContain('data-leaderboard="eligible"');
    expect(markup).toContain('data-leaderboard="unranked"');
    expect(markup).toContain(translate('Score uploads require Google sign-in and Online mode.'));
  });

  it('explains every power', () => {
    const markup = renderToStaticMarkup(createElement(PowersTopic));
    for (const id of POWER_IDS) {
      expect(markup).toContain(translateLabel(POWERS[id].name));
      expect(markup).toContain(translateLabel(POWERS[id].blurb));
    }
  });

  it('explains Tactics scoring with the values the rules use', () => {
    const markup = renderToStaticMarkup(createElement(TacticsTopic));
    const [, single, double, triple, four] = TACTICS_FINISHER_BONUS;
    expect(markup).toContain(`earns ${single}, ${double}, ${triple} or ${four} points for 1, 2, 3 or 4 lines`);
    expect(markup).toContain(`adds ${TACTICS_PERFECT_CLEAR_BONUS}.`);
    expect(markup).toContain('bonus ×1, the next ×1.5, then ×2, up to ×4.');
    expect(markup).toContain(`${TACTICS_OVERFLOW_PENALTY} points and wipes those rows`);
    expect(markup).toContain('Dropping within 20 seconds earns +1');
    // A double holds 20 cells; at heat ×2 its 5-point bonus pays 10.
    expect(markup).toContain('You score 12 + 10 = 22, and they score 8.');
    expect(markup).toContain(`adds ${TACTICS_POT_PER_TURN} to a shared pot, up to ${TACTICS_POT_MAX}.`);
    expect(markup).toContain(`costs the builder ${TACTICS_HOLE_TAX}, counted after lines clear`);
    expect(markup).toContain(`Each burn costs you ${TACTICS_BURN_COST}; nobody loses points for their burned blocks.`);
    expect(markup).toContain(`you earn +${TACTICS_OPEN_BONUS} instead of paying the burn cost`);
    expect(markup).toContain(`if it leaves fewer covered holes you earn +${TACTICS_BLOW_BONUS}.`);
    expect(markup).toContain('Advanced mode is for players who want to do the math and the physics themselves.');
    expect(markup).toContain('plays out with an arrow on every block as it moves');
    for (const label of ['Finisher bonus', 'Heat', 'Pot', 'Hole tax', 'Turn clock', 'Danger line', 'Burn', 'Falling after a burn', 'Opening a column', 'Blow', 'Points preview', 'Advanced', 'Winning'] as const) {
      expect(markup).toContain(`>${translate(label)}</span>`);
    }
  });

  it.each(LANGUAGES)('localizes the Tactics topic completely in %s', (language) => {
    setLanguage(language);
    const markup = renderToStaticMarkup(createElement(TacticsTopic));
    expect(markup).not.toContain('{{');
    expect(markup).toContain(`>${translate('Tactics')}</h2>`);
    expect(markup).toContain(translate('Screen and controls'));
    expect(markup).toContain(translate('Build, Blow or Burn'));
    expect(markup).toContain(translate('Finisher bonus'));
    expect(markup).toContain(`${TACTICS_PERFECT_CLEAR_BONUS}`);
  });

  it('opens the Tactics topic on the screen guide, with every part pictured before the scoring rules', () => {
    const markup = renderToStaticMarkup(createElement(TacticsTopic));
    const parts = [...markup.matchAll(/data-tactics-guide="([^"]+)"/g)].map((match) => match[1]);
    expect(parts).toEqual(['Scores', 'Turn clock', 'Shared well', 'Heat and pot', 'Market and Next', 'Build, Blow or Burn', 'Holds', 'Turns left', 'Menu', 'Controls']);
    expect(markup.indexOf('data-tactics-guide')).toBeLessThan(markup.indexOf(translate('Finisher bonus')));
    // The action picture cycles in the game's own order: Build, then Blow, then Burn.
    const cycle = markup.slice(markup.indexOf('data-tactics-guide="Build, Blow or Burn"'));
    const actions = [...cycle.matchAll(/data-tactics-action="([^"]+)"/g)].map((match) => match[1]).slice(0, 3);
    expect(actions).toEqual(['build', nextAction('build'), nextAction(nextAction('build'))]);
    expect(markup.match(/data-tactics-guide-well=/g)).toHaveLength(5);
  });

  it('names the controls the game actually binds', () => {
    const keys = DEFAULT_BINDINGS;
    expect([keys.held.ArrowLeft, keys.held.ArrowRight, keys.held.ArrowDown]).toEqual(['left', 'right', 'softDrop']);
    expect([keys.tap.ArrowUp, keys.tap.KeyX, keys.tap.KeyZ, keys.tap.Space, keys.tap.ShiftRight, keys.tap.KeyC])
      .toEqual(['rotateCw', 'rotateCw', 'rotateCcw', 'hardDrop', 'hold', 'tilt']);
    expect(['Digit1', 'Digit2', 'KeyB', 'Escape'].map((code) => keyCommand(keys, code))).toEqual(['pick0', 'pick1', 'action', 'menu']);
    const pad = (button: number) => padCommand(DEFAULT_PAD_LAYOUT, `pad0:${padButtonRaw(button)}`);
    expect([PAD_BUTTON.a, PAD_BUTTON.y, PAD_BUTTON.b, PAD_BUTTON.x, PAD_BUTTON.dpadUp, PAD_BUTTON.leftBumper, PAD_BUTTON.rightBumper,
      PAD_BUTTON.leftTrigger, PAD_BUTTON.rightTrigger, PAD_BUTTON.menu].map(pad))
      .toEqual(['cw', 'cw', 'ccw', 'ccw', 'drop', 'hold', 'tilt', 'nextPick', 'action', 'menu']);
  });

  it('pictures a drop the rules accept', () => {
    const state = tourState();
    for (const action of ['build', 'blow', 'burn'] as const) {
      const turn = draftTurn(tourDraft(state, action));
      expect(applyTacticsTurn(state, turn).ok).toBe(true);
    }
    expect(tourAwards().some((points) => points !== 0)).toBe(true);
    expect(tourFrame('burn').burnTargets?.length).toBeGreaterThan(0);
  });
});
