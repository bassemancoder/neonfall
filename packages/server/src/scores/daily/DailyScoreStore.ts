import {
  BOARD_CAPACITY, CONTROL_TYPES, DAILY_DAY_MS, DAILY_REPLAY_VERSION, MAX_SCORES_PER_PLAYER, compareDailyEntries, scoreSlotKey,
  type ControlType, type DailyChallenge, type ScoreEntry, type ScoreSlot,
} from '@neonfall/core/net';
import type { ScoreStoreBudget } from '../store/LimitedScoreStore';

export interface DailyScoreEntry extends ScoreEntry {
  controlType: ControlType;
  replayId?: string;
  replayVersion?: number;
}

export interface DailyScoreRecord extends DailyScoreEntry {
  replayData?: string;
}

export interface DailyScoreStore {
  challenge(id: string): Promise<DailyChallenge | null>;
  createChallenge(challenge: DailyChallenge): Promise<DailyChallenge>;
  top(challenge: DailyChallenge): Promise<DailyScoreEntry[]>;
  get(challenge: DailyChallenge, slot: ScoreSlot): Promise<DailyScoreEntry | null>;
  own(challenge: DailyChallenge, playerId: string): Promise<DailyScoreEntry[]>;
  leader(challenge: DailyChallenge, replayId: string): Promise<DailyScoreRecord | null>;
  saveBest(challenge: DailyChallenge, entry: DailyScoreRecord, beforeSave?: () => Promise<void>): Promise<DailyScoreEntry>;
  rank(challenge: DailyChallenge, entry: DailyScoreEntry): Promise<number>;
  /** Removes every input slot the owner holds on these challenges; returns how many existed. */
  deleteOwner(challenges: readonly DailyChallenge[], playerId: string): Promise<number>;
}

export class MemoryDailyScoreStore implements DailyScoreStore {
  private readonly challenges = new Map<string, DailyChallenge>();
  private readonly scores = new Map<string, Map<string, DailyScoreRecord>>();
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  private prune(): void {
    for (const [id, challenge] of this.challenges) {
      if (challenge.endsAt + DAILY_DAY_MS <= this.now()) {
        this.challenges.delete(id);
        this.scores.delete(id);
      }
    }
  }

  async challenge(id: string): Promise<DailyChallenge | null> {
    this.prune();
    const challenge = this.challenges.get(id);
    return challenge ? { ...challenge } : null;
  }

  async createChallenge(challenge: DailyChallenge): Promise<DailyChallenge> {
    this.prune();
    if (challenge.endsAt + DAILY_DAY_MS <= this.now()) throw new Error('Daily challenge expired');
    if (!this.challenges.has(challenge.id)) this.challenges.set(challenge.id, { ...challenge });
    return { ...this.challenges.get(challenge.id)! };
  }

  async top(challenge: DailyChallenge): Promise<DailyScoreEntry[]> {
    this.prune();
    return [...(this.scores.get(challenge.id)?.values() ?? [])]
      .sort(compareDailyEntries).slice(0, BOARD_CAPACITY).map(dailyScoreMetadata);
  }

  async get(challenge: DailyChallenge, slot: ScoreSlot): Promise<DailyScoreEntry | null> {
    this.prune();
    const key = scoreSlotKey(slot);
    const entry = this.scores.get(challenge.id)?.get(key);
    return entry ? dailyScoreMetadata(entry) : null;
  }

  async own(challenge: DailyChallenge, playerId: string): Promise<DailyScoreEntry[]> {
    this.prune();
    const scores = this.scores.get(challenge.id);
    const entries = CONTROL_TYPES.flatMap((controlType) => {
      const entry = scores?.get(scoreSlotKey({ playerId, controlType }));
      return entry ? [entry] : [];
    });
    return dailyOwnMetadata(entries, playerId);
  }

  async leader(challenge: DailyChallenge, replayId: string): Promise<DailyScoreRecord | null> {
    this.prune();
    let leader: DailyScoreRecord | null = null;
    for (const entry of this.scores.get(challenge.id)?.values() ?? []) {
      if (!leader || compareDailyEntries(entry, leader) < 0) leader = entry;
    }
    return leader ? {
      ...dailyScoreMetadata(leader),
      ...(leader.replayId === replayId && leader.replayData ? { replayData: leader.replayData } : {}),
    } : null;
  }

