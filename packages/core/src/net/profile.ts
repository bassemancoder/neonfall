import { validateProfileView } from '@neonfall/contract/validators';
import type { ProfileView } from '@neonfall/contract/types';
import { DAILY_DAY_MS, dailyWindow, isDailyDate } from './dailyChallenge';

export type { ProfileView } from '@neonfall/contract/types';

export const DAILY_STREAK_TARGETS = [5, 10, 30, 90] as const;
export const MAX_DAILY_STREAK = 90;

export const DAILY_SPEED_MIN_TICKS = 3_600;
export const DAILY_SPEED_TARGETS = [
  { id: 'daily_pps_1', stat: 'piecesPlaced', perSecond: 1 },
  { id: 'daily_pps_1_5', stat: 'piecesPlaced', perSecond: 1.5 },
  { id: 'daily_pps_2', stat: 'piecesPlaced', perSecond: 2 },
  { id: 'daily_lps_0_25', stat: 'lines', perSecond: 0.25 },
  { id: 'daily_lps_0_5', stat: 'lines', perSecond: 0.5 },
  { id: 'daily_lps_0_75', stat: 'lines', perSecond: 0.75 },
] as const;

/** Lines cleared within one fixed-EST Daily day, across every counted game. */
export const DAILY_LINES_TARGETS = [100, 1_000, 10_000, 20_000] as const;
export type DailyLinesTarget = typeof DAILY_LINES_TARGETS[number];
export const dailyLinesId = (target: DailyLinesTarget) => `daily_lines_${target}` as const;

/** Finished Daily runs in total, on any days and in any modes. */
export const DAILY_RUNS_TARGETS = [10, 100, 1_000, 10_000] as const;
export type DailyRunsTarget = typeof DAILY_RUNS_TARGETS[number];
export const dailyRunsId = (target: DailyRunsTarget) => `daily_runs_${target}` as const;

/** A full T-spin that clears at least one line, in a verified Daily run. */
export const DAILY_TSPIN_ID = 'daily_tspin';
/** Lines cleared by back-to-back clearing pieces, unbroken by a piece that clears nothing, in one verified Daily run. */
export const DAILY_CLEAR_STREAK_TARGETS = [10, 20] as const;
export type DailyClearStreakTarget = typeof DAILY_CLEAR_STREAK_TARGETS[number];
export const dailyClearStreakId = (target: DailyClearStreakTarget) => `daily_clear_streak_${target}` as const;
/** Consecutive line clears that are all full T-spins; pieces that clear nothing do not break the chain. */
export const DAILY_TSPIN_CHAIN_TARGETS = [2, 5] as const;
export type DailyTSpinChainTarget = typeof DAILY_TSPIN_CHAIN_TARGETS[number];
export const dailyTSpinChainId = (target: DailyTSpinChainTarget) => `daily_tspin_chain_${target}` as const;

export const ACHIEVEMENT_IDS = [
  'daily_first', 'daily_both_modes', 'tournament_first_match', 'tournament_first_win',
  'tournament_champion', 'daily_streak_5', 'daily_streak_10', 'daily_streak_30', 'daily_streak_90',
  ...DAILY_SPEED_TARGETS.map((target) => target.id),
  ...DAILY_LINES_TARGETS.map(dailyLinesId),
  DAILY_TSPIN_ID,
  ...DAILY_TSPIN_CHAIN_TARGETS.map(dailyTSpinChainId),
  ...DAILY_CLEAR_STREAK_TARGETS.map(dailyClearStreakId),
  ...DAILY_RUNS_TARGETS.map(dailyRunsId),
] as const;

export type AchievementId = typeof ACHIEVEMENT_IDS[number];

export function isProfileView(value: unknown): value is ProfileView {
  return validateProfileView(value) && new Set(value.unlocks.map((grant) => grant.id)).size === value.unlocks.length &&
    (value.dailyStreak.lastCompletedDate === null ? value.dailyStreak.length === 0 : isDailyDate(value.dailyStreak.lastCompletedDate));
}

export function profileStreakLength(streak: ProfileView['dailyStreak'], now: number): number {
  return streak.lastCompletedDate !== null &&
    (streak.lastCompletedDate === dailyWindow(now).date || streak.lastCompletedDate === dailyWindow(now - DAILY_DAY_MS).date)
    ? streak.length : 0;
}

/** Today's counted lines; a count from an earlier Daily day has reset. */
export function profileDailyLines(view: Pick<ProfileView, 'dailyLines'>, now: number): number {
  return view.dailyLines?.date === dailyWindow(now).date ? view.dailyLines.lines : 0;
}