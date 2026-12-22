import { createHash } from 'node:crypto';
import { DAILY_DAY_MS, DAILY_MODES, dailyWindow, isDailyDate, isDailyMode, type DailyModeId } from '@neonfall/core/net/dailyChallenge';
import {
  DAILY_CLEAR_STREAK_TARGETS, DAILY_LINES_TARGETS, DAILY_RUNS_TARGETS, dailyRunsId, DAILY_SPEED_MIN_TICKS, DAILY_SPEED_TARGETS, DAILY_STREAK_TARGETS, DAILY_TSPIN_ID,
  DAILY_TSPIN_CHAIN_TARGETS, dailyClearStreakId, dailyLinesId, dailyTSpinChainId, MAX_DAILY_STREAK, profileStreakLength, type AchievementId,
} from '@neonfall/core/net/profile';
import type { ScoreStoreBudget } from '../scores/store/LimitedScoreStore';

/** Games counted per day; keys are never forgotten, so further games that day stop counting. */
export const MAX_DAILY_LINE_KEYS = 1_024;

/** Daily runs counted per challenge date; further runs that date stop counting rather than forgetting earlier ones. */
export const MAX_DAILY_RUN_KEYS = 1_024;

export type AchievementGrant = {
  definitionVersion: number;
  unlockedAt: number;
};

export type DailyLinesProgress = {
  date: string;
  lines: number;
  /** Lines taken from a browser's claim because the shard was too busy to replay the run. */
  trusted: number;
  keys: string[];
  /** The previous day's games, so a retry arriving after the reset never counts again. */
  previousKeys?: string[];
};

/** Lifetime count of finished Daily runs; keys name the latest challenge date's runs so a retry never counts twice. */
export type DailyRunsProgress = {
  total: number;
  date: string;
  keys: string[];
  /** The previous challenge date's runs, for jobs admitted before the reset that finish after it. */
  previousKeys?: string[];
};

/** Lifetime totals of the player's own play in every counted game; ticks are active 60Hz ticks. */
export type ProfileTotals = {
  games: number;
  lines: number;
  pieces: number;
  ticks: number;
};

export interface PlayerProfile {
  schemaVersion: 1;
  status: 'active';
  visibility: 'private';
  createdAt: number;
  updatedAt: number;
  progress: {
    dailyModes: DailyModeId[];
    dailyStreak: { lastCompletedDate: string | null; length: number };
    dailyLines?: DailyLinesProgress;
    dailyRuns?: DailyRunsProgress;
    totals?: ProfileTotals;
  };
  unlocks: Record<string, AchievementGrant>;
}

export interface DailyCompletionMonth {
  month: string;
  completedDays: number[];
}

/** One game's lines, counted toward the Daily day of the award; `key` names the game for deduplication. */
export interface LinesCleared {
  key: string;
  count: number;
  trusted?: boolean;
  /** The same award toward lifetime totals; a tournament series holds several games. */
  played?: GamePlayed;
}

export interface GamePlayed {
  games: number;
  pieces: number;
  ticks: number;
}

/** Totals from a server-verified Daily run; the T-spin and streak counts come from its replayed clears. */
export interface DailyRunStats {
  elapsedTicks: number;
  piecesPlaced: number;
  lines: number;
  tSpinClears?: number;
  tSpinChain?: number;
  clearStreakLines?: number;
}

export type AchievementFact =
  | { kind: 'daily'; date: string; mode: DailyModeId; stats?: DailyRunStats; lines?: LinesCleared; run?: string }
  | { kind: 'tournamentMatch'; won: boolean; lines?: LinesCleared }
  | { kind: 'tournamentTitle' }
  | { kind: 'lines'; lines: LinesCleared };

export interface ProfileStore {
  read(account: string): Promise<PlayerProfile | null>;
  award(account: string, fact: AchievementFact, now: number): Promise<void>;
  delete(account: string): Promise<void>;
}

export function checkAccount(account: string): void {
  if (!/^[A-Za-z0-9_-]{22}$/.test(account)) throw new Error('Invalid profile account');
}