  async saveBest(challenge: DailyChallenge, entry: DailyScoreRecord, beforeSave?: () => Promise<void>): Promise<DailyScoreEntry> {
    const key = scoreSlotKey(entry);
    this.prune();
    if (!this.challenges.has(challenge.id)) throw new Error('Daily challenge unavailable');
    if (beforeSave) {
      await beforeSave();
      this.prune();
      if (!this.challenges.has(challenge.id)) throw new Error('Daily challenge unavailable');
    }
    const scores = this.scores.get(challenge.id) ?? new Map<string, DailyScoreRecord>();
    const previous = scores.get(key);
    if (!previous || compareDailyEntries(entry, previous) < 0) scores.set(key, { ...entry });
    this.scores.set(challenge.id, scores);
    return dailyScoreMetadata(scores.get(key)!);
  }

  async rank(challenge: DailyChallenge, entry: DailyScoreEntry): Promise<number> {
    this.prune();
    scoreSlotKey(entry);
    return 1 + [...(this.scores.get(challenge.id)?.values() ?? [])]
      .filter((candidate) => compareDailyEntries(candidate, entry) < 0).length;
  }

  async deleteOwner(challenges: readonly DailyChallenge[], playerId: string): Promise<number> {
    let deleted = 0;
    for (const challenge of challenges) {
      const scores = this.scores.get(challenge.id);
      for (const controlType of CONTROL_TYPES) {
        if (scores?.delete(scoreSlotKey({ playerId, controlType }))) deleted++;
      }
    }
    return deleted;
  }
}

export class LimitedDailyScoreStore implements DailyScoreStore {
  private readonly store: DailyScoreStore;
  private readonly budget: ScoreStoreBudget;

  constructor(store: DailyScoreStore, budget: ScoreStoreBudget) {
    this.store = store;
    this.budget = budget;
  }

  challenge(id: string): Promise<DailyChallenge | null> {
    return this.budget.run('read', () => this.store.challenge(id), 'daily.challenge');
  }

  createChallenge(challenge: DailyChallenge): Promise<DailyChallenge> {
    return this.budget.run('write', () => this.store.createChallenge(challenge), 'daily.createChallenge');
  }

  top(challenge: DailyChallenge): Promise<DailyScoreEntry[]> {
    return this.budget.run('read', () => this.store.top(challenge), 'daily.top');
  }

  get(challenge: DailyChallenge, slot: ScoreSlot): Promise<DailyScoreEntry | null> {
    return this.budget.run('read', () => this.store.get(challenge, slot), 'daily.get');
  }

  own(challenge: DailyChallenge, playerId: string): Promise<DailyScoreEntry[]> {
    return this.budget.run('read', () => this.store.own(challenge, playerId), 'daily.own');
  }

  leader(challenge: DailyChallenge, replayId: string): Promise<DailyScoreRecord | null> {
    return this.budget.run('read', () => this.store.leader(challenge, replayId), 'daily.leader');
  }

  saveBest(challenge: DailyChallenge, entry: DailyScoreRecord, beforeSave?: () => Promise<void>): Promise<DailyScoreEntry> {
    return this.budget.run('write', () => this.store.saveBest(challenge, entry, beforeSave), 'daily.saveBest');
  }

  rank(challenge: DailyChallenge, entry: DailyScoreEntry): Promise<number> {
    return this.budget.run('read', () => this.store.rank(challenge, entry), 'daily.rank');
  }

  deleteOwner(challenges: readonly DailyChallenge[], playerId: string): Promise<number> {
    return this.budget.run('write', () => this.store.deleteOwner(challenges, playerId), 'daily.deleteOwner');
  }
}

export function dailyScoreMetadata(entry: DailyScoreEntry): DailyScoreEntry {
  scoreSlotKey(entry);
  return {
    playerId: entry.playerId, playerCount: 1, name: entry.name, country: entry.country,
    controlType: entry.controlType, score: entry.score, lines: entry.lines,
    level: entry.level, elapsedTicks: entry.elapsedTicks, piecesPlaced: entry.piecesPlaced,
    createdAt: entry.createdAt,
    ...(entry.replayHash ? { replayHash: entry.replayHash } : {}),
    ...(entry.replayTicks !== undefined ? { replayTicks: entry.replayTicks } : {}),
    ...(entry.replayId && entry.replayVersion === DAILY_REPLAY_VERSION ? { replayId: entry.replayId, replayVersion: entry.replayVersion } : {}),
  };
}

export function dailyOwnMetadata(entries: DailyScoreEntry[], playerId: string): DailyScoreEntry[] {
  const slots = new Set<string>();
  if (entries.length > MAX_SCORES_PER_PLAYER) throw new Error('Invalid daily personal scores');
  const metadata = entries.map((entry) => {
    const key = scoreSlotKey(entry);
    if (entry.playerId !== playerId || slots.has(key)) throw new Error('Invalid daily personal scores');
    slots.add(key);
    return dailyScoreMetadata(entry);
  });
  return metadata.sort(compareDailyEntries);
}