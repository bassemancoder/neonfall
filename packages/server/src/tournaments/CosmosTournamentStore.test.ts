import { describe, expect, it, vi } from 'vitest';
import type { Container, SqlQuerySpec } from '@azure/cosmos';
import { CosmosTournamentStore, RATING_PARTITION } from './CosmosTournamentStore';
import { TournamentConflict, type TournamentRatingRecord, type TournamentStateRecord } from './TournamentStore';

const TOURNAMENT = 'tournament:2026-09-28:jst';

function fixture(indexed = true) {
  const documents = new Map<string, Record<string, unknown>>();
  let version = 0;
  const properties = {
    defaultTtl: -1, indexingPolicy: { compositeIndexes: indexed ? [[
      { path: '/leaderboardId', order: 'ascending' }, { path: '/score', order: 'descending' },
      { path: '/createdAt', order: 'ascending' }, { path: '/id', order: 'ascending' },
    ]] : [] },
  };
  const create = vi.fn(async (document: Record<string, unknown>) => {
    const key = `${document.leaderboardId}/${document.id}`;
    if (documents.has(key)) throw { code: 409 };
    const saved = { ...document, _etag: String(++version) };
    documents.set(key, saved);
    return { resource: saved, etag: saved._etag };
  });
  const replace = vi.fn(async (key: string, document: Record<string, unknown>, options: { accessCondition: { condition: string } }) => {
    if (documents.get(key)?._etag !== options.accessCondition.condition) throw { code: 412 };
    const saved = { ...document, _etag: String(++version) };
    documents.set(key, saved);
    return { resource: saved, etag: saved._etag };
  });
  const queries: SqlQuerySpec[] = [];
  const query = vi.fn((spec: SqlQuerySpec, options: { partitionKey: string }) => ({
    fetchAll: async () => {
      queries.push(spec);
      const parameters = new Map(spec.parameters?.map(({ name, value }) => [name, value]));
      let rows = [...documents.values()].filter((row) => row.leaderboardId === options.partitionKey);
      if (parameters.has('@kind')) rows = rows.filter((row) => row.kind === parameters.get('@kind'));
      if (spec.query.includes('COUNT(1)') && parameters.has('@score')) {
        const score = Number(parameters.get('@score'));
        const createdAt = Number(parameters.get('@createdAt'));
        return { resources: [rows.filter((row) => Number(row.score) > score ||
          (row.score === score && Number(row.createdAt) < createdAt) ||
          (row.score === score && row.createdAt === createdAt && String(row.id) < String(parameters.get('@id')))).length] };
      }
      if (spec.query.includes('COUNT(1)')) return { resources: [rows.length] };
      rows.sort((left, right) => Number(right.score) - Number(left.score) || Number(left.createdAt) - Number(right.createdAt));
      return { resources: rows.slice(0, Number(parameters.get('@limit') ?? rows.length)) };
    },
  }));
  const upsert = vi.fn(async (document: Record<string, unknown>) => {
    const saved = { ...document, _etag: String(++version) };
    documents.set(`${document.leaderboardId}/${document.id}`, saved);
    return { resource: saved, etag: saved._etag };
  });
  const container = {
    read: vi.fn(async () => ({ resource: properties })), items: { create, query, upsert },
    item: vi.fn((id: string, partition: string) => {
      const key = `${partition}/${id}`;
      return {
        read: vi.fn(async () => ({ resource: documents.has(key) ? { ...documents.get(key) } : undefined })),
        replace: (document: Record<string, unknown>, options: { accessCondition: { condition: string } }) => replace(key, document, options),
        delete: vi.fn(async () => {
          if (!documents.delete(key)) throw { code: 404 };
          return {};
        }),
      };
    }),
  };
  return { store: new CosmosTournamentStore(container as unknown as Container, () => 1_000), documents, queries };
}

const rating = (ownerId: string, value: number, firstRatedAt: number): TournamentRatingRecord => ({
  ownerId, name: ownerId.slice(-4), rating: value, ratedMatches: 1, matchWins: 1, titles: 0, applied: [], firstRatedAt, updatedAt: firstRatedAt,
});

