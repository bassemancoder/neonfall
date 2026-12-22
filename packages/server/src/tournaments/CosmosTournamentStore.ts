import type { Container } from '@azure/cosmos';
import { log } from '../log';
import { cosmosAttempt, retryCosmos } from '../cosmosRetry';
import type { StoredReplay } from '../scores/replay/ReplayRecording';
import {
  RATING_APPLIED_LIMIT, TournamentConflict,
  type TournamentRatingRecord, type TournamentRegistrationRecord, type TournamentStateRecord, type TournamentStore,
} from './TournamentStore';

export const RATING_PARTITION = 'tournament:rating';
const RATING_ORDER = 'c.leaderboardId ASC, c.score DESC, c.createdAt ASC, c.id ASC';
// Shares the Daily composite index, so ratings need no new index or infrastructure change.
const RATING_INDEX = [
  { path: '/leaderboardId', order: 'ascending' },
  { path: '/score', order: 'descending' },
  { path: '/createdAt', order: 'ascending' },
  { path: '/id', order: 'ascending' },
];
const RATING_FIELDS = 'c.id, c.ownerId, c.name, c.score, c.createdAt, c.ratedMatches, c.matchWins, c.titles, c.applied, c.updatedAt';
const SAVE_ATTEMPTS = 5;

interface RegistrationDocument extends TournamentRegistrationRecord {
  id: string;
  leaderboardId: string;
  kind: 'tournamentRegistration';
  ttl: number;
}

interface StateDocument extends TournamentStateRecord {
  leaderboardId: string;
  kind: 'tournamentState';
  ttl: number;
  _etag?: string;
}

interface ReplayDocument extends StoredReplay {
  id: string;
  leaderboardId: string;
  kind: 'tournamentReplay';
  ttl: number;
}

interface RatingDocument {
  id: string;
  leaderboardId: typeof RATING_PARTITION;
  kind: 'tournamentRating';
  ownerId: string;
  name: string;
  score: number;
  createdAt: number;
  ratedMatches: number;
  matchWins: number;
  titles: number;
  applied: string[];
  updatedAt: number;
  _etag?: string;
}

function hasStatus(error: unknown, code: number): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function ratingId(ownerId: string): string {
  return `rating:${ownerId}`;
}

function toRating(document: RatingDocument): TournamentRatingRecord {
  return {
    ownerId: document.ownerId, name: document.name, rating: document.score, ratedMatches: document.ratedMatches,
    matchWins: document.matchWins, titles: document.titles, applied: [...(document.applied ?? [])],
    firstRatedAt: document.createdAt, updatedAt: document.updatedAt,
  };
}

function toRatingDocument(record: TournamentRatingRecord): RatingDocument {
  return {
    id: ratingId(record.ownerId), leaderboardId: RATING_PARTITION, kind: 'tournamentRating',
    ownerId: record.ownerId, name: record.name, score: record.rating, createdAt: record.firstRatedAt,
    ratedMatches: record.ratedMatches, matchWins: record.matchWins, titles: record.titles,
    applied: record.applied.slice(-RATING_APPLIED_LIMIT), updatedAt: record.updatedAt,
  };
}

export class CosmosTournamentStore implements TournamentStore {
  private readonly container: Container;
  private readonly now: () => number;
  private ready: Promise<void> | null = null;

  constructor(container: Container, now: () => number) {
    this.container = container;
    this.now = now;
  }

  private requireReady(): Promise<void> {
    this.ready ??= retryCosmos((options) => this.container.read(options), { label: 'tournament.container' }).then(({ resource }) => {
      const indexed = resource?.indexingPolicy?.compositeIndexes?.some((index) =>
        index.length === RATING_INDEX.length && index.every((field, position) =>
          field.path === RATING_INDEX[position]!.path && field.order === RATING_INDEX[position]!.order));
      if (resource?.defaultTtl !== -1 || !indexed) throw new Error('Tournament TTL/index configuration is required');
    }).catch((error: unknown) => { this.ready = null; throw error; });
    return this.ready;
  }

  private ttl(expiresAt: number): number {
    return Math.max(60, Math.ceil((expiresAt - this.now()) / 1000));
  }

