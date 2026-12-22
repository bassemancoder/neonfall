import type { Container, OperationInput } from '@azure/cosmos';
import { cosmosAttempt, isTransientCosmosError, retryCosmos } from '../cosmosRetry';
import { applyAchievementFact, checkAccount, factMonths, type AchievementFact, type DailyCompletionMonth, type PlayerProfile, type ProfileStore } from './ProfileStore';

type ProfileDocument = (PlayerProfile | { schemaVersion: 1; status: 'deleted' }) & {
  id: string; leaderboardId: string; kind: 'playerProfile'; ttl: number; _etag?: string;
};
type MonthDocument = DailyCompletionMonth & {
  id: string; leaderboardId: string; kind: 'dailyCompletionMonth'; schemaVersion: 1; ttl: number; _etag?: string;
};
const ATTEMPTS = 5;
const statusIs = (error: unknown, ...codes: number[]) => typeof error === 'object' && error !== null &&
  'code' in error && typeof error.code === 'number' && codes.includes(error.code);

export class CosmosProfileStore implements ProfileStore {
  private readonly container: Container;

  constructor(container: Container) { this.container = container; }

  private partition(account: string): string {
    checkAccount(account);
    return `profile:${account}`;
  }

  private async document<Document extends { id: string }>(id: string, partition: string): Promise<Document | null> {
    try {
      const { resource } = await retryCosmos((options) => this.container.item(id, partition).read<Document>(options), { label: 'profile.read' });
      return resource ?? null;
    } catch (error) {
      if (statusIs(error, 404)) return null;
      throw error;
    }
  }

  private profile(document: ProfileDocument | null): PlayerProfile | null {
    if (!document) return null;
    if (document.schemaVersion !== 1 || document.kind !== 'playerProfile' || !document._etag) throw new Error('Unsupported profile');
    if (document.status === 'deleted') return null;
    if (document.status !== 'active' || document.visibility !== 'private') throw new Error('Unsupported profile');
    return {
      schemaVersion: 1, status: 'active', visibility: 'private', createdAt: document.createdAt, updatedAt: document.updatedAt,
      progress: structuredClone(document.progress), unlocks: structuredClone(document.unlocks),
    };
  }

  async read(account: string): Promise<PlayerProfile | null> {
    return this.profile(await this.document<ProfileDocument>('profile', this.partition(account)));
  }

  private operation(document: ProfileDocument | MonthDocument, previous: { _etag?: string } | null): OperationInput {
    if (!previous) return { operationType: 'Create', resourceBody: { ...document } };
    if (!previous._etag) throw new Error('Missing profile concurrency token');
    return { operationType: 'Replace', id: document.id, ifMatch: previous._etag, resourceBody: { ...document } };
  }

  private async batch(operations: OperationInput[], partition: string): Promise<boolean> {
    try {
      const result = await cosmosAttempt((options) => this.container.items.batch(operations, partition, options));
      if (result.result?.length === operations.length && result.result.every((entry) => entry.statusCode >= 200 && entry.statusCode < 300)) return true;
      if (result.result?.some((entry) => [409, 412].includes(entry.statusCode))) return false;
      throw new Error('Profile transaction failed');
    } catch (error) {
      if (statusIs(error, 409, 412) || isTransientCosmosError(error)) return false;
      throw error;
    }
  }

  async award(account: string, fact: AchievementFact, now: number): Promise<void> {
    const partition = this.partition(account);
    const keys = factMonths(fact);
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const previous = await this.document<ProfileDocument>('profile', partition);
      const profile = this.profile(previous);
      if (previous?.status === 'deleted') return;
      const months: MonthDocument[] = [];
      const eventMonth = fact.kind === 'daily' ? fact.date.slice(0, 7) : null;
      const orderedKeys = eventMonth ? [eventMonth, ...keys.filter((key) => key !== eventMonth)] : keys;
      for (const key of orderedKeys) {
        const month = await this.document<MonthDocument>(`daily:${key}`, partition);
        if (month) {
          if (month.schemaVersion !== 1 || month.kind !== 'dailyCompletionMonth' || month.month !== key ||
            !Array.isArray(month.completedDays) || month.completedDays.length > 31 ||
            !month.completedDays.every((day) => Number.isInteger(day) && day >= 1 && day <= 31)) throw new Error('Unsupported profile calendar');
          months.push(month);
          if (fact.kind === 'daily' && key === eventMonth && month.completedDays.includes(Number(fact.date.slice(8)))) break;
        }
      }
      const next = applyAchievementFact(profile, months, fact, now);
      if (!next.changed) return;
      const document: ProfileDocument = { ...next.profile, id: 'profile', leaderboardId: partition, kind: 'playerProfile', ttl: -1 };
      const operations = [this.operation(document, previous)];
      if (next.month) operations.push(this.operation({
        ...next.month, id: `daily:${next.month.month}`, leaderboardId: partition, kind: 'dailyCompletionMonth', schemaVersion: 1, ttl: -1,
      }, months.find((month) => month.month === next.month!.month) ?? null));
      if (await this.batch(operations, partition)) return;
    }
    throw new Error('Profile write contention or unavailable');
  }

  async delete(account: string): Promise<void> {
    const partition = this.partition(account);
    let fenced = false;
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const previous = await this.document<ProfileDocument>('profile', partition);
      this.profile(previous);
      if (previous?.status === 'deleted') { fenced = true; break; }
      const tombstone: ProfileDocument = { id: 'profile', leaderboardId: partition, kind: 'playerProfile', schemaVersion: 1, status: 'deleted', ttl: -1 };
      if (await this.batch([this.operation(tombstone, previous)], partition)) { fenced = true; break; }
    }
    if (!fenced) throw new Error('Profile deletion unavailable');
    for (;;) {
      const { resources } = await retryCosmos((options) => this.container.items.query<{ id: string }>({
        query: 'SELECT TOP 50 c.id FROM c WHERE c.leaderboardId = @partition AND c.kind = @kind',
        parameters: [{ name: '@partition', value: partition }, { name: '@kind', value: 'dailyCompletionMonth' }],
      }, { partitionKey: partition, maxItemCount: 50, ...options }).fetchAll(), { label: 'profile.calendar' });
      if (resources.length === 0) return;
      for (const { id } of resources) {
        try { await retryCosmos((options) => this.container.item(id, partition).delete(options), { label: 'profile.delete' }); }
        catch (error) { if (!statusIs(error, 404)) throw error; }
      }
    }
  }
}