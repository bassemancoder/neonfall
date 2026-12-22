import { describe, expect, it, vi } from 'vitest';
import {
  CosmosHandoverStore, HandoverConflict, MemoryHandoverStore,
  type HandoverCosmosContainer, type HandoverRecord,
} from './store';

describe('handover stores', () => {
  it('uses ETag compare-and-swap and absolute expiry in memory', async () => {
    let now = 100;
    const store = new MemoryHandoverStore(() => now);
    const record: HandoverRecord = { id: 'owner', leaderboardId: 'handover:0:p:owner', value: { phase: 'active' } };
    const etag = await store.create(record);
    const current = await store.read(record.leaderboardId, record.id);
    expect(current?._etag).toBe(etag);
    const next = { ...record, value: { phase: 'transferred' } };
    const nextEtag = await store.replace(next, etag);
    await expect(store.replace(record, etag)).rejects.toBeInstanceOf(HandoverConflict);
    expect((await store.read(record.leaderboardId, record.id))?._etag).toBe(nextEtag);
    await store.create({ ...record, id: 'manifest', expiresAt: 200, value: { committed: true } });
    now = 200;
    expect(await store.read(record.leaderboardId, 'manifest')).toBeNull();
    expect((await store.read(record.leaderboardId, 'owner'))?.value).toEqual({ phase: 'transferred' });
  });

  it('sets decreasing Cosmos item TTL without changing the absolute expiry and binds replaces to ETags', async () => {
    let now = 1000;
    const calls: Array<{ operation: string; record?: HandoverRecord; options?: unknown }> = [];
    const container: HandoverCosmosContainer = {
      read: async () => ({ resource: { defaultTtl: -1 } }),
      items: {
        create: async <T>(record: T) => {
          const handoverRecord = record as HandoverRecord;
          calls.push({ operation: 'create', record: structuredClone(handoverRecord) });
          return { resource: { ...handoverRecord, _etag: 'etag-create' } as unknown as T };
        },
      },
      item: (id: string, partition: string) => ({
        read: async <T>() => ({ resource: { id, leaderboardId: partition, value: {}, _etag: 'etag-read' } as unknown as T }),
        replace: async <T>(record: T, options: { accessCondition: { type: 'IfMatch'; condition: string } }) => {
          calls.push({ operation: 'replace', record: structuredClone(record as HandoverRecord), options });
          return { resource: { ...(record as HandoverRecord), _etag: 'etag-replace' } as unknown as T };
        },
      }),
    };
    const store = new CosmosHandoverStore(container, () => now);
    const record: HandoverRecord = { id: 'chunk:000', leaderboardId: 'handover:0:p:h', value: { data: 'x' }, expiresAt: 10_000 };
    await store.create(record);
    now = 4000;
    await store.replace(record, 'prior-etag');
    expect(calls[0].record).toMatchObject({ ttl: 9, expiresAt: 10_000 });
    expect(calls[1].record).toMatchObject({ ttl: 6, expiresAt: 10_000 });
    expect(calls[1].options).toEqual({ accessCondition: { type: 'IfMatch', condition: 'prior-etag' }, abortSignal: expect.any(AbortSignal) });
  });

  it('maps Cosmos duplicate and conditional-write conflicts without hiding other failures', async () => {
    const container: HandoverCosmosContainer = {
      read: async () => ({ resource: { defaultTtl: -1 } }),
      items: { create: async <T>(_record: T) => { throw { code: 409 }; } },
      item: () => ({
        read: async () => ({}),
        replace: async <T>(_record: T, _options: { accessCondition: { type: 'IfMatch'; condition: string } }) => {
          throw { code: 412 };
        },
      }),
    };
    const store = new CosmosHandoverStore(container);
    const record: HandoverRecord = { id: 'manifest', leaderboardId: 'p', value: {} };
    await expect(store.create(record)).rejects.toBeInstanceOf(HandoverConflict);
    await expect(store.replace(record, 'etag')).rejects.toBeInstanceOf(HandoverConflict);
    const unavailable = new CosmosHandoverStore({
      read: async () => ({ resource: { defaultTtl: -1 } }),
      items: { create: async <T>(_record: T) => { throw { code: 503 }; } },
      item: () => ({
        read: async () => ({}),
        replace: async <T>(_record: T, _options: { accessCondition: { type: 'IfMatch'; condition: string } }) => ({}),
      }),
    });
    await expect(unavailable.create(record)).rejects.toMatchObject({ code: 503 });
  });

  it('refuses disabled TTL, retries readiness, and caps checkpoint retention at one hour', async () => {
    let defaultTtl = 0;
    const create = vi.fn<(record: unknown) => void>();
    const read = vi.fn(async () => ({ resource: { defaultTtl } }));
    const container: HandoverCosmosContainer = {
      read, items: { create: async <T>(record: T) => {
        create(record);
        return { resource: { ...record, _etag: 'created' } };
      } },
      item: () => ({ read: async () => ({}), replace: async () => ({}) }),
    };
    const store = new CosmosHandoverStore(container, () => 1000);
    const record: HandoverRecord = { id: 'manifest', leaderboardId: 'handover:1:p:h', value: {}, expiresAt: 3_601_000 };
    await expect(store.create(record)).rejects.toThrow('item TTL');
    expect(create).not.toHaveBeenCalled();
    defaultTtl = -1;
    await expect(store.create(record)).resolves.toBe('created');
    expect(create.mock.calls[0][0]).toMatchObject({ ttl: 3600, expiresAt: record.expiresAt });
    await expect(store.create({ ...record, expiresAt: 3_601_001 })).rejects.toThrow('one hour');
    await expect(store.create({ ...record, expiresAt: 1000 })).rejects.toThrow('one hour');
    expect(create).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
  });
});