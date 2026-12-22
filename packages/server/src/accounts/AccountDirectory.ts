import { randomBytes } from 'node:crypto';
import { gamerTagKey } from '@neonfall/core/net/account';

export interface AccountRecord {
  gamerTag: string;
  /** Drawn afresh each time the account is created, so sessions from before a deletion never match again. */
  account: string;
}

export type GamerTagClaim =
  | ({ status: 'claimed' | 'existing' } & AccountRecord)
  | { status: 'taken' };

export function newAccountId(): string {
  return randomBytes(16).toString('base64url');
}

/** Every account's one gamer tag, unique regardless of case. */
export interface AccountDirectory {
  /** Whether other processes see the same accounts, so a signed session can be checked against it. */
  readonly shared: boolean;
  find(ownerId: string): Promise<AccountRecord | null>;
  /** Claims a tag for an account that has none; an account that already has one keeps it. */
  claim(ownerId: string, gamerTag: string, now: number): Promise<GamerTagClaim>;
  /** Removes that incarnation of the account and its tag, which anyone can then claim; a newer one is left alone. */
  delete(ownerId: string, account: string): Promise<boolean>;
  /** Accounts that currently hold a gamer tag. */
  count(): Promise<number>;
}

export class MemoryAccountDirectory implements AccountDirectory {
  readonly shared: boolean = false;
  private readonly accounts = new Map<string, AccountRecord>();
  private readonly owners = new Map<string, string>();

  find(ownerId: string): Promise<AccountRecord | null> {
    const record = this.accounts.get(ownerId);
    return Promise.resolve(record ? { ...record } : null);
  }

  claim(ownerId: string, gamerTag: string): Promise<GamerTagClaim> {
    const existing = this.accounts.get(ownerId);
    if (existing !== undefined) return Promise.resolve({ status: 'existing', ...existing });
    const key = gamerTagKey(gamerTag);
    if (this.owners.has(key)) return Promise.resolve({ status: 'taken' });
    const record = { gamerTag, account: newAccountId() };
    this.accounts.set(ownerId, record);
    this.owners.set(key, ownerId);
    return Promise.resolve({ status: 'claimed', ...record });
  }

  delete(ownerId: string, account: string): Promise<boolean> {
    const record = this.accounts.get(ownerId);
    if (record === undefined || record.account !== account) return Promise.resolve(false);
    this.accounts.delete(ownerId);
    this.owners.delete(gamerTagKey(record.gamerTag));
    return Promise.resolve(true);
  }

  count(): Promise<number> {
    return Promise.resolve(this.accounts.size);
  }
}
