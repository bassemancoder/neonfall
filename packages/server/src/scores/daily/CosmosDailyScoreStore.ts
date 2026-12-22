import type { Container } from '@azure/cosmos';
import {
  BOARD_CAPACITY, CONTROL_TYPES, DAILY_DAY_MS, MAX_SCORES_PER_PLAYER, compareDailyEntries, isDailyChallenge, scoreSlotKey,
  type DailyChallenge, type ScoreSlot,
} from '@neonfall/core/net';
import { dailyOwnMetadata, dailyScoreMetadata, type DailyScoreEntry, type DailyScoreRecord, type DailyScoreStore } from './DailyScoreStore';
import { log } from '../../log';
import { cosmosAttempt, retryCosmos } from '../../cosmosRetry';

const SAVE_ATTEMPTS = 5;

const CHALLENGES_PARTITION = 'daily:challenges';
const DAILY_ORDER = 'c.leaderboardId ASC, c.score DESC, c.createdAt ASC, c.id ASC';
const SCORE_FIELDS = 'c.playerId, c.playerCount, c.name, c.country, c.controlType, c.score, c.lines, c.level, c.elapsedTicks, c.piecesPlaced, c.createdAt, c.replayHash, c.replayTicks, c.replayId, c.replayVersion';
const DAILY_INDEX = [
  { path: '/leaderboardId', order: 'ascending' },
  { path: '/score', order: 'descending' },
  { path: '/createdAt', order: 'ascending' },
  { path: '/id', order: 'ascending' },
];

interface ScoreDocument extends DailyScoreRecord {
  id: string;
  leaderboardId: string;
  expiresAt: number;
  ttl: number;
  _etag?: string;
}

export class CosmosDailyScoreStore implements DailyScoreStore {
  private readonly container: Container;
  private readonly now: () => number;
  private ready: Promise<void> | null = null;

  constructor(container: Container, now: () => number) {
    this.container = container;
    this.now = now;
  }

  private requireReady(): Promise<void> {
    this.ready ??= retryCosmos((options) => this.container.read(options), { label: 'daily.container' }).then(({ resource }) => {
      const indexed = resource?.indexingPolicy?.compositeIndexes?.some((index) =>
        index.length === DAILY_INDEX.length && index.every((field, position) =>
          field.path === DAILY_INDEX[position].path && field.order === DAILY_INDEX[position].order));
      if (resource?.defaultTtl !== -1 || !indexed) throw new Error('Daily leaderboard TTL/index configuration is required');
    }).catch((error: unknown) => { this.ready = null; throw error; });
    return this.ready;
  }

  private ttl(challenge: DailyChallenge): { expiresAt: number; ttl: number } {
    const expiresAt = challenge.endsAt + DAILY_DAY_MS;
    const ttl = Math.ceil((expiresAt - this.now()) / 1000);
    if (ttl <= 0) throw new Error('Daily challenge expired');
    return { expiresAt, ttl };
  }

  async challenge(id: string): Promise<DailyChallenge | null> {
    await this.requireReady();
    const { resource } = await retryCosmos((options) => this.container.item(id, CHALLENGES_PARTITION).read<DailyChallenge>(options),
      { label: 'daily.challenge' })
      .catch((error: unknown) => { if (hasStatus(error, 404)) return { resource: undefined }; throw error; });
    if (!resource) return null;
    if (!isDailyChallenge(resource)) throw new Error('Unsupported daily challenge');
    if (resource.endsAt + DAILY_DAY_MS <= this.now()) return null;
    return {
      id: resource.id, date: resource.date, mode: resource.mode, seed: resource.seed,
      startsAt: resource.startsAt, endsAt: resource.endsAt, rulesVersion: resource.rulesVersion,
    };
  }

  async createChallenge(challenge: DailyChallenge): Promise<DailyChallenge> {
    await this.requireReady();
    try {
      // Create-if-absent: a retry after a create that landed answers 409 and reads the stored challenge.
      const document = { ...challenge, leaderboardId: CHALLENGES_PARTITION, ...this.ttl(challenge) };
      await retryCosmos((options) => this.container.items.create(document, options), { label: 'daily.createChallenge' });
      return { ...challenge };
    } catch (error) {
      if (!hasStatus(error, 409)) throw error;
      const existing = await this.challenge(challenge.id);
      if (!existing) throw new Error('Daily challenge unavailable');
      return existing;
    }
  }

  async top(challenge: DailyChallenge): Promise<DailyScoreEntry[]> {
    await this.requireReady();
    if (challenge.endsAt + DAILY_DAY_MS <= this.now()) return [];
    const { resources } = await retryCosmos((options) => this.container.items.query<ScoreDocument>({
      query: `SELECT ${SCORE_FIELDS} FROM c WHERE c.leaderboardId = @board ORDER BY ${DAILY_ORDER} OFFSET 0 LIMIT @limit`,
      parameters: [{ name: '@board', value: challenge.id }, { name: '@limit', value: BOARD_CAPACITY }],
    }, { partitionKey: challenge.id, ...options }).fetchAll(), { label: 'daily.top' });
    return resources.map(dailyScoreMetadata);
  }

  async leader(challenge: DailyChallenge, replayId: string): Promise<DailyScoreRecord | null> {
    await this.requireReady();
    if (challenge.endsAt + DAILY_DAY_MS <= this.now()) return null;
    const { resources } = await retryCosmos((options) => this.container.items.query<ScoreDocument>({
      query: `SELECT TOP 1 ${SCORE_FIELDS}, c.expiresAt, IIF(c.replayId = @replayId, c.replayData, null) AS replayData FROM c WHERE c.leaderboardId = @board ORDER BY ${DAILY_ORDER}`,
      parameters: [{ name: '@board', value: challenge.id }, { name: '@replayId', value: replayId }],
    }, { partitionKey: challenge.id, ...options }).fetchAll(), { label: 'daily.leader' });
    const entry = resources[0];
    return entry && entry.expiresAt > this.now()
      ? { ...dailyScoreMetadata(entry), ...(entry.replayId === replayId && entry.replayData ? { replayData: entry.replayData } : {}) } : null;
  }

