import { afterEach, describe, expect, it } from 'vitest';
import { formatScore, modeLabel } from './format';
import { setLanguage } from '@/i18n';
import { scoreStatusText } from './scores/useScoreSubmission';

afterEach(() => setLanguage('en'));

it.each([
  ['fr', 'Entraînement', '12 345', 'Partie hors ligne. Aucun score envoyé.'],
  ['ja', '練習', '12,345', 'オフラインのためスコアは送信されません。'],
  ['ru', 'Тренировка', '12 345', 'Офлайн-игра. Счёт не отправлен.'],
] as const)('formats labels, numbers and score feedback in %s without translating diagnostic codes', (language, practice, score, status) => {
  setLanguage(language);
  expect(modeLabel('chill', true)).toBe(practice);
  expect(formatScore(12345)).toBe(score);
  expect(scoreStatusText({ state: 'local' })).toBe(status);
  expect(scoreStatusText({ state: 'unknown', attempt: 4, code: 'SCORE_NETWORK' })).toContain('SCORE_NETWORK');
});

describe('modeLabel', () => {
  it.each([
    ['en', 'Architect'], ['fr', 'Architecte'],
    ['ja', 'アーキテクト'], ['ru', 'Архитектор'],
  ] as const)('labels Architect as a standard mode in %s', (language, label) => {
    setLanguage(language);
    expect(modeLabel('architect', true)).toBe(label);
    expect(modeLabel('architect', false)).toBe(label);
  });

  it('names solo Chill Practice without renaming multiplayer Chill', () => {
    expect(modeLabel('chill', true)).toBe('Practice');
    expect(modeLabel('chill', false)).toBe('Chill');
    expect(modeLabel('chill')).toBe('Chill');
  });

  it.each([
    ['marathon', 'Marathon'],
    ['sprint', 'Sprint 40'],
    ['ultra', 'Ultra 2:00'],
    ['blitz', 'Blitz 1:00'],
  ] as const)('keeps the %s label in solo and multiplayer', (mode, label) => {
    expect(modeLabel(mode, true)).toBe(label);
    expect(modeLabel(mode, false)).toBe(label);
  });
});