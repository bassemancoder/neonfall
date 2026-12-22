import { Profanity } from '@2toad/profanity';
import { RegExpMatcher, englishDataset, englishRecommendedTransformers } from 'obscenity';

// Real names and words that contain a blocked English stem.
const ENGLISH_ALLOWED = ['dickinson', 'dickens', 'shiitake', 'cockpit', 'cockatoo', 'penistone', 'scunthorpe'];

// Curated by hand: the profanity package's French/Russian/Japanese lists are machine translations of its
// English list and block ordinary words (for example "password", "best" and "full").
const FRENCH_WORDS = new Set([
  'putain', 'pute', 'putes', 'merde', 'salope', 'salopes', 'salaud', 'connard', 'connards', 'connasse', 'encule',
  'enculer', 'enculee', 'enfoire', 'batard', 'batarde', 'couille', 'couilles', 'niquer', 'nique', 'ntm',
  'pd', 'pede', 'branleur', 'foutre', 'pouffiasse', 'chatte', 'fdp', 'tapette', 'bougnoule',
]);
const RUSSIAN_STEMS = [
  'хуй', 'хуе', 'хуё', 'хуя', 'пизд', 'ебат', 'ебан', 'ёбан', 'ебал', 'ебл', 'бляд', 'блят', 'сука', 'суки', 'сучк',
  'мудак', 'мудил', 'пидор', 'пидар', 'пидр', 'шлюх', 'говн', 'залуп', 'дерьм', 'гандон',
];
const JAPANESE_STEMS = [
  'ちんこ', 'ちんぽ', 'まんこ', 'せっくす', 'ふぁっく', 'くそったれ', '死ね', 'きちがい', 'れいぷ', '売春', 'やりまん', 'ぶっころ',
];

let english: { matcher: RegExpMatcher; words: Profanity } | undefined;

function englishFilters() {
  if (!english) {
    const dataset = englishDataset.build();
    english = {
      matcher: new RegExpMatcher({
        ...dataset,
        whitelistedTerms: [...(dataset.whitelistedTerms ?? []), ...ENGLISH_ALLOWED],
        ...englishRecommendedTransformers,
      }),
      words: new Profanity({ languages: ['en'], wholeWord: true, unicodeWordBoundaries: true }),
    };
  }
  return english;
}

/** Joins letters spelled out one at a time, so "f_u_c_k" is read as "fuck". */
function joinSpelledOut(text: string): string {
  return text.replace(/(?<![\p{L}\p{N}])\p{L}(?:[\s._-]+\p{L}(?![\p{L}\p{N}]))+/gu, (run) => run.replace(/[\s._-]+/g, ''));
}

function withoutAccents(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '');
}

function katakanaToHiragana(text: string): string {
  return text.replace(/[\u30a1-\u30f6]/g, (character) => String.fromCharCode(character.charCodeAt(0) - 0x60));
}

/** Whether a player-visible name contains profanity in English, French, Russian or Japanese. */
export function containsProfanity(value: string): boolean {
  const text = value.normalize('NFKC').replace(/\p{Cf}/gu, '').toLowerCase();
  const { matcher, words } = englishFilters();
  const variants = [text, text.replace(/\p{N}+/gu, ' '), joinSpelledOut(text)];
  if (variants.some((variant) => words.exists(variant) || matcher.hasMatch(variant))) return true;
  if (withoutAccents(text).split(/[^\p{L}]+/u).some((word) => FRENCH_WORDS.has(word))) return true;
  const compact = katakanaToHiragana(text.replace(/[^\p{L}]+/gu, ''));
  return RUSSIAN_STEMS.some((stem) => compact.includes(stem)) || JAPANESE_STEMS.some((stem) => compact.includes(stem));
}
