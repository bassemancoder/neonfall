import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { setLanguage, translate } from '@/i18n';
import { LANGUAGES } from '@/i18n/languages';
import { DEFAULT_INPUT_SETTINGS } from '@/input/settings';
import { AudioSettings } from './AudioSettings';
import { ControlsSettings } from './ControlsSettings';
import { GameplaySettings } from './GameplaySettings';
import { AutoTuning, GraphicsSettings } from './GraphicsSettings';
import { SettingsScreen } from './SettingsScreen';
import { SETTINGS_SECTIONS } from './settingsSections';

afterEach(() => setLanguage('en'));

const noop = () => undefined;

describe('the settings index', () => {
  it.each(LANGUAGES)('lists every section as its own entry in %s', (language) => {
    setLanguage(language);
    const markup = renderToStaticMarkup(createElement(SettingsScreen, { onBack: noop }));
    expect(markup).toContain(`>${translate('Settings')}</h1>`);
    const order = [...markup.matchAll(/data-settings-section="([^"]+)"/g)].map((match) => match[1]);
    expect(order).toEqual(SETTINGS_SECTIONS.map((section) => section.id));
    for (const section of SETTINGS_SECTIONS) expect(markup).toContain(`>${translate(section.label)}</span>`);
    expect(markup).toContain(`>${translate('Reset to defaults')}</button>`);
    expect(markup).toContain(`>${translate('Done')}</button>`);
    expect(markup).not.toContain('{{');
  });

  it('starts the controller on the first entry and shows no individual settings', () => {
    const markup = renderToStaticMarkup(createElement(SettingsScreen, { onBack: noop }));
    expect(markup.match(/data-pad-initial/g)).toHaveLength(1);
    expect(markup).toMatch(/<button[^>]*data-settings-section="general"[^>]*data-pad-initial/);
    expect(markup).not.toContain('<section');
    expect(markup).not.toContain(translate('Rotation mode'));
  });

  it('has unique section ids', () => {
    expect(new Set(SETTINGS_SECTIONS.map((section) => section.id)).size).toBe(SETTINGS_SECTIONS.length);
  });
});