  private async read(challenge: DailyChallenge, slot: ScoreSlot): Promise<ScoreDocument | null> {
    const { resource } = await retryCosmos((options) => this.container.item(`${challenge.id}:${scoreSlotKey(slot)}`, challenge.id)
      .read<ScoreDocument>(options), { label: 'daily.read' })
      .catch((error: unknown) => { if (hasStatus(error, 404)) return { resource: undefined }; throw error; });
    if (!resource || !(resource.expiresAt > this.now())) return null;
    if (scoreSlotKey(resource) !== scoreSlotKey(slot)) throw new Error('Invalid daily score slot');
    return resource;
  }

  async get(challenge: DailyChallenge, slot: ScoreSlot): Promise<DailyScoreEntry | null> {
    await this.requireReady();
    const resource = await this.read(challenge, slot);
    return resource ? dailyScoreMetadata(resource) : null;
  }

  async own(challenge: DailyChallenge, playerId: string): Promise<DailyScoreEntry[]> {
    await this.requireReady();
    if (challenge.endsAt + DAILY_DAY_MS <= this.now()) return [];
    const { resources } = await retryCosmos((options) => this.container.items.query<DailyScoreEntry>({
      query: `SELECT TOP @limit ${SCORE_FIELDS} FROM c WHERE c.leaderboardId = @board AND c.playerId = @playerId`,
      parameters: [
        { name: '@board', value: challenge.id }, { name: '@playerId', value: playerId },
        { name: '@limit', value: MAX_SCORES_PER_PLAYER + 1 },
      ],
    }, { partitionKey: challenge.id, ...options }).fetchAll(), { label: 'daily.own' });
    if (challenge.endsAt + DAILY_DAY_MS <= this.now()) return [];
    return dailyOwnMetadata(resources, playerId);
  }

  async saveBest(challenge: DailyChallenge, entry: DailyScoreRecord, beforeSave?: () => Promise<void>): Promise<DailyScoreEntry> {
    const key = scoreSlotKey(entry);
    await this.requireReady();
    if (beforeSave) {
      this.ttl(challenge);
      await beforeSave();
    }
    for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
      const previous = await this.read(challenge, entry);
      if (previous && compareDailyEntries(entry, previous) >= 0) return dailyScoreMetadata(previous);
      const document: ScoreDocument = {
        ...entry, id: `${challenge.id}:${key}`, leaderboardId: challenge.id, ...this.ttl(challenge),
      };
      if (Buffer.byteLength(JSON.stringify(document)) > 1_900_000) throw new Error('Daily replay document too large');
      try {
        if (previous) {
          if (!previous._etag) throw new Error('Missing daily score concurrency token');
          const condition = previous._etag;
          await cosmosAttempt((options) => this.container.item(document.id, challenge.id).replace(document, {
            accessCondition: { type: 'IfMatch', condition }, ...options,
          }));
        } else {
          await cosmosAttempt((options) => this.container.items.create(document, options));
        }
        return dailyScoreMetadata(entry);
      } catch (error) {
        if (!hasStatus(error, 409) && !hasStatus(error, 412)) throw error;
        log.debug('cosmosWriteConflict', { store: 'daily', partition: challenge.id, attempt: attempt + 1, statusCode: hasStatus(error, 409) ? 409 : 412 });
      }
    }
    log.error('cosmosWriteContention', { store: 'daily', partition: challenge.id, attempts: SAVE_ATTEMPTS });
    throw new Error('Daily leaderboard write contention');
  }

  async deleteOwner(challenges: readonly DailyChallenge[], playerId: string): Promise<number> {
    await this.requireReady();
    let deleted = 0;
    for (const challenge of challenges) {
      if (challenge.id === CHALLENGES_PARTITION) continue;
      for (const controlType of CONTROL_TYPES) {
        try {
          const id = `${challenge.id}:${scoreSlotKey({ playerId, controlType })}`;
          await retryCosmos((options) => this.container.item(id, challenge.id).delete(options), { label: 'daily.delete' });
          deleted++;
        } catch (error) {
          if (!hasStatus(error, 404)) throw error;
        }
      }
    }
    return deleted;
  }

  async rank(challenge: DailyChallenge, entry: DailyScoreEntry): Promise<number> {
    const key = scoreSlotKey(entry);
    await this.requireReady();
    const { resources } = await retryCosmos((options) => this.container.items.query<number>({
      query: 'SELECT VALUE COUNT(1) FROM c WHERE c.leaderboardId = @board AND (c.score > @score OR (c.score = @score AND c.createdAt < @createdAt) OR (c.score = @score AND c.createdAt = @createdAt AND c.id < @id))',
      parameters: [
        { name: '@board', value: challenge.id }, { name: '@score', value: entry.score },
        { name: '@createdAt', value: entry.createdAt }, { name: '@id', value: `${challenge.id}:${key}` },
      ],
    }, { partitionKey: challenge.id, ...options }).fetchAll(), { label: 'daily.rank' });
    const preceding = resources[0];
    if (!Number.isSafeInteger(preceding) || preceding < 0) throw new Error('Invalid daily rank');
    return preceding + 1;
  }
}

function hasStatus(error: unknown, code: number): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}
