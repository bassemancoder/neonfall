import { createInstance } from 'i18next';
import { initReactI18next, useTranslation } from 'react-i18next';
import { commonMessages, pluralMessages } from './common';
import { menuMessages } from './menus';
import { settingsMessages } from './settings';
import { gameplayMessages } from './gameplay';
import { scoreMessages } from './scores';
import { onlineMessages } from './online';
import { leaderboardMessages } from './leaderboards';
import { helpMessages } from './help';
import { errorMessages } from './errors';
import { architectMessages } from './architect';
import { tacticsMessages } from './tactics';
import { tournamentMessages } from './tournament';
import { profileMessages } from './profile';
import { partyMessages } from './party';
import { isLanguage, LANGUAGES, type Language } from './languages';

export const messages = { ...commonMessages, ...menuMessages, ...settingsMessages, ...gameplayMessages, ...scoreMessages, ...onlineMessages, ...leaderboardMessages, ...helpMessages, ...errorMessages, ...architectMessages, ...tacticsMessages, ...tournamentMessages, ...profileMessages, ...partyMessages } satisfies Record<string, readonly [string, string, string]>;
export type MessageKey = keyof typeof messages | keyof typeof pluralMessages;
export type MessageValues = Readonly<Record<string, string | number>>;

export const catalogs = Object.fromEntries(LANGUAGES.map((language, index) => {
  const translation: Record<string, string> = Object.fromEntries(
    Object.entries(messages).map(([key, values]) => [key, index === 0 ? key : values[index - 1]]),
  );
  for (const [key, languages] of Object.entries(pluralMessages)) {
    for (const [form, text] of Object.entries(languages[language])) translation[`${key}_${form}`] = text;
  }
  return [language, { translation }];
})) as Record<Language, { translation: Record<string, string> }>;

export const i18n = createInstance();
void i18n.use(initReactI18next).init({
  resources: catalogs,
  lng: 'en',
  fallbackLng: 'en',
  supportedLngs: [...LANGUAGES],
  keySeparator: false,
  nsSeparator: false,
  initAsync: false,
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

export function getLanguage(): Language {
  return isLanguage(i18n.resolvedLanguage) ? i18n.resolvedLanguage : 'en';
}

export function setLanguage(language: Language): void {
  void i18n.changeLanguage(isLanguage(language) ? language : 'en');
}

export function useLanguage(): Language {
  useTranslation();
  return getLanguage();
}

export function translate(key: MessageKey, values: MessageValues = {}): string {
  return i18n.t(key, values);
}

export function translateLabel(label: string): string {
  return Object.hasOwn(messages, label) ? translate(label as MessageKey) : label;
}