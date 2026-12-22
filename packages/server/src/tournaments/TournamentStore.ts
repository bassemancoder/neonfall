import type { TournamentBracket, TournamentStatus } from '@neonfall/core/net';
import type { ScoreStoreBudget } from '../scores/store/LimitedScoreStore';
import type { StoredReplay } from '../scores/replay/ReplayRecording';

export interface TournamentRegistrationRecord {
  ownerId: string;
  account?: string;
  name: string;
  registeredAt: number;
}

export interface TournamentEntrantRecord extends TournamentRegistrationRecord {
  rating: number;
  ratedMatches: number;
  /** One-based seed; entrants are stored in seed order. */
  seed: number;
}

export interface TournamentStateRecord {
  id: string;
  status: Extract<TournamentStatus, 'running' | 'finished' | 'cancelled'>;
  startedAt: number;
  entrants: TournamentEntrantRecord[];
  bracket: TournamentBracket | null;
  /** Match ids whose ratings were already applied, so recovery never charges a series twice. */
  rated: string[];
  titled: boolean;
  profileAwards?: string[];
  /** Live room codes by match id, so every shard can offer Watch for the final rounds. */
  rooms: Record<string, string>;
  /** Game indexes with a saved public recording, by match id; only the final records. */
  replays: Record<string, number[]>;
  updatedAt: number;
}

export interface TournamentRatingRecord {
  ownerId: string;
  name: string;
  rating: number;
  ratedMatches: number;
  matchWins: number;
  titles: number;
  /** Recent tournament match keys already applied; bounded so the document never grows. */
  applied: string[];
  firstRatedAt: number;
  updatedAt: number;
}

export class TournamentConflict extends Error {}

export const RATING_APPLIED_LIMIT = 32;

export interface TournamentStore {
  registrations(tournamentId: string): Promise<TournamentRegistrationRecord[]>;
  registrationCount(tournamentId: string): Promise<number>;
  register(tournamentId: string, record: TournamentRegistrationRecord, expiresAt: number): Promise<void>;
  unregister(tournamentId: string, ownerId: string): Promise<void>;
  loadState(tournamentId: string): Promise<{ state: TournamentStateRecord; etag: string } | null>;
  /** Creates when etag is null, otherwise replaces only that version; throws TournamentConflict on a race. */
  saveState(state: TournamentStateRecord, etag: string | null, expiresAt: number): Promise<string>;
  ratings(ownerIds: readonly string[]): Promise<Map<string, TournamentRatingRecord>>;
  /** Read-modify-write with optimistic concurrency; a null change leaves the record as it is. */
  updateRating(ownerId: string, change: (current: TournamentRatingRecord | null) => TournamentRatingRecord | null): Promise<TournamentRatingRecord | null>;
  ranking(limit: number): Promise<TournamentRatingRecord[]>;
  rank(record: TournamentRatingRecord): Promise<number>;
  deleteRating(ownerId: string): Promise<boolean>;
  /** Keyed `<matchId>:<game>` in the tournament's partition; expires with the tournament. */
  saveReplay(tournamentId: string, key: string, replay: StoredReplay, expiresAt: number): Promise<void>;
  loadReplay(tournamentId: string, key: string): Promise<StoredReplay | null>;
}

/** Orders ratings like the Cosmos composite index: rating, then earliest rated, then owner. */
export function compareRatings(left: TournamentRatingRecord, right: TournamentRatingRecord): number {
  return right.rating - left.rating || left.firstRatedAt - right.firstRatedAt ||
    (left.ownerId < right.ownerId ? -1 : left.ownerId > right.ownerId ? 1 : 0);
}

export class MemoryTournamentStore implements TournamentStore {
  private readonly registered = new Map<string, Map<string, TournamentRegistrationRecord>>();
  private readonly states = new Map<string, { state: TournamentStateRecord; etag: string }>();
  private readonly ratingRecords = new Map<string, TournamentRatingRecord>();
  private readonly replays = new Map<string, StoredReplay>();
  private version = 0;

  async registrations(tournamentId: string): Promise<TournamentRegistrationRecord[]> {
    return [...(this.registered.get(tournamentId)?.values() ?? [])].map((record) => ({ ...record }));
  }

  async registrationCount(tournamentId: string): Promise<number> {
    return this.registered.get(tournamentId)?.size ?? 0;
  }

  async register(tournamentId: string, record: TournamentRegistrationRecord): Promise<void> {
    const records = this.registered.get(tournamentId) ?? new Map<string, TournamentRegistrationRecord>();
    if (!records.has(record.ownerId)) records.set(record.ownerId, { ...record });
    this.registered.set(tournamentId, records);
  }

  async unregister(tournamentId: string, ownerId: string): Promise<void> {
    this.registered.get(tournamentId)?.delete(ownerId);
  }

