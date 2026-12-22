import { afterEach, describe, expect, it } from 'vitest';
import { catalogs, getLanguage, i18n, messages, setLanguage, translate } from './index';
import { isLanguage, LANGUAGES, type Language } from './languages';
import { pluralMessages } from './common';
import { POWERS } from '@neonfall/core/engine/powers';
import { BOT_LABELS, LEADERBOARD_SCOPE_LABELS, LOBBY_FEEDBACK_LABELS, LOCAL_MODES, MODE_BLURBS, MODE_LABELS } from '@/app/format';

afterEach(() => setLanguage('en'));

describe('bundled translations', () => {
  it('covers every canonical display label, preset and power without translating IDs', () => {
    const labels = [
      ...Object.values(MODE_LABELS), ...Object.values(MODE_BLURBS), ...Object.values(BOT_LABELS),
      ...Object.values(LEADERBOARD_SCOPE_LABELS), ...Object.values(LOBBY_FEEDBACK_LABELS),
      ...LOCAL_MODES.flatMap((mode) => [mode.label, mode.blurb]),
      ...Object.values(POWERS).flatMap((power) => [power.name, power.blurb]),
    ];
    for (const label of labels) expect(Object.hasOwn(messages, label), label).toBe(true);
  });

  it.each([
    ['en', 'Settings'], ['fr', 'Paramètres'], ['ja', '設定'], ['ru', 'Настройки'],
  ] as const)('selects %s synchronously without a network loader', (language, text) => {
    setLanguage(language);
    expect(getLanguage()).toBe(language);
    expect(translate('Settings')).toBe(text);
    expect(i18n.services.backendConnector.backend).toBeNull();
  });

  it('defaults invalid preferences to English', () => {
    setLanguage('fr');
    setLanguage('unsupported' as Language);
    expect(getLanguage()).toBe('en');
    expect(translate('Settings')).toBe('Settings');
    for (const value of [undefined, null, '', 'FR', 'de', {}, 0]) expect(isLanguage(value)).toBe(false);
  });

  it('covers every message in every supported language with matching placeholders', () => {
    const placeholders = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();
    for (const [key, values] of Object.entries(messages)) {
      expect(values).toHaveLength(3);
      for (const language of LANGUAGES) {
        const text = catalogs[language].translation[key];
        expect(text, `${language}: ${key}`).toBeTruthy();
        expect(placeholders(text), `${language}: ${key}`).toEqual(placeholders(key));
      }
    }
  });

  it('covers every plural category and preserves every message placeholder', () => {
    const placeholders = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();
    for (const [key, languages] of Object.entries(pluralMessages)) {
      expect(Object.keys(languages).sort(), key).toEqual([...LANGUAGES].sort());
      const expected = placeholders(languages.en.other);
      for (const language of LANGUAGES) {
        const forms: Readonly<Record<string, string>> = languages[language];
        expect(Object.keys(forms).sort(), `${language}: ${key}`).toEqual(
          new Intl.PluralRules(language).resolvedOptions().pluralCategories.sort(),
        );
        for (const [form, text] of Object.entries(forms)) {
          expect(text, `${language}: ${key}_${form}`).toBeTruthy();
          expect(placeholders(text), `${language}: ${key}_${form}`).toEqual(expected);
          expect(catalogs[language].translation[`${key}_${form}`]).toBe(text);
        }
      }
    }
  });

  it.each([
    [1, '1 игрок'], [2, '2 игрока'], [5, '5 игроков'], [11, '11 игроков'],
    [21, '21 игрок'], [22, '22 игрока'], [25, '25 игроков'],
  ])('uses Russian plural rules for %i players', (count, text) => {
    setLanguage('ru');
    expect(translate('playerCount', { count })).toBe(text);
  });

  it('uses English fallback for unavailable text and leaves interpolated names as plain text', () => {
    setLanguage('fr');
    i18n.addResource('en', 'translation', 'test-fallback', 'Hello {{name}}');
    expect(i18n.t('test-fallback', { name: '<player>' })).toBe('Hello <player>');
  });
});