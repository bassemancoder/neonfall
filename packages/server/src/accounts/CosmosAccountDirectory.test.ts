import { describe, expect, it, vi } from 'vitest';
import type { Container, OperationInput } from '@azure/cosmos';
import { ACCOUNT_PARTITION, CosmosAccountDirectory } from './CosmosAccountDirectory';

type Operation = OperationInput & { id?: string; ifMatch?: string; resourceBody?: Record<string, unknown> };

function fixture() {
  const documents = new Map<string, Record<string, unknown>>();
  let version = 0;
  const key = (id: string, partition: string) => `${partition}/${id}`;
  const put = (id: string, body: Record<string, unknown>) => documents.set(id, { ...body, _etag: `etag-${++version}` });
  // Transactional: every operation applies, or none does.
  const batch = vi.fn(async (input: OperationInput[], partition: string) => {
    const operations = input as Operation[];
    const ids = operations.map((operation) => key(String(operation.id ?? operation.resourceBody!.id), partition));
    const statuses = operations.map((operation, index) => {
      const current = documents.get(ids[index]!);
      switch (operation.operationType) {
        case 'Create': return current ? 409 : 201;
        case 'Upsert': return 200;
        case 'Replace': return !current ? 404 : operation.ifMatch && operation.ifMatch !== current._etag ? 412 : 200;
        default: return current ? 204 : 404;
      }
    });
    if (statuses.some((status) => status >= 400)) {
      return { result: statuses.map((status) => ({ statusCode: status >= 400 ? status : 424, requestCharge: 1 })) };
    }
    operations.forEach((operation, index) => {
      if (operation.operationType === 'Delete') documents.delete(ids[index]!);
      else put(ids[index]!, operation.resourceBody!);
    });
    return { result: statuses.map((statusCode) => ({ statusCode, requestCharge: 1 })) };
  });
  const query = vi.fn((spec: { parameters: Array<{ name: string; value: string }> }, options: { partitionKey: string }) => ({
    fetchAll: async () => ({
      resources: [[...documents].filter(([id, body]) => id.startsWith(`${options.partitionKey}/`) &&
        body.kind === spec.parameters.find(({ name }) => name === '@kind')!.value).length],
    }),
  }));
  const container = {
    items: { batch, query },
    item: (id: string, partition: string) => ({
      read: async () => ({ resource: documents.has(key(id, partition)) ? { ...documents.get(key(id, partition)) } : undefined }),
    }),
  };
  const directory = new CosmosAccountDirectory(container as unknown as Container);
  const accountOf = async (owner: string) => (await directory.find(owner))!.account;
  return { directory, documents, batch, query, accountOf };
}

const timeout = () => Object.assign(new Error('timed out'), { name: 'AbortError' });
const fenceKey = (owner: string) => `${ACCOUNT_PARTITION}/incarnation:${owner}`;

