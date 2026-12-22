import { describe, expect, it, vi } from 'vitest';
import type { Container, OperationInput } from '@azure/cosmos';
import { CosmosProfileStore } from './CosmosProfileStore';
import { DAILY_SPEED_TARGETS } from '@neonfall/core/net/profile';

type Operation = OperationInput & { id?: string; ifMatch?: string; resourceBody?: Record<string, unknown> };
const account = 'a'.repeat(22);
const partition = `profile:${account}`;

function fixture() {
  const documents = new Map<string, Record<string, unknown>>();
  let version = 0;
  const key = (id: string, part: string) => `${part}/${id}`;
  const batch = vi.fn(async (input: OperationInput[], part: string) => {
    const operations = input as Operation[];
    const statuses = operations.map((operation) => {
      const current = documents.get(key(String(operation.id ?? operation.resourceBody!.id), part));
      return operation.operationType === 'Create' ? current ? 409 : 201
        : !current ? 404 : current._etag !== operation.ifMatch ? 412 : 200;
    });
    if (statuses.some((status) => status >= 400)) return { result: statuses.map((statusCode) => ({ statusCode: statusCode >= 400 ? statusCode : 424 })) };
    for (const operation of operations) documents.set(key(String(operation.resourceBody!.id), part), structuredClone({ ...operation.resourceBody, _etag: String(++version) }));
    return { result: statuses.map((statusCode) => ({ statusCode })) };
  });
  const query = vi.fn((_spec: unknown, options: { partitionKey: string }) => {
    const ids = [...documents.values()].filter((document) => document.leaderboardId === options.partitionKey && document.kind === 'dailyCompletionMonth');
    return { fetchAll: async () => ({ resources: ids.slice(0, 1).map(({ id }) => ({ id })) }) };
  });
  const read = vi.fn(async (id: string, part: string) => ({ resource: structuredClone(documents.get(key(id, part))) }));
  const container = {
    items: { batch, query },
    item: (id: string, part: string) => ({ read: () => read(id, part), delete: async () => { documents.delete(key(id, part)); } }),
  };
  return { store: new CosmosProfileStore(container as unknown as Container), batch, documents, read, query };
}

