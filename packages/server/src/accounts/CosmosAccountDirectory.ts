import type { Container, OperationInput } from '@azure/cosmos';
import { gamerTagKey } from '@neonfall/core/net/account';
import { cosmosAttempt, retryCosmos } from '../cosmosRetry';
import { log } from '../log';
import type { AccountDirectory, AccountRecord, GamerTagClaim } from './AccountDirectory';
import { newAccountId } from './AccountDirectory';

export const ACCOUNT_PARTITION = 'accounts';

interface OwnerDocument {
  id: string;
  leaderboardId: typeof ACCOUNT_PARTITION;
  kind: 'accountOwner';
  ownerId: string;
  gamerTag: string;
  account: string;
  createdAt: number;
}

interface TagDocument {
  id: string;
  leaderboardId: typeof ACCOUNT_PARTITION;
  kind: 'accountTag';
  ownerId: string;
  gamerTag: string;
}

/**
 * Names the account's current incarnation. Every claim rewrites it, and every deletion replaces it on its read
 * ETag in the same batch, so a stale deletion fails as a whole instead of removing a recreated account.
 */
interface FenceDocument {
  id: string;
  leaderboardId: typeof ACCOUNT_PARTITION;
  kind: 'accountIncarnation';
  account: string;
  ttl?: number;
  _etag?: string;
}

/** A deleted account's fence outlives any request that could still carry its old ETag. */
const FENCE_TOMBSTONE_SECONDS = 3_600;
const DELETE_ATTEMPTS = 3;

const ownerId = (owner: string) => `owner:${owner}`;
const tagId = (tag: string) => `tag:${gamerTagKey(tag)}`;
const fenceId = (owner: string) => `incarnation:${owner}`;
const fence = (owner: string, account: string): FenceDocument =>
  ({ id: fenceId(owner), leaderboardId: ACCOUNT_PARTITION, kind: 'accountIncarnation', account });
const succeeded = (response: { result?: Array<{ statusCode: number }> }) =>
  response.result?.every((operation) => operation.statusCode >= 200 && operation.statusCode < 300) ?? false;

const record = (document: OwnerDocument): AccountRecord => ({ gamerTag: document.gamerTag, account: document.account });

/**
 * Owner, tag and incarnation records share one logical partition, so a claim creates them, and a deletion removes
 * them, in one transactional batch; the tag record's id enforces uniqueness.
 */
export class CosmosAccountDirectory implements AccountDirectory {
  readonly shared = true;
  private readonly container: Container;

  constructor(container: Container) {
    this.container = container;
  }

  async find(owner: string): Promise<AccountRecord | null> {
    const current = await this.readOwner(owner);
    return current ? record(current) : null;
  }

  async claim(owner: string, gamerTag: string, now: number): Promise<GamerTagClaim> {
    const ownerDocument: OwnerDocument = {
      id: ownerId(owner), leaderboardId: ACCOUNT_PARTITION, kind: 'accountOwner', ownerId: owner, gamerTag,
      account: newAccountId(), createdAt: now,
    };
    const tagDocument: TagDocument = { id: tagId(gamerTag), leaderboardId: ACCOUNT_PARTITION, kind: 'accountTag', ownerId: owner, gamerTag };
    const operations: OperationInput[] = [
      { operationType: 'Create', resourceBody: { ...ownerDocument } },
      { operationType: 'Create', resourceBody: { ...tagDocument } },
      { operationType: 'Upsert', resourceBody: { ...fence(owner, ownerDocument.account) } },
    ];
    let failure: unknown = null;
    try {
      const response = await cosmosAttempt((options) => this.container.items.batch(operations, ACCOUNT_PARTITION, options));
      if (succeeded(response)) return { status: 'claimed', ...record(ownerDocument) };
    } catch (error) {
      // A timed-out batch may still have landed; the records below decide.
      failure = error;
    }
    const current = await this.readOwner(owner);
    if (current) return { status: current.account === ownerDocument.account ? 'claimed' : 'existing', ...record(current) };
    const tag = await this.readTag(gamerTag);
    if (tag && tag.ownerId !== owner) return { status: 'taken' };
    if (!tag) throw failure ?? new Error('Gamer tag claim failed');
    // Only this account's own tag record exists; claims and deletions are atomic, so this is never expected.
    await cosmosAttempt((options) => this.container.items.batch([
      { operationType: 'Create', resourceBody: { ...ownerDocument } },
      { operationType: 'Upsert', resourceBody: { ...fence(owner, ownerDocument.account) } },
    ], ACCOUNT_PARTITION, options)).catch(() => undefined);
    const settled = await this.readOwner(owner);
    if (!settled) throw new Error('Gamer tag claim did not settle');
    log.info('gamerTagClaimRepaired', { tag: log.tag(owner) });
    return { status: settled.account === ownerDocument.account ? 'claimed' : 'existing', ...record(settled) };
  }

