import type { EffectReport } from '@/render/Renderer';

/** The effect quality this device settles on, and how many clean matches it has had at it. */
export interface LearnedEffects {
  quality: number;
  clean: number;
}

export const FULL_EFFECTS: LearnedEffects = { quality: 1, clean: 0 };
/** About ten seconds of streak effects: less proves nothing either way. */
export const LEARN_MIN_FRAMES = 600;
/** Clean matches at a level before trying the next one up, in case conditions improved. */
export const CLEAN_MATCHES_TO_RAISE = 2;
const STEP = 0.25;

/** What the next match should start at, given how this one went. */
export function learnFromMatch(learned: LearnedEffects, report: EffectReport): LearnedEffects {
  if (report.quality < report.start) return { quality: report.quality, clean: 0 };
  if (report.judgedFrames < LEARN_MIN_FRAMES || report.start >= 1) return learned;
  if (!report.smooth) return { quality: report.start, clean: 0 };
  const clean = (learned.quality === report.start ? learned.clean : 0) + 1;
  return clean >= CLEAN_MATCHES_TO_RAISE
    ? { quality: Math.min(1, report.start + STEP), clean: 0 }
    : { quality: report.start, clean };
}

/** Stored values are editable by hand, so anything odd means starting at full quality. */
export function sanitizeLearnedEffects(value: unknown): LearnedEffects {
  if (!value || typeof value !== 'object') return FULL_EFFECTS;
  const { quality, clean } = value as Record<string, unknown>;
  if (typeof quality !== 'number' || !(quality >= 0.25 && quality <= 1) || quality % STEP !== 0) return FULL_EFFECTS;
  return { quality, clean: typeof clean === 'number' && Number.isInteger(clean) && clean >= 0 ? clean : 0 };
}