describe('Cosmos tournament storage', () => {
  it('retains account incarnations and profile checkpoints across recovery', async () => {
    const { store, queries } = fixture();
    const registration = { ownerId: 'acct:a', account: 'a'.repeat(22), name: 'Player1', registeredAt: 5 };
    await store.register(TOURNAMENT, registration, 10_000_000);
    expect(await store.registrations(TOURNAMENT)).toEqual([registration]);
    expect(queries.at(-1)!.query).toContain('c.account');
    const state: TournamentStateRecord = { id: TOURNAMENT, status: 'finished', startedAt: 1,
      entrants: [{ ...registration, rating: 1500, ratedMatches: 0, seed: 1 }], bracket: null,
      rated: [], titled: true, profileAwards: ['r1m0', 'title'], rooms: {}, replays: {}, updatedAt: 1 };
    await store.saveState(state, null, 10_000_000);
    expect((await store.loadState(TOURNAMENT))!.state).toEqual(state);
  });

  it('refuses to run without the item TTL and ranking index', async () => {
    await expect(fixture(false).store.ranking(10)).rejects.toThrow(/TTL\/index/);
  });

  it('keeps one registration per account in the tournament partition, with an expiring TTL', async () => {
    const { store, documents } = fixture();
    await store.register(TOURNAMENT, { ownerId: 'acct:a', name: 'Ada', registeredAt: 5 }, 1_000 + 30 * 86_400_000);
    await store.register(TOURNAMENT, { ownerId: 'acct:a', name: 'Ada', registeredAt: 9 }, 1_000 + 30 * 86_400_000);
    expect(await store.registrations(TOURNAMENT)).toEqual([{ ownerId: 'acct:a', name: 'Ada', registeredAt: 5 }]);
    expect(await store.registrationCount(TOURNAMENT)).toBe(1);
    expect(documents.get(`${TOURNAMENT}/reg:acct:a`)).toMatchObject({ kind: 'tournamentRegistration', ttl: 30 * 86_400 });
    await store.unregister(TOURNAMENT, 'acct:a');
    await store.unregister(TOURNAMENT, 'acct:a');
    expect(await store.registrationCount(TOURNAMENT)).toBe(0);
  });

  it('saves bracket state with optimistic concurrency', async () => {
    const { store } = fixture();
    const state: TournamentStateRecord = {
      id: TOURNAMENT, status: 'running', startedAt: 1, entrants: [], bracket: null, rated: [], titled: false, rooms: {}, replays: {}, updatedAt: 1,
    };
    const etag = await store.saveState(state, null, 10_000_000);
    await expect(store.saveState(state, null, 10_000_000)).rejects.toBeInstanceOf(TournamentConflict);
    const next = await store.saveState({ ...state, status: 'finished' }, etag, 10_000_000);
    await expect(store.saveState(state, etag, 10_000_000)).rejects.toBeInstanceOf(TournamentConflict);
    expect(await store.loadState(TOURNAMENT)).toEqual({ state: { ...state, status: 'finished' }, etag: next });
    expect(await store.loadState('tournament:2026-09-29:jst')).toBeNull();
  });

  it('orders the ranking by rating and counts a rank beyond the page', async () => {
    const { store, documents, queries } = fixture();
    for (const record of [rating('acct:low', 1400, 1), rating('acct:top', 1700, 3), rating('acct:mid', 1500, 2), rating('acct:tie', 1500, 1)]) {
      await store.updateRating(record.ownerId, () => record);
    }
    expect((await store.ranking(10)).map((record) => record.ownerId)).toEqual(['acct:top', 'acct:tie', 'acct:mid', 'acct:low']);
    expect(await store.rank(rating('acct:mid', 1500, 2))).toBe(3);
    expect(queries.some((spec) => spec.query.includes('ORDER BY c.leaderboardId ASC, c.score DESC, c.createdAt ASC, c.id ASC'))).toBe(true);
    expect(documents.get(`${RATING_PARTITION}/rating:acct:top`)).toMatchObject({ kind: 'tournamentRating', score: 1700, createdAt: 3 });
    expect(documents.get(`${RATING_PARTITION}/rating:acct:top`)).not.toHaveProperty('ttl');
    expect(await store.deleteRating('acct:top')).toBe(true);
    expect(await store.deleteRating('acct:top')).toBe(false);
  });

  it('retries a rating update after a concurrent write and skips a change that returns null', async () => {
    const { store, documents } = fixture();
    await store.updateRating('acct:a', () => rating('acct:a', 1500, 1));
    let calls = 0;
    const updated = await store.updateRating('acct:a', (current) => {
      calls++;
      if (calls === 1) {
        const key = `${RATING_PARTITION}/rating:acct:a`;
        documents.set(key, { ...documents.get(key), _etag: 'raced' });
      }
      return { ...current!, rating: current!.rating + 10 };
    });
    expect(calls).toBe(2);
    expect(updated?.rating).toBe(1510);
    expect((await store.updateRating('acct:a', () => null))?.rating).toBe(1510);
  });

  it('keeps final replays in the tournament partition, expiring with it', async () => {
    const { store, documents } = fixture();
    const replay = { replayId: '8b0f2c1e-4a4d-4c6e-9f0a-1b2c3d4e5f60', replayVersion: 3, replayData: 'H4sI' };
    await store.saveReplay(TOURNAMENT, 'r2m0:1', replay, 1_000 + 30 * 86_400_000);
    expect(documents.get(`${TOURNAMENT}/replay:r2m0:1`)).toMatchObject({ kind: 'tournamentReplay', ttl: 30 * 86_400 });
    expect(await store.loadReplay(TOURNAMENT, 'r2m0:1')).toEqual(replay);
    expect(await store.loadReplay(TOURNAMENT, 'r2m0:2')).toBeNull();
  });
});