describe('Cosmos gamer tag directory', () => {
  it('counts owner records only, in the accounts partition', async () => {
    const { directory, query, accountOf } = fixture();
    expect(await directory.count()).toBe(0);
    await directory.claim('acct:one', 'NeoFox', 5);
    await directory.claim('acct:two', 'SkyRun', 6);
    expect(await directory.count()).toBe(2);
    await directory.delete('acct:one', await accountOf('acct:one'));
    expect(await directory.count()).toBe(1);
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({
      query: expect.stringContaining('COUNT(1)'),
      parameters: [{ name: '@partition', value: ACCOUNT_PARTITION }, { name: '@kind', value: 'accountOwner' }],
    }), expect.objectContaining({ partitionKey: ACCOUNT_PARTITION }));
  });

  it('claims a tag once, unique regardless of case, in the accounts partition', async () => {
    const { directory, documents } = fixture();
    const claimed = await directory.claim('acct:one', 'NeoFox', 5);
    expect(claimed).toEqual({ status: 'claimed', gamerTag: 'NeoFox', account: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/) });
    const { account } = claimed as { account: string };
    expect(documents.get(`${ACCOUNT_PARTITION}/tag:neofox`)).toMatchObject({ ownerId: 'acct:one', gamerTag: 'NeoFox' });
    expect(documents.get(`${ACCOUNT_PARTITION}/owner:acct:one`)).toMatchObject({ gamerTag: 'NeoFox', account, createdAt: 5 });
    expect(await directory.claim('acct:two', 'NEOFOX', 6)).toEqual({ status: 'taken' });
    expect(await directory.claim('acct:one', 'Another', 7)).toEqual({ status: 'existing', gamerTag: 'NeoFox', account });
    expect(await directory.find('acct:one')).toEqual({ gamerTag: 'NeoFox', account });
    expect(await directory.find('acct:two')).toBeNull();
  });

  it('frees the tag on deletion in one fenced batch, and a new claim is a new account', async () => {
    const { directory, documents, batch, accountOf } = fixture();
    await directory.claim('acct:one', 'NeoFox', 5);
    const first = await accountOf('acct:one');
    const etag = documents.get(fenceKey('acct:one'))!._etag;
    expect(await directory.delete('acct:one', 'x'.repeat(22))).toBe(false);
    expect(await directory.delete('acct:one', first)).toBe(true);
    expect(batch).toHaveBeenLastCalledWith([
      { operationType: 'Replace', id: 'incarnation:acct:one', ifMatch: etag,
        resourceBody: expect.objectContaining({ account: first, ttl: 3_600 }) },
      { operationType: 'Delete', id: 'owner:acct:one' }, { operationType: 'Delete', id: 'tag:neofox' },
    ], ACCOUNT_PARTITION, expect.anything());
    // Only the expiring incarnation tombstone remains.
    expect([...documents.keys()]).toEqual([fenceKey('acct:one')]);
    expect(await directory.delete('acct:one', first)).toBe(false);
    const again = await directory.claim('acct:one', 'NeoFox', 6);
    expect(again).toMatchObject({ status: 'claimed', gamerTag: 'NeoFox' });
    expect((again as { account: string }).account).not.toBe(first);
    expect(documents.get(fenceKey('acct:one'))).not.toHaveProperty('ttl');
  });

  it('settles a timed-out deletion from what actually landed', async () => {
    const { directory, documents, batch, accountOf } = fixture();
    await directory.claim('acct:one', 'NeoFox', 5);
    const landed = batch.getMockImplementation()!;
    batch.mockImplementationOnce(async (operations, partition) => {
      await landed(operations, partition);
      throw timeout();
    });
    expect(await directory.delete('acct:one', await accountOf('acct:one'))).toBe(true);
    expect(documents.has(`${ACCOUNT_PARTITION}/owner:acct:one`)).toBe(false);

    await directory.claim('acct:one', 'NeoFox', 6);
    batch.mockImplementation(async () => { throw timeout(); });
    await expect(directory.delete('acct:one', await accountOf('acct:one'))).rejects.toThrow('timed out');
    expect(documents.size).toBe(3);
  });

  it.each(['same tag', 'tag moved to another account'])(
    'a held stale deletion never removes the account made again meanwhile: %s',
    async (variant) => {
      const { directory, documents, batch, accountOf } = fixture();
      await directory.claim('acct:one', 'NeoFox', 5);
      const stale = await accountOf('acct:one');
      const landed = batch.getMockImplementation()!;
      batch.mockImplementationOnce(async (operations, partition) => {
        // Another deletion finishes and the account is made again before this batch reaches the store.
        expect(await directory.delete('acct:one', stale)).toBe(true);
        if (variant === 'same tag') {
          await directory.claim('acct:one', 'NeoFox', 6);
        } else {
          await directory.claim('acct:one', 'Pixel_Owl', 6);
          await directory.claim('acct:two', 'NeoFox', 7);
        }
        return landed(operations, partition);
      });
      expect(await directory.delete('acct:one', stale)).toBe(true);
      const owner = documents.get(`${ACCOUNT_PARTITION}/owner:acct:one`);
      expect(owner).toBeDefined();
      expect(owner!.account).not.toBe(stale);
      if (variant === 'same tag') {
        expect(documents.get(`${ACCOUNT_PARTITION}/tag:neofox`)).toMatchObject({ ownerId: 'acct:one' });
      } else {
        expect(documents.get(`${ACCOUNT_PARTITION}/tag:pixel_owl`)).toMatchObject({ ownerId: 'acct:one' });
        expect(documents.get(`${ACCOUNT_PARTITION}/tag:neofox`)).toMatchObject({ ownerId: 'acct:two' });
        expect(documents.get(`${ACCOUNT_PARTITION}/owner:acct:two`)).toMatchObject({ gamerTag: 'NeoFox' });
      }
    },
  );

  it('deletes an owner record whose tag record is missing', async () => {
    const { directory, documents, accountOf } = fixture();
    await directory.claim('acct:one', 'NeoFox', 5);
    documents.delete(`${ACCOUNT_PARTITION}/tag:neofox`);
    expect(await directory.delete('acct:one', await accountOf('acct:one'))).toBe(true);
    expect([...documents.keys()]).toEqual([fenceKey('acct:one')]);
  });

  it('settles a timed-out claim from what actually landed', async () => {
    const { directory, batch } = fixture();
    const landed = batch.getMockImplementation()!;
    batch.mockImplementationOnce(async (operations, partition) => {
      await landed(operations, partition);
      throw timeout();
    });
    expect(await directory.claim('acct:one', 'NeoFox', 5)).toMatchObject({ status: 'claimed', gamerTag: 'NeoFox' });
    batch.mockImplementationOnce(async () => { throw timeout(); });
    await expect(directory.claim('acct:two', 'Pixel_Owl', 6)).rejects.toThrow('timed out');
  });

  it('repairs an account whose own tag record survived without its owner record', async () => {
    const { directory, documents } = fixture();
    documents.set(`${ACCOUNT_PARTITION}/tag:neofox`, { id: 'tag:neofox', leaderboardId: ACCOUNT_PARTITION, ownerId: 'acct:one', gamerTag: 'NeoFox' });
    const repaired = await directory.claim('acct:one', 'NeoFox', 5);
    expect(repaired).toMatchObject({ status: 'claimed', gamerTag: 'NeoFox' });
    expect(documents.get(fenceKey('acct:one'))).toMatchObject({ account: (repaired as { account: string }).account });
    expect(await directory.find('acct:one')).toMatchObject({ gamerTag: 'NeoFox' });
  });
});