export function offsetDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T05:00:00.000Z`) + days * DAILY_DAY_MS).toISOString().slice(0, 10);
}

export function factMonths(fact: AchievementFact): string[] {
  if (fact.kind !== 'daily') return [];
  if (!isDailyDate(fact.date)) throw new Error('Invalid Daily profile date');
  return [...new Set(Array.from({ length: MAX_DAILY_STREAK * 2 - 1 }, (_, index) =>
    offsetDate(fact.date, index - MAX_DAILY_STREAK + 1).slice(0, 7)))];
}

export function activeStreak(profile: PlayerProfile | null, now: number): number {
  return profile ? profileStreakLength(profile.progress.dailyStreak, now) : 0;
}

function digestKey(key: string): string {
  return createHash('sha256').update(key).digest('base64url').slice(0, 16);
}

/**
 * Counts one run of a challenge date, or returns null when it already counted or cannot be told apart. A Daily upload
 * is admitted only before its challenge ends, so a run's retries share its date: keys are kept by challenge date.
 */
function countDailyRun(saved: DailyRunsProgress | undefined, date: string, digest: string): DailyRunsProgress | null {
  if (!saved || date > saved.date) {
    return {
      total: (saved?.total ?? 0) + 1, date, keys: [digest],
      ...(saved?.date === offsetDate(date, -1) ? { previousKeys: saved.keys } : {}),
    };
  }
  if (date === saved.date) {
    if (saved.keys.includes(digest) || saved.keys.length >= MAX_DAILY_RUN_KEYS) return null;
    return { ...saved, total: saved.total + 1, keys: [...saved.keys, digest] };
  }
  // A job admitted before the reset can finish after a run of the next date; older dates are no longer remembered.
  if (date !== offsetDate(saved.date, -1)) return null;
  const previous = saved.previousKeys ?? [];
  if (previous.includes(digest) || previous.length >= MAX_DAILY_RUN_KEYS) return null;
  return { ...saved, total: saved.total + 1, previousKeys: [...previous, digest] };
}

export function applyAchievementFact(
  previous: PlayerProfile | null,
  months: readonly DailyCompletionMonth[],
  fact: AchievementFact,
  now: number,
): { profile: PlayerProfile; month?: DailyCompletionMonth; changed: boolean } {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid profile timestamp');
  const profile: PlayerProfile = previous ? structuredClone(previous) : {
    schemaVersion: 1, status: 'active', visibility: 'private', createdAt: now, updatedAt: now,
    progress: { dailyModes: [], dailyStreak: { lastCompletedDate: null, length: 0 } }, unlocks: {},
  };
  let changed = false;
  let month: DailyCompletionMonth | undefined;
  const unlock = (id: AchievementId) => {
    if (profile.unlocks[id]) return;
    profile.unlocks[id] = { definitionVersion: 1, unlockedAt: now };
    changed = true;
  };
  if (fact.kind === 'daily') {
    if (!isDailyDate(fact.date) || !isDailyMode(fact.mode)) throw new Error('Invalid Daily profile fact');
    if (fact.stats) {
      const { elapsedTicks, piecesPlaced, lines, tSpinClears = 0, tSpinChain = 0, clearStreakLines = 0 } = fact.stats;
      if (![elapsedTicks, piecesPlaced, lines, tSpinClears, tSpinChain, clearStreakLines].every((value) => Number.isSafeInteger(value) && value >= 0)) {
        throw new Error('Invalid Daily profile stats');
      }
      if (elapsedTicks >= DAILY_SPEED_MIN_TICKS) {
        for (const target of DAILY_SPEED_TARGETS) {
          if (fact.stats[target.stat] * 60 >= elapsedTicks * target.perSecond) unlock(target.id);
        }
      }
      if (tSpinClears > 0) unlock(DAILY_TSPIN_ID);
      for (const target of DAILY_TSPIN_CHAIN_TARGETS) if (tSpinChain >= target) unlock(dailyTSpinChainId(target));
      for (const target of DAILY_CLEAR_STREAK_TARGETS) if (clearStreakLines >= target) unlock(dailyClearStreakId(target));
    }
    unlock('daily_first');
    if (fact.run !== undefined) {
      if (typeof fact.run !== 'string' || fact.run.length === 0 || fact.run.length > 256) throw new Error('Invalid Daily profile run');
      const runs = countDailyRun(profile.progress.dailyRuns, fact.date, digestKey(fact.run));
      if (runs) {
        profile.progress.dailyRuns = runs;
        changed = true;
        for (const target of DAILY_RUNS_TARGETS) if (runs.total >= target) unlock(dailyRunsId(target));
      }
    }
    if (!profile.progress.dailyModes.includes(fact.mode)) {
      profile.progress.dailyModes.push(fact.mode);
      profile.progress.dailyModes.sort();
      changed = true;
    }
    // The legacy id now means every Daily mode; grants earned with two modes are kept.
    if (profile.progress.dailyModes.length === DAILY_MODES.length) unlock('daily_both_modes');
    const monthKey = fact.date.slice(0, 7);
    const day = Number(fact.date.slice(8));
    const saved = months.find((entry) => entry.month === monthKey);
    if (!saved?.completedDays.includes(day)) {
      month = { month: monthKey, completedDays: [...(saved?.completedDays ?? []), day].sort((left, right) => left - right) };
      changed = true;
      const calendar = new Map(months.map((entry) => [entry.month, entry.completedDays]));
      calendar.set(month.month, month.completedDays);
      const completed = (date: string) => calendar.get(date.slice(0, 7))?.includes(Number(date.slice(8))) ?? false;
      const count = (date: string, direction: number) => {
        let length = 0;
        while (length < MAX_DAILY_STREAK && completed(offsetDate(date, length * direction))) length++;
        return length;
      };
      const length = Math.min(MAX_DAILY_STREAK, count(fact.date, -1) + count(offsetDate(fact.date, 1), 1));
      for (const target of DAILY_STREAK_TARGETS) if (length >= target) unlock(`daily_streak_${target}`);
      const streak = profile.progress.dailyStreak;
      const latest = streak.lastCompletedDate;
      if (latest === null || fact.date >= latest) {
        profile.progress.dailyStreak = { lastCompletedDate: fact.date, length: count(fact.date, -1) };
      } else if (fact.date >= offsetDate(latest, 1 - MAX_DAILY_STREAK)) {
        profile.progress.dailyStreak = { lastCompletedDate: latest, length: count(latest, -1) };
      }
    }
  } else if (fact.kind === 'tournamentMatch') {
    unlock('tournament_first_match');
    if (fact.won) unlock('tournament_first_win');
  } else if (fact.kind === 'tournamentTitle') {
    unlock('tournament_champion');
  }
  if (fact.kind !== 'tournamentTitle' && fact.lines) {
    const { key, count, trusted, played } = fact.lines;
    if (typeof key !== 'string' || key.length === 0 || key.length > 256 || !Number.isSafeInteger(count) || count < 0) {
      throw new Error('Invalid profile lines');
    }
    if (played !== undefined && ![played.games, played.pieces, played.ticks].every((value) => Number.isSafeInteger(value) && value >= 0)) {
      throw new Error('Invalid profile game totals');
    }
    const date = dailyWindow(now).date;
    const saved = profile.progress.dailyLines;
    const digest = digestKey(key);
    const today: DailyLinesProgress = saved?.date === date ? saved : {
      date, lines: 0, trusted: 0, keys: [], ...(saved?.date === offsetDate(date, -1) ? { previousKeys: saved.keys } : {}),
    };
    // A shard whose clock is behind another's may still see yesterday; it never rewinds the count.
    if ((count > 0 || (played && played.games > 0)) && !(saved && saved.date > date) && !today.keys.includes(digest) &&
      !today.previousKeys?.includes(digest) && today.keys.length < MAX_DAILY_LINE_KEYS) {
      const day: DailyLinesProgress = { ...today, lines: today.lines + count, trusted: today.trusted + (trusted ? count : 0),
        keys: [...today.keys, digest] };
      profile.progress.dailyLines = day;
      const totals = profile.progress.totals ?? { games: 0, lines: 0, pieces: 0, ticks: 0 };
      profile.progress.totals = {
        games: totals.games + (played?.games ?? 1), lines: totals.lines + count,
        pieces: totals.pieces + (played?.pieces ?? 0), ticks: totals.ticks + (played?.ticks ?? 0),
      };
      changed = true;
      for (const target of DAILY_LINES_TARGETS) if (day.lines >= target) unlock(dailyLinesId(target));
    }
  }
  if (changed) profile.updatedAt = now;
  return { profile, ...(month ? { month } : {}), changed };
}

export class MemoryProfileStore implements ProfileStore {
  private readonly profiles = new Map<string, PlayerProfile>();
  private readonly months = new Map<string, Map<string, DailyCompletionMonth>>();
  private readonly deleted = new Set<string>();

  async read(account: string): Promise<PlayerProfile | null> {
    checkAccount(account);
    return structuredClone(this.profiles.get(account) ?? null);
  }

  async award(account: string, fact: AchievementFact, now: number): Promise<void> {
    checkAccount(account);
    if (this.deleted.has(account)) return;
    const calendar = this.months.get(account) ?? new Map<string, DailyCompletionMonth>();
    const window = factMonths(fact).flatMap((key) => calendar.has(key) ? [calendar.get(key)!] : []);
    const next = applyAchievementFact(this.profiles.get(account) ?? null, window, fact, now);
    if (!next.changed) return;
    this.profiles.set(account, next.profile);
    if (next.month) calendar.set(next.month.month, next.month);
    this.months.set(account, calendar);
  }

  async delete(account: string): Promise<void> {
    checkAccount(account);
    this.deleted.add(account);
    this.profiles.delete(account);
    this.months.delete(account);
  }
}

export class LimitedProfileStore implements ProfileStore {
  private readonly store: ProfileStore;
  private readonly budget: ScoreStoreBudget;

  constructor(store: ProfileStore, budget: ScoreStoreBudget) { this.store = store; this.budget = budget; }
  read(account: string) { return this.budget.run('read', () => this.store.read(account), 'profile.read'); }
  award(account: string, fact: AchievementFact, now: number) {
    return this.budget.run('write', () => this.store.award(account, fact, now), 'profile.award');
  }
  delete(account: string) { return this.budget.run('write', () => this.store.delete(account), 'profile.delete'); }
}