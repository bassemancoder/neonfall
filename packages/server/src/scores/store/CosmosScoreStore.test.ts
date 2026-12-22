import { beforeEach, describe, expect, it, vi } from 'vitest';
import { versusMatchConfig } from '@neonfall/core/game';
import { BLOCK_GEOMETRIES } from '@neonfall/core/engine/types';
import { BOARD_CAPACITY, LEADERBOARD_SCOPES, MAX_SCORES_PER_PLAYER, leaderboardId, leaderboardSupportsMode, scoreScopeFor, scoreSlotKey } from '@neonfall/core/net';
import { CosmosScoreStore } from './CosmosScoreStore';
import { MemoryScoreStore, type ScoreRecord } from './ScoreStore';

const cosmos = vi.hoisted(() => ({
  query: vi.fn(),
  fetchAll: vi.fn(),
  create: vi.fn(),
  read: vi.fn(),
  replace: vi.fn(),
  item: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('@azure/cosmos', () => ({
  CosmosClient: vi.fn(function () {
    return {
      database: () => ({
        container: () => ({
          items: { query: cosmos.query, create: cosmos.create },
          item: cosmos.item,
        }),
      }),
    };
  }),
}));

vi.mock('@azure/identity', () => ({ DefaultAzureCredential: vi.fn() }));

/** Every Cosmos call carries the 5-second attempt's abort signal. */
const signal = { abortSignal: expect.any(AbortSignal) };

const entry: ScoreRecord = {
  playerCount: 1,
  controlType: 'keyboard',
  blockGeometry: 'planar',
  source: 'local',
  playerId: 'private-device', replayHash: 'private-replay', name: 'Ada', country: 'XX',
  score: 100, lines: 1, level: 1, elapsedTicks: 100, piecesPlaced: 1, createdAt: 1,
};

const modes = [
  { gameMode: 'marathon', order: 'c.leaderboardId ASC, c.score DESC, c.createdAt DESC' },
  { gameMode: 'sprint', order: 'c.leaderboardId ASC, c.elapsedTicks ASC, c.createdAt DESC' },
  { gameMode: 'ultra', order: 'c.leaderboardId ASC, c.score DESC, c.createdAt DESC' },
  { gameMode: 'blitz', order: 'c.leaderboardId ASC, c.score DESC, c.createdAt DESC' },
  { gameMode: 'cosmic', order: 'c.leaderboardId ASC, c.score DESC, c.createdAt DESC' },
  { gameMode: 'architect', order: 'c.leaderboardId ASC, c.score DESC, c.createdAt DESC' },
] as const;

beforeEach(() => {
  vi.resetAllMocks();
  cosmos.query.mockReturnValue({ fetchAll: cosmos.fetchAll });
  cosmos.fetchAll.mockResolvedValue({ resources: [] });
  cosmos.item.mockReturnValue({ delete: cosmos.remove, read: cosmos.read, replace: cosmos.replace });
  cosmos.read.mockResolvedValue({ resource: undefined });
  cosmos.create.mockResolvedValue(undefined);
  cosmos.replace.mockResolvedValue(undefined);
  cosmos.remove.mockResolvedValue(undefined);
});

it.each([
  ['planar', 'marathon:solo:private-device:keyboard'],
  ['projected3d', 'marathon:solo:private-device:keyboard:projected3d'],
] as const)('uses the legacy planar ID and a projected suffix for %s rows', async (blockGeometry, id) => {
  const store = new CosmosScoreStore({
    endpoint: 'https://example.documents.azure.com', database: 'neonfall', container: 'scores',
  });
  await store.put({ gameMode: 'marathon', scope: 'solo' }, { ...entry, blockGeometry });
  expect(cosmos.create.mock.calls[0]?.[0]).toMatchObject({ id, blockGeometry });
});

describe.each(LEADERBOARD_SCOPES)('Cosmos %s leaderboard queries', (scope) => {
  it.each(['keyboard', 'touch', 'gamepad', 'unknown'] as const)('persists and reloads the %s control label without extra metadata', async (controlType) => {
    const scored = { ...entry, playerCount: scope === 'solo' ? 1 : scope === 'teamWar' ? 4 : 6, controlType };
    const store = new CosmosScoreStore({
      endpoint: 'https://example.documents.azure.com', database: 'neonfall', container: 'scores',
    });
    cosmos.fetchAll.mockResolvedValue({ resources: [] });
    await store.put({ gameMode: 'marathon', scope }, scored);
    const partition = leaderboardId('marathon', scope);
    const document = { ...scored, id: `${partition}:${scoreSlotKey(scored)}`, leaderboardId: partition };
    expect(cosmos.create).toHaveBeenCalledExactlyOnceWith(document, signal);
    cosmos.fetchAll.mockResolvedValue({
      resources: [{ ...document, controlCounts: { keyboard: 5 }, _etag: 'metadata' }],
    });
    await expect(store.top({ gameMode: 'marathon', scope })).resolves.toEqual([scored]);
  });

  it.each([undefined, 'mouse', 'controller', '', null, 0, false, {}, ['keyboard']])('rejects missing or corrupt control metadata %j', async (controlType) => {
    cosmos.fetchAll.mockResolvedValue({
      resources: [{ ...entry, playerCount: scope === 'solo' ? 1 : scope === 'teamWar' ? 4 : 3, controlType }],
    });
    const store = new CosmosScoreStore({
      endpoint: 'https://example.documents.azure.com', database: 'neonfall', container: 'scores',
    });
    await expect(store.top({ gameMode: 'marathon', scope })).rejects.toThrow('Invalid leaderboard control type');
  });

  it.each(modes.filter(({ gameMode }) => leaderboardSupportsMode(scope, gameMode)))('reads $gameMode using the deployed composite index', async ({ gameMode, order }) => {
    const partition = leaderboardId(gameMode, scope);
    const scored = { ...entry, playerCount: scope === 'solo' ? 1 : scope === 'teamWar' ? 4 : 3 };
    cosmos.fetchAll.mockResolvedValue({
      resources: [{ ...scored, id: 'document-id', leaderboardId: partition, _etag: 'metadata' }],
    });
    const store = new CosmosScoreStore({
      endpoint: 'https://example.documents.azure.com', database: 'neonfall', container: 'scores',
    });

    await expect(store.top({ gameMode, scope })).resolves.toEqual([scored]);

    expect(cosmos.query).toHaveBeenCalledExactlyOnceWith(
      {
        query: `SELECT c.playerId, c.playerCount, c.name, c.country, c.controlType, c.blockGeometry, c.source, c.score, c.lines, c.level, c.elapsedTicks, c.piecesPlaced, c.createdAt, c.replayHash, c.replayTicks, c.replayId, c.replayVersion FROM c WHERE c.leaderboardId = @board ORDER BY ${order} OFFSET 0 LIMIT @limit`,
        parameters: [
          { name: '@board', value: partition },
          { name: '@limit', value: BOARD_CAPACITY },
        ],
      },
      { partitionKey: partition, ...signal },
    );
  });

  it.each(modes.filter(({ gameMode }) => leaderboardSupportsMode(scope, gameMode)))('writes and trims $gameMode using the deployed composite index', async ({ gameMode, order }) => {
    const partition = leaderboardId(gameMode, scope);
    const scored = { ...entry, playerCount: scope === 'solo' ? 1 : 4 };
    cosmos.fetchAll.mockResolvedValue({ resources: [{ id: 'overflow-id', _etag: 'overflow-version' }] });
    const store = new CosmosScoreStore({
      endpoint: 'https://example.documents.azure.com', database: 'neonfall', container: 'scores',
    });

    await store.put({ gameMode, scope }, scored);

    expect(cosmos.create).toHaveBeenCalledExactlyOnceWith({
      ...scored, id: `${partition}:${scoreSlotKey(scored)}`, leaderboardId: partition,
    }, signal);
    expect(cosmos.query).toHaveBeenCalledExactlyOnceWith(
      {
        query: `SELECT c.id, c._etag FROM c WHERE c.leaderboardId = @board ORDER BY ${order} OFFSET @capacity LIMIT 20`,
        parameters: [
          { name: '@board', value: partition },
          { name: '@capacity', value: BOARD_CAPACITY },
        ],
      },
      { partitionKey: partition, ...signal },
    );
    expect(cosmos.item).toHaveBeenCalledWith('overflow-id', partition);
    expect(cosmos.remove).toHaveBeenCalledExactlyOnceWith({
      accessCondition: { type: 'IfMatch', condition: 'overflow-version' }, ...signal,
    });
  });
});

it.each(['local', 'online'] as const)('round-trips source %s without changing partition keys', async (source) => {
  const store = new CosmosScoreStore({
    endpoint: 'https://example.documents.azure.com', database: 'neonfall', container: 'scores',
  });
  const scored = { ...entry, playerCount: 2, source,
    replayId: '00000000-0000-4000-8000-000000000001', replayVersion: 2, replayData: 'recording' };
  const board = { gameMode: 'marathon' as const, scope: 'versus' as const };
  await store.put(board, scored);
  const document = cosmos.create.mock.calls[0][0];
  expect(document).toEqual({ ...scored, id: `marathon:versus:${scoreSlotKey(scored)}`, leaderboardId: 'marathon:versus' });
  cosmos.fetchAll.mockResolvedValue({ resources: [document] });
  const { replayData: _replayData, ...metadata } = scored;
  expect(await store.top(board)).toEqual([metadata]);
  expect(await store.leader(board, scored.replayId)).toEqual(scored);
  for (const [query] of cosmos.query.mock.calls.slice(1)) expect(query.query).toContain('c.source');
});

it.each([undefined, 'offline', 'unknown', '', null, 0, {}, ['local']])('rejects missing or corrupt source metadata %j', async (source) => {
  const store = new CosmosScoreStore({
    endpoint: 'https://example.documents.azure.com', database: 'neonfall', container: 'scores',
  });
  cosmos.fetchAll.mockResolvedValue({ resources: [{ ...entry, source }] });
  await expect(store.top({ gameMode: 'marathon', scope: 'solo' })).rejects.toThrow('Invalid leaderboard source');
});

it('round-trips private match-end ticks separately from P1 playing time', async () => {
  const scored = { ...entry, playerCount: 3, elapsedTicks: 100, replayTicks: 400 };
  const store = new CosmosScoreStore({
    endpoint: 'https://example.documents.azure.com', database: 'neonfall', container: 'scores',
  });
  cosmos.fetchAll.mockResolvedValue({ resources: [] });
  await store.put({ gameMode: 'marathon', scope: 'versus' }, scored);
  const document = cosmos.create.mock.calls[0][0];
  cosmos.fetchAll.mockResolvedValue({ resources: [document] });
  expect(await store.top({ gameMode: 'marathon', scope: 'versus' })).toEqual([scored]);
  for (const replayTicks of [0, -1, 50, 1.5, 216_001, null, '400']) {
    cosmos.fetchAll.mockResolvedValue({ resources: [{ ...document, replayTicks }] });
    await expect(store.top({ gameMode: 'marathon', scope: 'versus' })).rejects.toThrow('replay ticks');
  }
});

it('rejects missing player counts on solo and multiplayer boards', async () => {
  const { playerCount: _count, ...legacy } = entry;
  cosmos.fetchAll.mockResolvedValue({ resources: [legacy] });
  const store = new CosmosScoreStore({
    endpoint: 'https://example.documents.azure.com', database: 'neonfall', container: 'scores',
  });
  await expect(store.top({ gameMode: 'marathon', scope: 'solo' })).rejects.toThrow('player count');
  await expect(store.top({ gameMode: 'marathon', scope: 'coopStandard' })).rejects.toThrow('player count');
});

describe('conditional Cosmos writes', () => {
  const options = { endpoint: 'https://example.documents.azure.com', database: 'neonfall', container: 'scores' };

  it.each([undefined, null, 'mouse', 'controller', '', 0, false, {}, ['keyboard']])(
    'rejects invalid input %j before any database access', async (controlType) => {
      const store = new CosmosScoreStore(options);
      await expect(store.put({ gameMode: 'marathon', scope: 'solo' }, { ...entry, controlType: controlType as never }))
        .rejects.toThrow('Invalid leaderboard control type');
      expect(cosmos.item).not.toHaveBeenCalled();
      expect(cosmos.create).not.toHaveBeenCalled();
      expect(cosmos.query).not.toHaveBeenCalled();
    },
  );

  it.each(['marathon', 'sprint'] as const)('isolates concurrent %s writes by account, input and board with paired recordings', async (gameMode) => {
    type Document = ScoreRecord & { id: string; leaderboardId: string; _etag: string };
    const documents = new Map<string, Document>();
    let version = 0;
    cosmos.item.mockImplementation((id: string, partition: string) => ({
      read: async () => ({ resource: documents.get(`${partition}|${id}`) }),
      replace: async (document: Document, condition: { accessCondition: { type: string; condition: string } }) => {
        const key = `${partition}|${id}`;
        expect(condition.accessCondition.type).toBe('IfMatch');
        if (documents.get(key)?._etag !== condition.accessCondition.condition) throw { code: 412 };
        expect(document.id).toBe(id);
        documents.set(key, { ...document, _etag: String(++version) });
      },
    }));
    cosmos.create.mockImplementation(async (document: Document) => {
      const key = `${document.leaderboardId}|${document.id}`;
      if (documents.has(key)) throw { code: 409 };
      documents.set(key, { ...document, _etag: String(++version) });
    });
    const boards = [
      { gameMode, scope: 'solo' as const },
      { gameMode, scope: 'versus' as const },
      { gameMode: 'ultra' as const, scope: 'solo' as const },
    ];
    const controls = ['keyboard', 'touch', 'gamepad', 'unknown'] as const;
    const first = new CosmosScoreStore(options);
    const second = new CosmosScoreStore(options);
    const slots = boards.flatMap((board) => ['owner-one', 'owner-two'].flatMap((playerId) =>
      controls.map((controlType, index) => ({
        board,
        original: { ...entry, playerId, controlType, playerCount: board.scope === 'solo' ? 1 : 2,
          score: 1000 - index * 100, elapsedTicks: 100 + index * 100, replayHash: `local-${index}` },
      })),
    ));
    const results = await Promise.all(slots.map(async ({ board, original }) => {
      const improved = { ...original, score: original.score + 1, elapsedTicks: original.elapsedTicks - 1,
        source: 'online' as const, replayHash: `online-${original.controlType}`,
        replayId: '00000000-0000-4000-8000-000000000001', replayVersion: 2, replayData: `recording-${original.controlType}` };
      expect(await Promise.all([first.put(board, original), second.put(board, improved)])).toEqual(['written', 'written']);
      expect(await first.put(board, original)).toBe('notBetter');
      expect(await second.put(board, { ...improved, replayHash: 'equal', source: 'local', replayData: 'wrong-recording' })).toBe('notBetter');
      const partition = leaderboardId(board.gameMode, board.scope);
      expect(documents.get(`${partition}|${partition}:${scoreSlotKey(original)}`)).toEqual({
        ...improved, id: `${partition}:${scoreSlotKey(original)}`, leaderboardId: partition, _etag: expect.any(String),
      });
      return improved;
    }));
    expect(documents.size).toBe(boards.length * 2 * MAX_SCORES_PER_PLAYER);
    expect(results).toHaveLength(documents.size);
    for (const board of boards) for (const playerId of ['owner-one', 'owner-two']) {
      const partition = leaderboardId(board.gameMode, board.scope);
      expect([...documents.values()].filter((row) => row.leaderboardId === partition && row.playerId === playerId)
        .map((row) => row.controlType).sort()).toEqual([...controls].sort());
    }
  });

  it.each(modes)('uses one $gameMode Versus partition and account/input document for local and online results', async ({ gameMode }) => {
    const config = versusMatchConfig({ gameMode, seed: 4, playerCount: 2 });
    const local = { gameMode, scope: scoreScopeFor(config)! };
    for (const board of config.boards) for (const player of board.players) player.local = false;
    const online = { gameMode, scope: scoreScopeFor(config)! };
    expect(local).toEqual(online);
    const partition = `${gameMode}:versus`;
    const documentId = `${partition}:${scoreSlotKey(entry)}`;
    const localResult = { ...entry, playerCount: 2, lines: 40, score: 100, elapsedTicks: 200, replayHash: 'local-run', source: 'local' as const };
    const onlineResult = { ...localResult, score: 200, elapsedTicks: 100, replayHash: 'hosted-run', source: 'online' as const,
      replayId: '00000000-0000-4000-8000-000000000001', replayVersion: 2, replayData: 'hosted-recording' };
    const localStore = new CosmosScoreStore(options);
    const onlineStore = new CosmosScoreStore(options);
    expect(await localStore.put(local, localResult)).toBe('written');
    const created = { ...localResult, id: documentId, leaderboardId: partition };
    expect(cosmos.create).toHaveBeenCalledExactlyOnceWith(created, signal);
    cosmos.read.mockResolvedValue({ resource: { ...created, _etag: 'local-version' } });
    expect(await onlineStore.put(online, onlineResult)).toBe('written');
    const replaced = { ...onlineResult, id: documentId, leaderboardId: partition };
    expect(cosmos.replace).toHaveBeenCalledExactlyOnceWith(replaced,
      { accessCondition: { type: 'IfMatch', condition: 'local-version' }, ...signal });
    cosmos.read.mockResolvedValue({ resource: { ...replaced, _etag: 'online-version' } });
    expect(await localStore.put(local, localResult)).toBe('notBetter');
    expect(cosmos.create).toHaveBeenCalledTimes(1);
    expect(cosmos.replace).toHaveBeenCalledTimes(1);
    expect(cosmos.item.mock.calls).toEqual(Array.from({ length: 3 }, () => [documentId, partition]));
    cosmos.fetchAll.mockResolvedValue({ resources: [replaced] });
    expect(await localStore.top(local)).toEqual([expect.objectContaining({ score: 200, elapsedTicks: 100, replayHash: 'hosted-run', source: 'online' })]);
    expect(cosmos.query.mock.calls.every(([query, configuration]) =>
      query.parameters.some((parameter: { name: string; value: unknown }) => parameter.name === '@board' && parameter.value === partition) &&
      configuration.partitionKey === partition)).toBe(true);
  });

  it.each(modes)('loads only the requested current $gameMode leader recording, never a top-200 payload', async ({ gameMode, order }) => {
    const board = { gameMode, scope: 'solo' as const };
    const replayId = '4d8c6510-5973-4b39-83a4-940528bc13c7';
    const record = { ...entry, replayId, replayVersion: 1, replayData: 'encoded-recording' };
    cosmos.fetchAll.mockResolvedValue({ resources: [record] });
    const store = new CosmosScoreStore(options);
    expect(await store.leader(board, replayId)).toEqual(record);
    const query = cosmos.query.mock.calls[0][0];
    expect(query.query).toContain('SELECT TOP 1 ');
    expect(query.query).toContain('IIF(c.replayId = @replayId, c.replayData, null) AS replayData');
    expect(query.query).toContain(`ORDER BY ${order}`);
    expect(query.parameters).toContainEqual({ name: '@replayId', value: replayId });
    expect(await store.leader(board, 'different')).not.toHaveProperty('replayData');
    expect((await store.top(board))[0]).not.toHaveProperty('replayData');
    expect(cosmos.query.mock.calls.at(-1)![0].query).not.toMatch(/SELECT \*|replayData/);
    cosmos.fetchAll.mockResolvedValue({ resources: [] });
    await store.put(board, record);
    expect(cosmos.create).toHaveBeenCalledWith(expect.objectContaining(record), signal);
    await expect(store.put(board, { ...record, replayData: 'x'.repeat(1_900_000) })).rejects.toThrow('too large');
  });

  it.each(['marathon', 'sprint', 'ultra', 'blitz', 'cosmic'] as const)('retains the best %s result across competing creates and replacements', async (gameMode) => {
    const board = { gameMode, scope: 'solo' as const };
    const partition = leaderboardId(gameMode, 'solo');
    const better = { ...entry, score: 300, elapsedTicks: 100, replayHash: 'better',
      replayId: '00000000-0000-4000-8000-000000000001', replayVersion: 1, replayData: 'better-recording' };
    const weaker = { ...entry, score: 200, elapsedTicks: 200, replayHash: 'weaker',
      replayId: '00000000-0000-4000-8000-000000000002', replayVersion: 1, replayData: 'weaker-recording' };
    type Document = ScoreRecord & { id: string; leaderboardId: string; _etag: string };
    let current: Document | undefined;
    let version = 0;
    cosmos.read.mockImplementation(async () => ({ resource: current ? { ...current } : undefined }));
    cosmos.create.mockImplementation(async (document: Document) => {
      if (current) throw { code: 409 };
      current = { ...document, _etag: String(++version) };
    });
    cosmos.replace.mockImplementation(async (document: Document, condition: { accessCondition: { type: string; condition: string } }) => {
      expect(condition.accessCondition.type).toBe('IfMatch');
      if (condition.accessCondition.condition !== current?._etag) throw { code: 412 };
      current = { ...document, _etag: String(++version) };
    });

    for (const existing of [false, true]) {
      for (const betterFirst of [false, true]) {
        current = existing ? {
          ...entry, replayHash: 'old', score: 100, elapsedTicks: 300,
          id: `${partition}:${scoreSlotKey(entry)}`, leaderboardId: partition, _etag: String(++version),
        } : undefined;
        const first = new CosmosScoreStore(options);
        const second = new CosmosScoreStore(options);
        const results = await Promise.all([
          first.put(board, betterFirst ? better : weaker),
          second.put(board, betterFirst ? weaker : better),
        ]);
        expect(current).toMatchObject(better);
        expect(results).toEqual(betterFirst ? ['written', 'notBetter'] : ['written', 'written']);
      }
    }
  });

  it('recognizes an already saved replay without changing its metadata', async () => {
    cosmos.read.mockResolvedValue({ resource: { ...entry, _etag: 'old',
      replayId: '00000000-0000-4000-8000-000000000001', replayVersion: 1, replayData: 'original' } });
    const store = new CosmosScoreStore(options);
    expect(await store.put({ gameMode: 'marathon', scope: 'solo' }, { ...entry, name: 'New name',
      replayId: '00000000-0000-4000-8000-000000000002', replayVersion: 1, replayData: 'replacement' })).toBe('saved');
    expect(cosmos.replace).not.toHaveBeenCalled();
    expect(cosmos.create).not.toHaveBeenCalled();
  });

  it('removes the old recording atomically when an improvement has no recording', async () => {
    const board = { gameMode: 'marathon' as const, scope: 'solo' as const };
    const replayId = '00000000-0000-4000-8000-000000000001';
    const recorded = { ...entry, replayId, replayVersion: 1, replayData: 'original' };
    const improved = { ...entry, replayHash: 'improvement', score: entry.score + 1 };
    const memory = new MemoryScoreStore();
    await memory.put(board, recorded);
    expect(await memory.leader(board, replayId)).toEqual(recorded);
    expect((await memory.top(board))[0]).not.toHaveProperty('replayData');
    expect(await memory.put(board, { ...recorded, replayData: 'retry', replayId: 'different' })).toBe('saved');
    expect(await memory.leader(board, replayId)).toEqual(recorded);
    await memory.put(board, improved);
    expect(await memory.leader(board, replayId)).toEqual(improved);
    cosmos.read.mockResolvedValue({ resource: { ...recorded, _etag: 'original-etag' } });
    await new CosmosScoreStore(options).put(board, improved);
    const replacement = cosmos.replace.mock.calls[0][0];
    expect(replacement).not.toHaveProperty('replayData');
    expect(replacement).not.toHaveProperty('replayId');
    expect(cosmos.replace.mock.calls[0][1]).toEqual({ accessCondition: { type: 'IfMatch', condition: 'original-etag' }, ...signal });
  });

  it('bounds conflict retries and does not retry operational errors', async () => {
    const store = new CosmosScoreStore(options);
    const board = { gameMode: 'marathon' as const, scope: 'solo' as const };
    cosmos.create.mockRejectedValue({ code: 409 });
    await expect(store.put(board, entry)).rejects.toThrow('conflict limit');
    expect(cosmos.create).toHaveBeenCalledTimes(4);
    cosmos.create.mockClear().mockRejectedValue({ code: 503 });
    await expect(store.put(board, entry)).rejects.toEqual({ code: 503 });
    expect(cosmos.create).toHaveBeenCalledTimes(1);
  });

  it('retries a timed-out read or query, but never blindly repeats a conditional write', async () => {
    const store = new CosmosScoreStore(options);
    const board = { gameMode: 'marathon' as const, scope: 'solo' as const };
    const timeout = { code: 'TimeoutError' };
    cosmos.fetchAll.mockRejectedValueOnce(timeout).mockResolvedValueOnce({ resources: [] });
    expect(await store.top(board)).toEqual([]);
    expect(cosmos.query).toHaveBeenCalledTimes(2);
    cosmos.read.mockRejectedValueOnce(timeout).mockResolvedValueOnce({ resource: undefined });
    cosmos.create.mockRejectedValueOnce(timeout);
    await expect(store.put(board, entry)).rejects.toEqual(timeout);
    expect(cosmos.read).toHaveBeenCalledTimes(2);
    expect(cosmos.create).toHaveBeenCalledTimes(1);
  });

  it('retries a replacement conflict against the new owner row', async () => {
    const board = { gameMode: 'marathon' as const, scope: 'solo' as const };
    cosmos.read.mockResolvedValue({ resource: { ...entry, _etag: 'old' } });
    cosmos.replace.mockRejectedValue({ code: 412 });
    await expect(new CosmosScoreStore(options).put(board, { ...entry, score: 200, replayHash: 'new' }))
      .rejects.toThrow('conflict limit');
    expect(cosmos.replace).toHaveBeenCalledTimes(4);
  });

  it('handles a missing read and recreates a row removed during replacement', async () => {
    const board = { gameMode: 'marathon' as const, scope: 'solo' as const };
    cosmos.read.mockResolvedValueOnce({ resource: { ...entry, _etag: 'old' } })
      .mockRejectedValueOnce({ code: 404 });
    cosmos.replace.mockRejectedValueOnce({ code: 404 });
    expect(await new CosmosScoreStore(options).put(board, { ...entry, score: 200, replayHash: 'new' })).toBe('written');
    expect(cosmos.create).toHaveBeenCalledTimes(1);
  });

  it('does not replace a document without its version', async () => {
    cosmos.read.mockResolvedValue({ resource: entry });
    await expect(new CosmosScoreStore(options).put({ gameMode: 'marathon', scope: 'solo' }, {
      ...entry, score: 200, replayHash: 'new',
    })).rejects.toThrow('document version');
    expect(cosmos.replace).not.toHaveBeenCalled();
  });

  it('does not delete a trim candidate improved after the query', async () => {
    let deleted = false;
    cosmos.fetchAll.mockResolvedValue({ resources: [{ id: 'improved', _etag: 'old' }] });
    cosmos.remove.mockImplementation(async (options: { accessCondition?: { condition: string } }) => {
      if (options?.accessCondition?.condition !== 'new') throw { code: 412 };
      deleted = true;
    });
    expect(await new CosmosScoreStore(options).put({ gameMode: 'marathon', scope: 'solo' }, entry)).toBe('written');
    expect(deleted).toBe(false);
    expect(cosmos.remove).toHaveBeenCalledExactlyOnceWith({ accessCondition: { type: 'IfMatch', condition: 'old' }, ...signal });
  });

  it.each([404, 412, 429, 503])('handles trim status %s without hiding operational failures', async (code) => {
    cosmos.fetchAll.mockResolvedValue({ resources: [{ id: 'overflow', _etag: 'version' }] });
    cosmos.remove.mockRejectedValue({ code });
    const result = new CosmosScoreStore(options).put({ gameMode: 'marathon', scope: 'solo' }, entry);
    if (code === 404 || code === 412) await expect(result).resolves.toBe('written');
    else await expect(result).rejects.toEqual({ code });
  });
});

describe('Cosmos owner deletion', () => {
  const options = { endpoint: 'https://example.documents.azure.com', database: 'neonfall', container: 'scores' };

  it('point-deletes each geometry/input slot on all 39 boards without querying, counting only rows that existed', async () => {
    const boards = LEADERBOARD_SCOPES.flatMap((scope) => modes.filter(({ gameMode }) => leaderboardSupportsMode(scope, gameMode))
      .map(({ gameMode }) => leaderboardId(gameMode, scope)));
    expect(boards).toHaveLength(39);
    let calls = 0;
    cosmos.remove.mockImplementation(async () => {
      if (calls++ % 50 !== 0) throw { code: 404 };
      return {};
    });
    await expect(new CosmosScoreStore(options).deleteOwner('acct:google:owner')).resolves.toBe(7);
    expect(cosmos.query).not.toHaveBeenCalled();
    const targets = cosmos.item.mock.calls.map(([id, partition]) => `${partition}|${id}`).sort();
    expect(targets).toEqual(boards.flatMap((partition) => (['keyboard', 'touch', 'gamepad', 'unknown'] as const)
      .flatMap((controlType) => BLOCK_GEOMETRIES.map((blockGeometry) =>
        `${partition}|${partition}:${scoreSlotKey({ playerId: 'acct:google:owner', controlType, blockGeometry })}`))).sort());
    expect(targets.every((target) => !target.startsWith('daily:') && !target.startsWith('handover:'))).toBe(true);
    expect(cosmos.remove).toHaveBeenCalledTimes(312);
  });

  it('surfaces operational failures instead of reporting a partial deletion', async () => {
    cosmos.remove.mockRejectedValue({ code: 429 });
    await expect(new CosmosScoreStore(options).deleteOwner('acct:google:owner')).rejects.toEqual({ code: 429 });
  });

  it('stays pending until in-flight deletes settle after one fails, and starts no new ones', async () => {
    const pending: Array<() => void> = [];
    let calls = 0;
    // A permanent failure: a transient one would be retried before the sweep gives up.
    cosmos.remove.mockImplementation(() => {
      if (calls++ === 0) return Promise.reject({ code: 403 });
      return new Promise((resolve) => pending.push(() => resolve({})));
    });
    let settled = false;
    const sweep = new CosmosScoreStore(options).deleteOwner('acct:google:owner').finally(() => { settled = true; });
    const outcome = expect(sweep).rejects.toEqual({ code: 403 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(pending).toHaveLength(7);
    expect(settled).toBe(false);
    for (const release of pending.splice(0)) release();
    await outcome;
    expect(cosmos.remove).toHaveBeenCalledTimes(8);
  });
});