  async loadState(tournamentId: string): Promise<{ state: TournamentStateRecord; etag: string } | null> {
    const saved = this.states.get(tournamentId);
    return saved ? { state: structuredClone(saved.state), etag: saved.etag } : null;
  }

  async saveState(state: TournamentStateRecord, etag: string | null): Promise<string> {
    const saved = this.states.get(state.id);
    if ((saved?.etag ?? null) !== etag) throw new TournamentConflict('Tournament state changed');
    const next = String(++this.version);
    this.states.set(state.id, { state: structuredClone(state), etag: next });
    return next;
  }

  async ratings(ownerIds: readonly string[]): Promise<Map<string, TournamentRatingRecord>> {
    const result = new Map<string, TournamentRatingRecord>();
    for (const ownerId of ownerIds) {
      const record = this.ratingRecords.get(ownerId);
      if (record) result.set(ownerId, structuredClone(record));
    }
    return result;
  }

  async updateRating(
    ownerId: string, change: (current: TournamentRatingRecord | null) => TournamentRatingRecord | null,
  ): Promise<TournamentRatingRecord | null> {
    const current = this.ratingRecords.get(ownerId);
    const next = change(current ? structuredClone(current) : null);
    if (!next) return current ? structuredClone(current) : null;
    this.ratingRecords.set(ownerId, structuredClone({ ...next, ownerId }));
    return structuredClone(next);
  }

  async ranking(limit: number): Promise<TournamentRatingRecord[]> {
    return [...this.ratingRecords.values()].sort(compareRatings).slice(0, limit).map((record) => structuredClone(record));
  }

  async rank(record: TournamentRatingRecord): Promise<number> {
    return [...this.ratingRecords.values()].filter((other) => compareRatings(other, record) < 0).length + 1;
  }

  async deleteRating(ownerId: string): Promise<boolean> {
    return this.ratingRecords.delete(ownerId);
  }

  async saveReplay(tournamentId: string, key: string, replay: StoredReplay): Promise<void> {
    this.replays.set(`${tournamentId}|${key}`, { ...replay });
  }

  async loadReplay(tournamentId: string, key: string): Promise<StoredReplay | null> {
    const replay = this.replays.get(`${tournamentId}|${key}`);
    return replay ? { ...replay } : null;
  }
}

/** Keeps tournament traffic inside its own small operation allowance; not a Cosmos spending cap. */
export class LimitedTournamentStore implements TournamentStore {
  private readonly store: TournamentStore;
  private readonly budget: ScoreStoreBudget;

  constructor(store: TournamentStore, budget: ScoreStoreBudget) {
    this.store = store;
    this.budget = budget;
  }

  registrations(tournamentId: string) { return this.budget.run('read', () => this.store.registrations(tournamentId), 'tournament.registrations'); }
  registrationCount(tournamentId: string) { return this.budget.run('read', () => this.store.registrationCount(tournamentId), 'tournament.count'); }
  register(tournamentId: string, record: TournamentRegistrationRecord, expiresAt: number) {
    return this.budget.run('write', () => this.store.register(tournamentId, record, expiresAt), 'tournament.register');
  }
  unregister(tournamentId: string, ownerId: string) { return this.budget.run('write', () => this.store.unregister(tournamentId, ownerId), 'tournament.unregister'); }
  loadState(tournamentId: string) { return this.budget.run('read', () => this.store.loadState(tournamentId), 'tournament.state'); }
  saveState(state: TournamentStateRecord, etag: string | null, expiresAt: number) {
    return this.budget.run('write', () => this.store.saveState(state, etag, expiresAt), 'tournament.save');
  }
  ratings(ownerIds: readonly string[]) { return this.budget.run('read', () => this.store.ratings(ownerIds), 'tournament.ratings'); }
  updateRating(ownerId: string, change: (current: TournamentRatingRecord | null) => TournamentRatingRecord | null) {
    return this.budget.run('write', () => this.store.updateRating(ownerId, change), 'tournament.rating');
  }
  ranking(limit: number) { return this.budget.run('read', () => this.store.ranking(limit), 'tournament.ranking'); }
  rank(record: TournamentRatingRecord) { return this.budget.run('read', () => this.store.rank(record), 'tournament.rank'); }
  deleteRating(ownerId: string) { return this.budget.run('write', () => this.store.deleteRating(ownerId), 'tournament.deleteRating'); }
  saveReplay(tournamentId: string, key: string, replay: StoredReplay, expiresAt: number) {
    return this.budget.run('write', () => this.store.saveReplay(tournamentId, key, replay, expiresAt), 'tournament.saveReplay');
  }
  loadReplay(tournamentId: string, key: string) { return this.budget.run('read', () => this.store.loadReplay(tournamentId, key), 'tournament.replay'); }
}