  async delete(owner: string, account: string): Promise<boolean> {
    let failure: unknown = null;
    for (let attempt = 0; attempt < DELETE_ATTEMPTS; attempt++) {
      const current = await this.readOwner(owner);
      // Gone, or made again since: this incarnation no longer exists.
      if (!current || current.account !== account) return attempt > 0;
      const guard = await this.readFence(owner);
      if (!guard?._etag || guard.account !== account) {
        failure = new Error('Account incarnation record is missing or changed');
        continue;
      }
      const tag = await this.readTag(current.gamerTag);
      const operations: OperationInput[] = [
        { operationType: 'Replace', id: fenceId(owner), ifMatch: guard._etag,
          resourceBody: { ...fence(owner, account), ttl: FENCE_TOMBSTONE_SECONDS } },
        { operationType: 'Delete', id: ownerId(owner) },
      ];
      if (tag?.ownerId === owner) operations.push({ operationType: 'Delete', id: tagId(current.gamerTag) });
      try {
        const response = await cosmosAttempt((options) => this.container.items.batch(operations, ACCOUNT_PARTITION, options));
        if (succeeded(response)) return true;
        failure = new Error('Account deletion conflicted');
      } catch (error) {
        // A timed-out batch may have landed; the next read decides.
        failure = error;
      }
    }
    const settled = await this.readOwner(owner);
    if (!settled || settled.account !== account) return true;
    throw failure ?? new Error('Account deletion failed');
  }

  async count(): Promise<number> {
    const { resources } = await retryCosmos((options) => this.container.items.query<number>({
      query: 'SELECT VALUE COUNT(1) FROM c WHERE c.leaderboardId = @partition AND c.kind = @kind',
      parameters: [{ name: '@partition', value: ACCOUNT_PARTITION }, { name: '@kind', value: 'accountOwner' }],
    }, { partitionKey: ACCOUNT_PARTITION, ...options }).fetchAll(), { label: 'accounts.count' });
    const count = resources[0];
    if (!Number.isSafeInteger(count) || count! < 0) throw new Error('Invalid account count');
    return count!;
  }

  private async readOwner(owner: string): Promise<OwnerDocument | undefined> {
    const { resource } = await retryCosmos((options) =>
      this.container.item(ownerId(owner), ACCOUNT_PARTITION).read<OwnerDocument>(options), { label: 'accounts.owner' });
    return resource;
  }

  private async readFence(owner: string): Promise<FenceDocument | undefined> {
    const { resource } = await retryCosmos((options) =>
      this.container.item(fenceId(owner), ACCOUNT_PARTITION).read<FenceDocument>(options), { label: 'accounts.fence' });
    return resource;
  }

  private async readTag(gamerTag: string): Promise<TagDocument | undefined> {
    const { resource } = await retryCosmos((options) =>
      this.container.item(tagId(gamerTag), ACCOUNT_PARTITION).read<TagDocument>(options), { label: 'accounts.tag' });
    return resource;
  }
}