  async registrations(tournamentId: string): Promise<TournamentRegistrationRecord[]> {
    await this.requireReady();
    const { resources } = await retryCosmos((options) => this.container.items.query<RegistrationDocument>({
      query: 'SELECT c.ownerId, c.account, c.name, c.registeredAt FROM c WHERE c.leaderboardId = @tournament AND c.kind = @kind',
      parameters: [{ name: '@tournament', value: tournamentId }, { name: '@kind', value: 'tournamentRegistration' }],
    }, { partitionKey: tournamentId, ...options }).fetchAll(), { label: 'tournament.registrations' });
    return resources.map(({ ownerId, account, name, registeredAt }) => ({ ownerId, ...(account ? { account } : {}), name, registeredAt }));
  }

  async registrationCount(tournamentId: string): Promise<number> {
    await this.requireReady();
    const { resources } = await retryCosmos((options) => this.container.items.query<number>({
      query: 'SELECT VALUE COUNT(1) FROM c WHERE c.leaderboardId = @tournament AND c.kind = @kind',
      parameters: [{ name: '@tournament', value: tournamentId }, { name: '@kind', value: 'tournamentRegistration' }],
    }, { partitionKey: tournamentId, ...options }).fetchAll(), { label: 'tournament.registrationCount' });
    const count = resources[0];
    if (!Number.isSafeInteger(count) || count! < 0) throw new Error('Invalid registration count');
    return count!;
  }

  async register(tournamentId: string, record: TournamentRegistrationRecord, expiresAt: number): Promise<void> {
    await this.requireReady();
    const document: RegistrationDocument = {
      ...record, id: `reg:${record.ownerId}`, leaderboardId: tournamentId, kind: 'tournamentRegistration', ttl: this.ttl(expiresAt),
    };
    try {
      // Create-if-absent: a retry after a create that landed answers 409, which already means registered.
      await retryCosmos((options) => this.container.items.create(document, options), { label: 'tournament.register' });
    } catch (error) {
      if (!hasStatus(error, 409)) throw error;
    }
  }

  async unregister(tournamentId: string, ownerId: string): Promise<void> {
    await this.requireReady();
    try {
      await retryCosmos((options) => this.container.item(`reg:${ownerId}`, tournamentId).delete(options), { label: 'tournament.unregister' });
    } catch (error) {
      if (!hasStatus(error, 404)) throw error;
    }
  }

  async loadState(tournamentId: string): Promise<{ state: TournamentStateRecord; etag: string } | null> {
    await this.requireReady();
    const { resource } = await retryCosmos((options) => this.container.item('state', tournamentId).read<StateDocument>(options),
      { label: 'tournament.loadState' })
      .catch((error: unknown) => { if (hasStatus(error, 404)) return { resource: undefined }; throw error; });
    if (!resource?._etag) return null;
    const { leaderboardId: _partition, kind: _kind, ttl: _ttl, _etag, ...state } = resource;
    return {
      state: {
        id: state.id === 'state' ? tournamentId : state.id, status: state.status, startedAt: state.startedAt,
        entrants: state.entrants, bracket: state.bracket, rated: state.rated ?? [], titled: state.titled ?? false,
        rooms: state.rooms ?? {}, replays: state.replays ?? {}, updatedAt: state.updatedAt,
        ...(state.profileAwards ? { profileAwards: state.profileAwards } : {}),
      },
      etag: _etag,
    };
  }

  async saveState(state: TournamentStateRecord, etag: string | null, expiresAt: number): Promise<string> {
    await this.requireReady();
    const document = {
      ...state, id: 'state', leaderboardId: state.id, kind: 'tournamentState' as const, ttl: this.ttl(expiresAt),
    };
    try {
      const response = etag === null
        ? await cosmosAttempt((options) => this.container.items.create(document, options))
        : await cosmosAttempt((options) => this.container.item('state', state.id)
          .replace(document, { accessCondition: { type: 'IfMatch', condition: etag }, ...options }));
      const saved = response.resource?._etag ?? response.etag;
      if (!saved) throw new Error('Missing tournament concurrency token');
      return saved;
    } catch (error) {
      if (hasStatus(error, 409) || hasStatus(error, 412)) throw new TournamentConflict('Tournament state changed');
      throw error;
    }
  }

  async ratings(ownerIds: readonly string[]): Promise<Map<string, TournamentRatingRecord>> {
    await this.requireReady();
    const result = new Map<string, TournamentRatingRecord>();
    for (const ownerId of ownerIds) {
      const document = await this.readRating(ownerId);
      if (document) result.set(ownerId, toRating(document));
    }
    return result;
  }

  private async readRating(ownerId: string): Promise<RatingDocument | null> {
    const { resource } = await retryCosmos((options) => this.container.item(ratingId(ownerId), RATING_PARTITION).read<RatingDocument>(options),
      { label: 'tournament.readRating' })
      .catch((error: unknown) => { if (hasStatus(error, 404)) return { resource: undefined }; throw error; });
    return resource && resource.ownerId === ownerId ? resource : null;
  }