describe('Cosmos profiles', () => {
  it('atomically persists a calendar and grants, skips duplicate writes and returns no storage identity', async () => {
    const { store, batch, read } = fixture();
    expect(await store.read(account)).toBeNull();
    await store.award(account, { kind: 'daily', date: '2026-10-01', mode: 'ultra' }, 10);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0]![0]).toHaveLength(2);
    read.mockClear();
    await store.award(account, { kind: 'daily', date: '2026-10-01', mode: 'ultra' }, 20);
    expect(read.mock.calls.map(([id]) => id)).toEqual(['profile', 'daily:2026-10']);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await store.read(account)).not.toHaveProperty('leaderboardId');
    expect((await store.read(account))!.unlocks.daily_first!.unlockedAt).toBe(10);
  });

  it('merges racing shards and reconciles a transaction whose acknowledgement was lost', async () => {
    const { store, batch } = fixture();
    await Promise.all([
      store.award(account, { kind: 'daily', date: '2026-10-01', mode: 'ultra' }, 10),
      store.award(account, { kind: 'daily', date: '2026-10-02', mode: 'marathon' }, 11),
      store.award(account, { kind: 'tournamentTitle' }, 12),
    ]);
    expect((await store.read(account))!.progress.dailyStreak.length).toBe(2);
    expect(Object.keys((await store.read(account))!.unlocks).sort()).toEqual(['daily_first', 'tournament_champion']);
    const landed = batch.getMockImplementation()!;
    batch.mockImplementationOnce(async (operations, part) => { await landed(operations, part); throw Object.assign(new Error('timeout'), { name: 'AbortError' }); });
    await store.award(account, { kind: 'daily', date: '2026-10-03', mode: 'blitz' }, 13);
    expect((await store.read(account))!.progress.dailyStreak.length).toBe(3);
    expect((await store.read(account))!.unlocks.daily_both_modes).toEqual({ definitionVersion: 1, unlockedAt: 13 });
  });

  it('merges speed grants on a completed date without rewriting its calendar or losing concurrent grants', async () => {
    const { store, batch, read } = fixture();
    const fact = { kind: 'daily' as const, date: '2026-10-01', mode: 'ultra' as const };
    await store.award(account, fact, 10);
    batch.mockClear();
    read.mockClear();
    await store.award(account, { ...fact, stats: { elapsedTicks: 7_200, piecesPlaced: 120, lines: 0 } }, 20);
    expect(read.mock.calls.map(([id]) => id)).toEqual(['profile', 'daily:2026-10']);
    expect(batch.mock.calls[0][0]).toHaveLength(1);
    await Promise.all([
      store.award(account, { ...fact, stats: { elapsedTicks: 7_200, piecesPlaced: 240, lines: 0 } }, 30),
      store.award(account, { ...fact, stats: { elapsedTicks: 7_200, piecesPlaced: 0, lines: 90 } }, 30),
    ]);
    const earned = (await store.read(account))!;
    expect(earned.progress.dailyStreak.length).toBe(1);
    expect(earned.unlocks.daily_pps_1.unlockedAt).toBe(20);
    for (const { id } of DAILY_SPEED_TARGETS) expect(earned.unlocks[id]).toBeDefined();
    batch.mockClear();
    await store.award(account, { ...fact, stats: { elapsedTicks: 7_200, piecesPlaced: 240, lines: 90 } }, 40);
    expect(batch).not.toHaveBeenCalled();
    expect(await store.read(account)).toEqual(earned);
    await store.delete(account);
    await store.award(account, { ...fact, stats: { elapsedTicks: 7_200, piecesPlaced: 240, lines: 90 } }, 50);
    expect(await store.read(account)).toBeNull();
  });

  it('fences a delayed creation and deletes every calendar page without removing another account', async () => {
    const { store, batch, documents, query } = fixture();
    const landed = batch.getMockImplementation()!;
    batch.mockImplementationOnce(async (operations, part) => { await store.delete(account); return landed(operations, part); });
    await store.award(account, { kind: 'daily', date: '2026-10-01', mode: 'ultra' }, 10);
    expect(await store.read(account)).toBeNull();
    expect(documents.get(`${partition}/profile`)).toMatchObject({ status: 'deleted' });
    const other = 'b'.repeat(22);
    for (const date of ['2026-01-01', '2026-02-01', '2026-03-01']) await store.award(other, { kind: 'daily', date, mode: 'ultra' }, 10);
    await store.delete(other);
    expect([...documents.values()].every((document) => document.status === 'deleted')).toBe(true);
    expect(query).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ partitionKey: `profile:${other}`, maxItemCount: 50, abortSignal: expect.any(AbortSignal) }));
  });

  it('keeps a stored two-mode Daily All-Rounder grant unchanged', async () => {
    const { store, documents } = fixture();
    await store.award(account, { kind: 'daily', date: '2026-10-01', mode: 'ultra' }, 10);
    const saved = documents.get(`${partition}/profile`)!;
    documents.set(`${partition}/profile`, { ...saved, progress: { ...(saved.progress as object), dailyModes: ['marathon', 'ultra'] },
      unlocks: { ...(saved.unlocks as object), daily_both_modes: { definitionVersion: 1, unlockedAt: 3 } } });
    await store.award(account, { kind: 'daily', date: '2026-10-02', mode: 'blitz' }, 20);
    const profile = (await store.read(account))!;
    expect(profile.progress.dailyModes).toEqual(['blitz', 'marathon', 'ultra']);
    expect(profile.unlocks.daily_both_modes).toEqual({ definitionVersion: 1, unlockedAt: 3 });
  });

  it('bounds conflicts and refuses unsupported documents', async () => {
    const { store, batch, documents } = fixture();
    batch.mockResolvedValue({ result: [{ statusCode: 412 }] });
    await expect(store.award(account, { kind: 'tournamentTitle' }, 10)).rejects.toThrow('Profile write');
    expect(batch).toHaveBeenCalledTimes(5);
    documents.set(`${partition}/profile`, { schemaVersion: 2 });
    await expect(store.read(account)).rejects.toThrow('Unsupported profile');
  });
});