import { TICKS_PER_SECOND } from './constants';

/**
 * Guideline gravity: seconds per cell = (0.8 - (level - 1) * 0.007) ^ (level - 1).
 * Expressed in ticks so every timer in the engine shares one unit.
 */
const GRAVITY_CURVE_LEVELS = 20;

function gravityTicksForLevel(level: number): number {
  const secondsPerCell = Math.pow(0.8 - (level - 1) * 0.007, level - 1);
  return secondsPerCell * TICKS_PER_SECOND;
}

const GRAVITY_TABLE: readonly number[] = Array.from({ length: GRAVITY_CURVE_LEVELS }, (_, i) =>
  gravityTicksForLevel(i + 1),
);
const LAST_CURVE_TICKS = gravityTicksForLevel(GRAVITY_CURVE_LEVELS);
const HIGH_LEVEL_RATIO = LAST_CURVE_TICKS / gravityTicksForLevel(GRAVITY_CURVE_LEVELS - 1);

/** Ticks the active piece may hover before gravity pulls it down one cell. */
export function gravityTicks(level: number): number {
  const safeLevel = Math.max(level, 1);
  if (safeLevel <= GRAVITY_CURVE_LEVELS) return GRAVITY_TABLE[safeLevel - 1] as number;

  // Continue the last speed increase exponentially: the original formula's base
  // eventually turns negative. MIN_VALUE only prevents numeric underflow to zero.
  return Math.max(
    Number.MIN_VALUE,
    LAST_CURVE_TICKS * Math.pow(HIGH_LEVEL_RATIO, safeLevel - GRAVITY_CURVE_LEVELS),
  );
}

export const SOFT_DROP_MULTIPLIER = 20;
export const MIN_SOFT_DROP_MULTIPLIER = 5;
export const MAX_SOFT_DROP_MULTIPLIER = 60;

export function softDropTicks(level: number, multiplier: number = SOFT_DROP_MULTIPLIER): number {
  const safe = Math.min(Math.max(multiplier, 1), MAX_SOFT_DROP_MULTIPLIER);
  return Math.max(gravityTicks(level) / safe, Number.MIN_VALUE);
}

/** Fixed grace from first contact; moves and rotations cannot extend it. */
export const LOCK_DELAY_TICKS = 30;
export const LINE_CLEAR_DELAY_TICKS = 0;
/** Entry delay; zero keeps piece handoff snappy, which matters most on touch. */
export const SPAWN_DELAY_TICKS = 0;

/**
 * Auto shift must not fire on an ordinary tap. A relaxed key press lasts around 150ms, so
 * a shorter delay than this turns single presses into multi-cell slides. The repeat gap is
 * deliberately unhurried: input and display latency keep the piece moving for a while after
 * a release, and a wider gap turns that delay into fewer extra cells.
 */
export const DEFAULT_DAS_TICKS = 9;
export const DEFAULT_ARR_TICKS = 5;
export const MIN_DAS_TICKS = 4;
export const MAX_DAS_TICKS = 24;
export const MAX_ARR_TICKS = 8;

export function levelForLines(lines: number, startLevel: number): number {
  return startLevel + Math.floor(lines / 10);
}
