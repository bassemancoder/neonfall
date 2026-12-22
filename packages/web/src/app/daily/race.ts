import type { DailyRankedEntry } from '@neonfall/core/net';
import { translate } from '@/i18n';
import type { RacePass } from '@/render/race';
import { formatScore } from '../format';

/** The server sends at most this many rows; a full page means more players sit below it. */
export const RACE_BOARD_ROWS = 200;

export interface RaceRival {
  /** Stable within a run: the gamer tag, or a reserved key for the player's own earlier best. */
  key: string;
  name: string;
  score: number;
  /** The player's own best result today, shown as "Your best". */
  best: boolean;
}

export interface RaceStanding {
  /** Estimated place among other players, or null below the downloaded top rows. */
  rank: number | null;
  /** Nearest rivals still ahead, highest score first. */
  ahead: readonly RaceRival[];
}

export const OWN_BEST_KEY = '\u0000best';

/**
 * Live position against today's Daily standings. Passing needs a strictly higher score:
 * the server breaks ties in favour of the earlier submission.
 */
export class DailyRace {
  /** Highest score first. */
  private rivals: RaceRival[] = [];
  private cutoff: number | null = null;
  private score = 0;

  constructor(entries: readonly DailyRankedEntry[] = [], own: readonly DailyRankedEntry[] = []) {
    this.setStandings(entries, own);
  }

  /**
   * Replaces the standings without announcing anyone the score had already passed. `own` holds the
   * player's rows, which can rank below the downloaded top `entries`.
   */
  setStandings(entries: readonly DailyRankedEntry[], own: readonly DailyRankedEntry[] = []): void {
    const best = new Map<string, number>();
    let mine: number | null = null;
    for (const entry of [...entries, ...own]) {
      if (entry.isMine) mine = Math.max(mine ?? 0, entry.score);
      // An account can hold one row per input type; a rival is passed once.
      else best.set(entry.name, Math.max(best.get(entry.name) ?? 0, entry.score));
    }
    const rivals: RaceRival[] = [...best].map(([name, score]) => ({ key: name, name, score, best: false }));
    if (mine !== null) rivals.push({ key: OWN_BEST_KEY, name: '', score: mine, best: true });
    this.rivals = rivals.sort((a, b) => b.score - a.score || Number(a.best) - Number(b.best));
    this.cutoff = entries.length >= RACE_BOARD_ROWS ? Math.min(...entries.map((entry) => entry.score)) : null;
  }

  /** Records the run's score and returns the rivals it passed since the previous call, highest first. */
  update(score: number): RaceRival[] {
    const previous = this.score;
    if (score <= previous) return [];
    this.score = score;
    return this.rivals.filter((rival) => rival.score >= previous && rival.score < score);
  }

  standing(count = 1): RaceStanding {
    const ahead = this.rivals.filter((rival) => rival.score >= this.score);
    const others = ahead.filter((rival) => !rival.best).length;
    const outside = this.cutoff !== null && this.score < this.cutoff;
    return { rank: outside ? null : others + 1, ahead: ahead.slice(-count) };
  }

  get current(): number {
    return this.score;
  }
}

function rivalName(rival: RaceRival): string {
  return rival.best ? translate('Your best') : rival.name;
}

/** Rank and nearest rival for the HUD chip. */
export interface RaceChip {
  rank: string;
  next: string | null;
  /** Points still needed to pass the next rival, already signed. */
  gap: string | null;
}

export function raceChip(race: DailyRace): RaceChip {
  const { rank, ahead } = race.standing();
  const next = ahead[0];
  return {
    rank: rank === null ? `${RACE_BOARD_ROWS}+` : `#${rank}`,
    next: next ? rivalName(next) : null,
    gap: next ? `+${formatScore(next.score - race.current + 1)}` : null,
  };
}

export function racePass(rival: RaceRival): RacePass {
  return { key: rival.key, name: rivalName(rival), best: rival.best };
}

/** One spoken line for a pass, naming at most the first rival so a burst stays short. */
export function raceAnnouncement(passed: readonly RaceRival[], rank: number | null): string {
  const first = passed[0];
  if (!first) return '';
  const place = rank === null ? translate('outside the top {{limit}}', { limit: RACE_BOARD_ROWS }) : `#${rank}`;
  if (first.best && passed.length === 1) return translate('New best today! Now {{place}}.', { place });
  return passed.length === 1
    ? translate('Passed {{name}}. Now {{place}}.', { name: rivalName(first), place })
    : translate('racePassedPlayers', { count: passed.length, place });
}