  async updateRating(
    ownerId: string, change: (current: TournamentRatingRecord | null) => TournamentRatingRecord | null,
  ): Promise<TournamentRatingRecord | null> {
    await this.requireReady();
    for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
      const previous = await this.readRating(ownerId);
      const current = previous ? toRating(previous) : null;
      const next = change(current);
      if (!next) return current;
      const document = toRatingDocument({ ...next, ownerId });
      try {
        if (previous) {
          if (!previous._etag) throw new Error('Missing rating concurrency token');
          const condition = previous._etag;
          await cosmosAttempt((options) => this.container.item(document.id, RATING_PARTITION).replace(document, {
            accessCondition: { type: 'IfMatch', condition }, ...options,
          }));
        } else {
          await cosmosAttempt((options) => this.container.items.create(document, options));
        }
        return toRating(document);
      } catch (error) {
        if (!hasStatus(error, 409) && !hasStatus(error, 412)) throw error;
        log.debug('cosmosWriteConflict', { store: 'tournamentRating', attempt: attempt + 1 });
      }
    }
    log.error('cosmosWriteContention', { store: 'tournamentRating', attempts: SAVE_ATTEMPTS });
    throw new Error('Tournament rating write contention');
  }

  async ranking(limit: number): Promise<TournamentRatingRecord[]> {
    await this.requireReady();
    const { resources } = await retryCosmos((options) => this.container.items.query<RatingDocument>({
      query: `SELECT ${RATING_FIELDS} FROM c WHERE c.leaderboardId = @partition ORDER BY ${RATING_ORDER} OFFSET 0 LIMIT @limit`,
      parameters: [{ name: '@partition', value: RATING_PARTITION }, { name: '@limit', value: limit }],
    }, { partitionKey: RATING_PARTITION, ...options }).fetchAll(), { label: 'tournament.ranking' });
    return resources.map(toRating);
  }

  async rank(record: TournamentRatingRecord): Promise<number> {
    await this.requireReady();
    const { resources } = await retryCosmos((options) => this.container.items.query<number>({
      query: 'SELECT VALUE COUNT(1) FROM c WHERE c.leaderboardId = @partition AND (c.score > @score OR (c.score = @score AND c.createdAt < @createdAt) OR (c.score = @score AND c.createdAt = @createdAt AND c.id < @id))',
      parameters: [
        { name: '@partition', value: RATING_PARTITION }, { name: '@score', value: record.rating },
        { name: '@createdAt', value: record.firstRatedAt }, { name: '@id', value: ratingId(record.ownerId) },
      ],
    }, { partitionKey: RATING_PARTITION, ...options }).fetchAll(), { label: 'tournament.rank' });
    const preceding = resources[0];
    if (!Number.isSafeInteger(preceding) || preceding! < 0) throw new Error('Invalid tournament rank');
    return preceding! + 1;
  }

  async deleteRating(ownerId: string): Promise<boolean> {
    await this.requireReady();
    try {
      await retryCosmos((options) => this.container.item(ratingId(ownerId), RATING_PARTITION).delete(options), { label: 'tournament.deleteRating' });
      return true;
    } catch (error) {
      if (hasStatus(error, 404)) return false;
      throw error;
    }
  }

  async saveReplay(tournamentId: string, key: string, replay: StoredReplay, expiresAt: number): Promise<void> {
    await this.requireReady();
    const document: ReplayDocument = {
      id: `replay:${key}`, leaderboardId: tournamentId, kind: 'tournamentReplay', ttl: this.ttl(expiresAt),
      replayId: replay.replayId, replayVersion: replay.replayVersion, replayData: replay.replayData,
    };
    await retryCosmos((options) => this.container.items.upsert(document, options), { label: 'tournament.saveReplay' });
  }

  async loadReplay(tournamentId: string, key: string): Promise<StoredReplay | null> {
    await this.requireReady();
    const { resource } = await retryCosmos((options) => this.container.item(`replay:${key}`, tournamentId).read<ReplayDocument>(options),
      { label: 'tournament.loadReplay' })
      .catch((error: unknown) => { if (hasStatus(error, 404)) return { resource: undefined }; throw error; });
    if (!resource || resource.kind !== 'tournamentReplay') return null;
    return { replayId: resource.replayId, replayVersion: resource.replayVersion, replayData: resource.replayData };
  }
}