describe('settings sections', () => {
  const sections = {
    gameplay: () => createElement(GameplaySettings, { settings: DEFAULT_INPUT_SETTINGS, update: noop }),
    controls: () => createElement(ControlsSettings, {
      settings: DEFAULT_INPUT_SETTINGS, update: noop, seat: 0, onSeat: noop, capture: null, onCapture: noop,
    }),
    audio: () => createElement(AudioSettings, { settings: DEFAULT_INPUT_SETTINGS, updateAudio: noop }),
    graphics: () => createElement(GraphicsSettings, { settings: DEFAULT_INPUT_SETTINGS, update: noop }),
  };

  it.each(LANGUAGES.flatMap((language) => Object.keys(sections).map((id) => [language, id] as const)))(
    'renders %s %s with one starting control and no missing text', (language, id) => {
      setLanguage(language);
      const markup = renderToStaticMarkup(sections[id as keyof typeof sections]());
      expect(markup.match(/data-pad-initial/g)).toHaveLength(1);
      expect(markup).not.toContain('{{');
    },
  );

  it('groups settings by concept', () => {
    const gameplay = renderToStaticMarkup(sections.gameplay());
    for (const label of ['Rotation mode', 'Soft drop speed', 'Hold to slide', 'Auto shift delay', 'Auto shift speed', 'Focus my board', 'Screen rotation'] as const) {
      expect(gameplay).toContain(translate(label));
    }
    const controls = renderToStaticMarkup(sections.controls());
    for (const label of ['Tap rotates', 'Player controls', 'Reset all layouts'] as const) expect(controls).toContain(translate(label));
    expect(controls).toContain(translate('Tilt (Projected 3D)'));
    // Tactics' fixed controls are listed as plain text, never as rebindable buttons.
    expect(controls).toContain(translate('Tactics controls'));
    expect(controls).toMatch(/data-tactics-control="action"[^]*?<span[^>]*data-fixed-key[^>]*>B<\/span><span[^>]*data-fixed-pad[^>]*>RT<\/span>/);
    expect(controls).toMatch(/data-tactics-control="market"[^]*?<span[^>]*data-fixed-key[^>]*>1 \/ 2<\/span><span[^>]*data-fixed-pad[^>]*>LT<\/span>/);
    expect(controls).not.toMatch(/<button[^>]*data-fixed-/);
    const audio = renderToStaticMarkup(sections.audio());
    for (const label of ['Sound', 'Sound theme', 'Music', 'Music version'] as const) expect(audio).toContain(translate(label));
  });

  it('offers the sound theme only while sound is on', () => {
    const pressed = (markup: string) => [...markup.matchAll(/aria-pressed="true"[^>]*>([^<]+)</g)].map((match) => match[1]);
    const retro = renderToStaticMarkup(createElement(AudioSettings, {
      settings: { ...DEFAULT_INPUT_SETTINGS, soundTheme: 'retro' }, updateAudio: noop,
    }));
    expect(pressed(retro)).toContain('Retro');
    for (const label of ['Classic', 'Retro', 'Zen'] as const) expect(retro).toContain(`>${translate(label)}<`);
    const muted = renderToStaticMarkup(createElement(AudioSettings, {
      settings: { ...DEFAULT_INPUT_SETTINGS, sound: false }, updateAudio: noop,
    }));
    expect(muted).not.toContain('data-sound-theme');
    expect(muted).not.toContain('data-sound-groups');
    const on = renderToStaticMarkup(sections.audio());
    expect(on).toContain('data-sound-groups');
    expect(on).toContain('aria-expanded="false"');
    expect(on).toContain(translate('Show sounds'));
    expect(on).not.toContain('data-sound-group=');
  });

  it('shows what automatic tuning learned, read-only', () => {
    const values = (markup: string) => [...markup.matchAll(/<dd>([^<]+)<\/dd>/g)].map((match) => match[1]);
    const full = renderToStaticMarkup(sections.graphics());
    expect(full).toContain('data-auto-tuning');
    expect(values(full)).toEqual(['100%', '100%', '-']);
    const lowered = renderToStaticMarkup(createElement(AutoTuning, { learned: { quality: 0.5, clean: 1 } }));
    expect(values(lowered)).toEqual(['50%', '75%', '1 / 2']);
    expect(lowered).not.toContain('<button');
  });

  it('shows the saved graphics choices', () => {
    const pressed = (markup: string) => [...markup.matchAll(/aria-pressed="true"[^>]*>([^<]+)</g)].map((match) => match[1]);
    const initial = renderToStaticMarkup(sections.graphics());
    expect(pressed(initial)).toEqual(['On', 'On', 'On', 'On', 'On', 'System']);
    expect(initial).toContain(translate('Background collisions'));
    expect(initial).toContain(translate('Streak effects'));
    expect(initial).toContain(translate('Leaderboard race'));
    const ghosts = renderToStaticMarkup(createElement(GraphicsSettings, {
      settings: { ...DEFAULT_INPUT_SETTINGS, backgroundCollisions: false }, update: noop,
    }));
    expect(pressed(ghosts)).toEqual(['On', 'Off', 'On', 'On', 'On', 'System']);
    const off = renderToStaticMarkup(createElement(GraphicsSettings, {
      settings: { ...DEFAULT_INPUT_SETTINGS, backgroundAnimation: false, wellEffects: true, streakEffects: false, leaderboardRace: false, reduceMotion: 'off' },
      update: noop,
    }));
    expect(pressed(off)).toEqual(['Off', 'On', 'Off', 'Off', 'Off']);
    expect(off).toContain(translate('Background animation'));
    expect(off).not.toContain(translate('Background collisions'));
    expect(off).toContain(translate('Well effects'));
    expect(off).toContain(translate('Streak effects'));
    expect(off).toContain(translate('Reduce motion'));
  });
});
