import { describe, expect, it, vi } from 'vitest';
import type { Container, SqlQuerySpec } from '@azure/cosmos';
import { CONTROL_TYPES, DAILY_REPLAY_VERSION, DAILY_RULES_VERSION, dailyChallengeId, dailyWindow, scoreSlotKey, type DailyChallenge } from '@neonfall/core/net';
import { CosmosDailyScoreStore } from './CosmosDailyScoreStore';
import type { DailyScoreEntry } from './DailyScoreStore';

const window = dailyWindow(Date.parse('2026-09-15T12:00:00Z'));
const challenge: DailyChallenge = { ...window, id: dailyChallengeId(window.date, 'marathon'), mode: 'marathon', seed: 42, rulesVersion: DAILY_RULES_VERSION };
const entry: DailyScoreEntry = {
  playerId: 'acct:private', playerCount: 1, name: 'Ada', country: 'XX', controlType: 'keyboard',
  score: 100, lines: 1, level: 1, elapsedTicks: 50, piecesPlaced: 1, createdAt: window.startsAt + 100,
  replayHash: 'private-hash', replayTicks: 50,
};

function fixture() {
  const documents = new Map<string, Record<string, unknown>>();
  let version = 0;
  let now = window.startsAt;
  const properties = {
    defaultTtl: -1, indexingPolicy: { compositeIndexes: [[
      { path: '/leaderboardId', order: 'ascending' }, { path: '/score', order: 'descending' },
      { path: '/createdAt', order: 'ascending' }, { path: '/id', order: 'ascending' },
    ]] },
  };
  const create = vi.fn(async (document: Record<string, unknown>) => {
    const key = `${document.leaderboardId}/${document.id}`;
    if (documents.has(key)) throw { code: 409 };
    documents.set(key, { ...document, _etag: String(++version) });
    return { resource: document };
  });
  const replace = vi.fn(async (key: string, document: Record<string, unknown>, options: { accessCondition: { condition: string } }) => {
    if (documents.get(key)?._etag !== options.accessCondition.condition) throw { code: 412 };
    documents.set(key, { ...document, _etag: String(++version) });
    return { resource: document };
  });
  const fetchAll = vi.fn(async (spec: SqlQuerySpec): Promise<{ resources: unknown[] }> => {
    const parameters = new Map(spec.parameters?.map(({ name, value }) => [name, value]));
    let rows = [...documents.values()].filter((document) => document.leaderboardId === parameters.get('@board'));
    if (spec.query.includes('COUNT(1)')) {
      return { resources: [rows.filter((row) => Number(row.score) > Number(parameters.get('@score'))
        || (row.score === parameters.get('@score') && Number(row.createdAt) < Number(parameters.get('@createdAt')))
        || (row.score === parameters.get('@score') && row.createdAt === parameters.get('@createdAt')
          && String(row.id) < String(parameters.get('@id')))).length] };
    }
    if (parameters.has('@playerId')) rows = rows.filter((row) => row.playerId === parameters.get('@playerId'));
    rows.sort((left, right) => Number(right.score) - Number(left.score)
      || Number(left.createdAt) - Number(right.createdAt)
      || (String(left.id) < String(right.id) ? -1 : String(left.id) > String(right.id) ? 1 : 0));
    rows = rows.slice(0, spec.query.includes('TOP 1 ') ? 1 : Number(parameters.get('@limit') ?? rows.length));
    return { resources: rows.map((row) => {
      const copy = { ...row };
      if (!spec.query.includes('AS replayData') || row.replayId !== parameters.get('@replayId')) delete copy.replayData;
      return copy;
    }) };
  });
  const query = vi.fn((spec: SqlQuerySpec) => ({ fetchAll: () => fetchAll(spec) }));
  const container = {
    read: vi.fn(async () => ({ resource: properties })), items: { create, query },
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
  return {
    store: new CosmosDailyScoreStore(container as unknown as Container, () => now),
    second: new CosmosDailyScoreStore(container as unknown as Container, () => now),
    container, documents, properties, create, replace, query, fetchAll, setNow: (value: number) => { now = value; },
  };
}

describe('Cosmos daily score storage', () => {
  it('deletes every input slot of one owner by ID, leaving other owners and descriptors', async () => {
    const { store, documents, container } = fixture();
    await store.createChallenge(challenge);
    await store.saveBest(challenge, entry);
    await store.saveBest(challenge, { ...entry, controlType: 'touch', replayHash: 'touch-hash' });
    await store.saveBest(challenge, { ...entry, playerId: 'acct:other', replayHash: 'other-hash' });
    const guarded = { ...challenge, id: 'daily:challenges' };
    container.item.mockClear();
    await expect(store.deleteOwner([challenge, guarded], entry.playerId)).resolves.toBe(2);
    expect(container.item.mock.calls.filter(([, partition]) => partition === 'daily:challenges')).toEqual([]);
    expect(container.item).toHaveBeenCalledTimes(CONTROL_TYPES.length);
    expect([...documents.keys()].sort()).toEqual([
      `${challenge.id}/${challenge.id}:${scoreSlotKey({ playerId: 'acct:other', controlType: 'keyboard' })}`,
      `daily:challenges/${challenge.id}`,
    ]);
    await expect(store.deleteOwner([challenge], entry.playerId)).resolves.toBe(0);
  });
  it.each([0, DAILY_RULES_VERSION + 1])('never replaces an existing rules-v%i descriptor or its seed', async (rulesVersion) => {
    const { store, documents, create, replace } = fixture();
    const key = `daily:challenges/${challenge.id}`;
    const original = { ...challenge, seed: 9182, rulesVersion, leaderboardId: 'daily:challenges',
      expiresAt: challenge.endsAt + 86400000, ttl: 172800, _etag: 'original' };
    documents.set(key, original);
    await expect(store.challenge(challenge.id)).rejects.toThrow('Unsupported daily challenge');
    expect(create).not.toHaveBeenCalled();
    await expect(store.createChallenge(challenge)).rejects.toThrow('Unsupported daily challenge');
    expect(create).toHaveBeenCalledOnce();
    expect(replace).not.toHaveBeenCalled();
    expect(documents.size).toBe(1);
    expect(documents.get(key)).toEqual(original);
  });

  it('requires daily TTL and the exact ranking index before writing', async () => {
    const missingTtl = fixture();
    const beforeSave = vi.fn(async () => {});
    missingTtl.properties.defaultTtl = 0;
    await expect(missingTtl.store.createChallenge(challenge)).rejects.toThrow('TTL/index');
    await expect(missingTtl.store.saveBest(challenge, entry, beforeSave)).rejects.toThrow('TTL/index');
    expect(missingTtl.create).not.toHaveBeenCalled();
    const missingIndex = fixture();
    missingIndex.properties.indexingPolicy.compositeIndexes = [];
    await expect(missingIndex.store.saveBest(challenge, entry, beforeSave)).rejects.toThrow('TTL/index');
    expect(missingIndex.create).not.toHaveBeenCalled();
    expect(beforeSave).not.toHaveBeenCalled();
  });

  it('checks calendar expiry before awarding and again after an awaited award', async () => {
    const { store, create, setNow } = fixture();
    const expiredAt = challenge.endsAt + 86_400_000;
    const beforeSave = vi.fn(async () => {});
    setNow(expiredAt);
    await expect(store.saveBest(challenge, entry, beforeSave)).rejects.toThrow('expired');
    expect(beforeSave).not.toHaveBeenCalled();
    setNow(window.startsAt);
    await expect(store.saveBest(challenge, entry, async () => { setNow(expiredAt); })).rejects.toThrow('expired');
    expect(create).not.toHaveBeenCalled();
  });

  it('resolves concurrent descriptor creation to the one persisted seed without leaking metadata', async () => {
    const { store, second, create } = fixture();
    const descriptors = await Promise.all([
      store.createChallenge(challenge), second.createChallenge({ ...challenge, seed: 99 }),
    ]);
    expect(descriptors).toEqual([challenge, challenge]);
    expect(await second.challenge(challenge.id)).toEqual(challenge);
    expect(create.mock.calls[0][0]).toMatchObject({ leaderboardId: 'daily:challenges', ttl: 172800 });
  });

  it('uses ETag conflicts to prevent a concurrent lower or later score overwriting the best', async () => {
    const { store, second, replace } = fixture();
    await store.saveBest(challenge, entry);
    await Promise.all([
      store.saveBest(challenge, { ...entry, score: 300, createdAt: window.startsAt + 50 }),
      second.saveBest(challenge, { ...entry, score: 200 }),
    ]);
    expect(await second.get(challenge, entry)).toMatchObject({ score: 300, createdAt: window.startsAt + 50 });
    await Promise.all([
      second.saveBest(challenge, { ...entry, score: 300, createdAt: window.startsAt + 80 }),
      store.saveBest(challenge, { ...entry, score: 300, createdAt: window.startsAt + 10 }),
    ]);
    expect(await store.get(challenge, entry)).toMatchObject({ score: 300, createdAt: window.startsAt + 10 });
    expect(replace.mock.calls.every((call) => typeof call[2].accessCondition.condition === 'string')).toBe(true);
  });

  it('retries conflicting same-slot creates without losing the better score or its recording', async () => {
    const { store, second, create, documents } = fixture();
    await Promise.all([
      store.saveBest(challenge, { ...entry, replayId: 'lower', replayVersion: DAILY_REPLAY_VERSION, replayData: 'lower-recording' }),
      second.saveBest(challenge, { ...entry, score: 200, replayId: 'better', replayVersion: DAILY_REPLAY_VERSION, replayData: 'better-recording' }),
    ]);
    expect(create).toHaveBeenCalledTimes(2);
    expect(documents.size).toBe(1);
    expect(documents.get(`${challenge.id}/${challenge.id}:${scoreSlotKey(entry)}`))
      .toMatchObject({ score: 200, replayId: 'better', replayData: 'better-recording' });
  });

  it('keeps expiry tied to the end of Yesterday even after an update', async () => {
    const { store, create, replace, setNow } = fixture();
    await store.saveBest(challenge, entry);
    expect(create.mock.calls[0][0]).toMatchObject({ ttl: 172800, expiresAt: window.endsAt + 86400000 });
    setNow(window.endsAt);
    await store.saveBest(challenge, { ...entry, score: 200 });
    expect(replace.mock.calls[0][1]).toMatchObject({ ttl: 86400, expiresAt: window.endsAt + 86400000 });
    setNow(window.endsAt + 86400000);
    expect(await store.get(challenge, entry)).toBeNull();
    expect(await store.top(challenge)).toEqual([]);
    await expect(store.saveBest(challenge, { ...entry, score: 300 })).rejects.toThrow('expired');
  });

  it('queries one daily partition with score, earliest admission, and stable ID order', async () => {
    const { store, query, fetchAll } = fixture();
    fetchAll.mockResolvedValueOnce({ resources: [{ ...entry, id: 'document', leaderboardId: challenge.id, ttl: 1000 }] });
    expect(await store.top(challenge)).toEqual([entry]);
    expect(query.mock.calls[0]).toEqual([{
      query: 'SELECT c.playerId, c.playerCount, c.name, c.country, c.controlType, c.score, c.lines, c.level, c.elapsedTicks, c.piecesPlaced, c.createdAt, c.replayHash, c.replayTicks, c.replayId, c.replayVersion FROM c WHERE c.leaderboardId = @board ORDER BY c.leaderboardId ASC, c.score DESC, c.createdAt ASC, c.id ASC OFFSET 0 LIMIT @limit',
      parameters: [{ name: '@board', value: challenge.id }, { name: '@limit', value: 200 }],
    }, { partitionKey: challenge.id, abortSignal: expect.any(AbortSignal) }]);
    fetchAll.mockResolvedValueOnce({ resources: [250] });
    expect(await store.rank(challenge, entry)).toBe(251);
    expect(query.mock.calls[1]).toEqual([{
      query: expect.stringContaining('c.createdAt < @createdAt'),
      parameters: [
        { name: '@board', value: challenge.id }, { name: '@score', value: entry.score },
        { name: '@createdAt', value: entry.createdAt }, { name: '@id', value: `${challenge.id}:${scoreSlotKey(entry)}` },
      ],
    }, { partitionKey: challenge.id, abortSignal: expect.any(AbortSignal) }]);
  });

  it('bounds conditional retries on a persistently contested document', async () => {
    const { store, replace } = fixture();
    await store.saveBest(challenge, entry);
    replace.mockRejectedValue({ code: 412 });
    await expect(store.saveBest(challenge, { ...entry, score: 200 })).rejects.toThrow('contention');
    expect(replace).toHaveBeenCalledTimes(5);
  });

  it('replaces score and recording together and reads only one leader recording', async () => {
    const { store, second, documents, fetchAll, query } = fixture();
    const first = { ...entry, replayId: 'first', replayVersion: DAILY_REPLAY_VERSION, replayData: 'first-recording' };
    const better = { ...first, score: 300, replayId: 'better', replayData: 'better-recording' };
    await store.saveBest(challenge, first);
    await Promise.all([
      store.saveBest(challenge, better),
      second.saveBest(challenge, { ...first, score: 200, replayId: 'lower', replayData: 'lower-recording' }),
    ]);
    const stored = documents.get(`${challenge.id}/${challenge.id}:${scoreSlotKey(entry)}`)!;
    expect(stored).toMatchObject(better);
    expect(await store.get(challenge, entry)).not.toHaveProperty('replayData');
    fetchAll.mockResolvedValueOnce({ resources: [stored] });
    expect(await store.leader(challenge, better.replayId)).toEqual(better);
    expect(query.mock.calls[0]).toEqual([{
      query: 'SELECT TOP 1 c.playerId, c.playerCount, c.name, c.country, c.controlType, c.score, c.lines, c.level, c.elapsedTicks, c.piecesPlaced, c.createdAt, c.replayHash, c.replayTicks, c.replayId, c.replayVersion, c.expiresAt, IIF(c.replayId = @replayId, c.replayData, null) AS replayData FROM c WHERE c.leaderboardId = @board ORDER BY c.leaderboardId ASC, c.score DESC, c.createdAt ASC, c.id ASC',
      parameters: [{ name: '@board', value: challenge.id }, { name: '@replayId', value: better.replayId }],
    }, { partitionKey: challenge.id, abortSignal: expect.any(AbortSignal) }]);
    fetchAll.mockResolvedValueOnce({ resources: [{ ...stored, replayData: null }] });
    const stale = await store.leader(challenge, first.replayId);
    expect(stale).toMatchObject({ score: better.score, replayId: better.replayId });
    expect(stale).not.toHaveProperty('replayData');
    expect(query.mock.calls[1]).toEqual([{
      query: expect.stringContaining('IIF(c.replayId = @replayId, c.replayData, null) AS replayData'),
      parameters: [{ name: '@board', value: challenge.id }, { name: '@replayId', value: first.replayId }],
    }, { partitionKey: challenge.id, abortSignal: expect.any(AbortSignal) }]);
    fetchAll.mockResolvedValueOnce({ resources: [stored] });
    expect((await store.top(challenge))[0]).not.toHaveProperty('replayData');
  });

  it('creates and updates four distinct slots concurrently without replacing another input', async () => {
    const { store, second, documents, create } = fixture();
    await Promise.all(CONTROL_TYPES.map((controlType, index) => (index % 2 ? second : store).saveBest(challenge, {
      ...entry, controlType, replayHash: controlType, replayId: controlType, replayVersion: DAILY_REPLAY_VERSION, replayData: `${controlType}-recording`,
    })));
    expect(create.mock.calls.map(([document]) => document.id).sort())
      .toEqual(CONTROL_TYPES.map((controlType) => `${challenge.id}:${scoreSlotKey({ ...entry, controlType })}`).sort());
    expect(documents.size).toBe(4);
    const own = await store.own(challenge, entry.playerId);
    expect(own.map((row) => row.controlType)).toEqual(['gamepad', 'keyboard', 'touch', 'unknown']);
    expect(await Promise.all(own.map((row) => store.rank(challenge, row)))).toEqual([1, 2, 3, 4]);
    expect(await second.saveBest(challenge, { ...entry, controlType: 'touch', score: 50 })).toEqual(own[2]);
    await Promise.all([
      store.saveBest(challenge, { ...entry, score: 200 }),
      second.saveBest(challenge, { ...entry, score: 300 }),
      store.saveBest(challenge, { ...entry, controlType: 'touch', score: 150 }),
    ]);
    expect((await second.own(challenge, entry.playerId)).map((row) => [row.controlType, row.score]))
      .toEqual([['keyboard', 300], ['touch', 150], ['gamepad', 100], ['unknown', 100]]);
    expect(await store.get(challenge, { ...entry, controlType: 'gamepad' })).toEqual(own[0]);
    expect(await store.get(challenge, entry)).not.toHaveProperty('replayId');
    expect(await store.own(challenge, 'different-owner')).toEqual([]);
  });

  it('reads bounded owner metadata and exact overall ranks beyond the top 200', async () => {
    const { store, query } = fixture();
    for (let index = 0; index < 205; index++) await store.saveBest(challenge, { ...entry, playerId: `other-${index}`, score: 1000 });
    for (const controlType of CONTROL_TYPES) await store.saveBest(challenge, {
      ...entry, controlType, replayId: controlType, replayVersion: DAILY_REPLAY_VERSION, replayData: 'private-recording',
    });
    expect(await store.top(challenge)).toHaveLength(200);
    query.mockClear();
    const own = await store.own(challenge, entry.playerId);
    expect(own).toHaveLength(4);
    expect(own.every((row) => !('replayData' in row))).toBe(true);
    expect(query.mock.calls).toEqual([[{
      query: 'SELECT TOP @limit c.playerId, c.playerCount, c.name, c.country, c.controlType, c.score, c.lines, c.level, c.elapsedTicks, c.piecesPlaced, c.createdAt, c.replayHash, c.replayTicks, c.replayId, c.replayVersion FROM c WHERE c.leaderboardId = @board AND c.playerId = @playerId',
      parameters: [
        { name: '@board', value: challenge.id }, { name: '@playerId', value: entry.playerId }, { name: '@limit', value: 5 },
      ],
    }, { partitionKey: challenge.id, abortSignal: expect.any(AbortSignal) }]]);
    expect(await Promise.all(own.map((row) => store.rank(challenge, row)))).toEqual([206, 207, 208, 209]);
    expect(query.mock.calls.slice(1).map(([spec]) => spec.parameters?.find((parameter) => parameter.name === '@id')?.value))
      .toEqual(own.map((row) => `${challenge.id}:${scoreSlotKey(row)}`));
  });

  it.each([undefined, null, '', 'controller', 'keyboard:touch'])('fails closed on invalid stored or incoming input %s', async (controlType) => {
    const { store, documents, create, fetchAll } = fixture();
    const invalid = { ...entry, controlType } as unknown as DailyScoreEntry;
    await expect(store.saveBest(challenge, invalid)).rejects.toThrow('control type');
    expect(create).not.toHaveBeenCalled();
    documents.set(`${challenge.id}/${challenge.id}:${scoreSlotKey(entry)}`, { ...invalid, expiresAt: window.endsAt + 86400000 });
    await expect(store.get(challenge, entry)).rejects.toThrow('control type');
    await expect(store.saveBest(challenge, { ...entry, score: 200 })).rejects.toThrow('control type');
    fetchAll.mockResolvedValueOnce({ resources: [{ ...invalid }] });
    await expect(store.top(challenge)).rejects.toThrow('control type');
    fetchAll.mockResolvedValueOnce({ resources: [{ ...invalid }] });
    await expect(store.own(challenge, entry.playerId)).rejects.toThrow('control type');
    fetchAll.mockResolvedValueOnce({ resources: [{ ...invalid, expiresAt: window.endsAt + 86400000 }] });
    await expect(store.leader(challenge, 'replay')).rejects.toThrow('control type');
  });

  it('rejects duplicate, foreign, or over-limit personal results instead of truncating them', async () => {
    const { store, fetchAll } = fixture();
    for (const resources of [
      [entry, entry], [{ ...entry, playerId: 'different-owner' }],
      [...CONTROL_TYPES.map((controlType) => ({ ...entry, controlType })), entry],
    ]) {
      fetchAll.mockResolvedValueOnce({ resources });
      await expect(store.own(challenge, entry.playerId)).rejects.toThrow('Invalid daily personal scores');
    }
  });

  it('expires every input slot at the same fixed instant and discards an own read crossing expiry', async () => {
    const { store, documents, setNow, fetchAll } = fixture();
    for (const controlType of CONTROL_TYPES) await store.saveBest(challenge, { ...entry, controlType });
    setNow(window.endsAt);
    await store.saveBest(challenge, { ...entry, controlType: 'touch', score: 200 });
    expect([...documents.values()].every((row) => row.expiresAt === window.endsAt + 86400000)).toBe(true);
    expect(await store.own(challenge, entry.playerId)).toHaveLength(4);
    fetchAll.mockImplementationOnce(async () => {
      setNow(window.endsAt + 86400000);
      return { resources: [...documents.values()] };
    });
    expect(await store.own(challenge, entry.playerId)).toEqual([]);
    for (const controlType of CONTROL_TYPES) expect(await store.get(challenge, { ...entry, controlType })).toBeNull();
    await expect(store.saveBest(challenge, { ...entry, score: 300 })).rejects.toThrow('expired');
  });
});