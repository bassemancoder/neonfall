import { ACCOUNT_SESSION_HEADER } from '@neonfall/core/net/account';
import { isProfileView, type ProfileView } from '@neonfall/core/net/profile';
import type { AccountIdentity } from './account';
import { backendRequest, onlinePermission, requireOnline } from './connectivity';
import { loadShards, preferredShards, type Shard } from './shards';

export interface ProfileReadOptions {
  signal?: AbortSignal;
  shards?: readonly Shard[];
  request?: typeof fetch;
  random?: () => number;
}

export async function fetchProfile(account: AccountIdentity, options: ProfileReadOptions = {}): Promise<ProfileView | null> {
  const permission = onlinePermission();
  if (!permission || options.signal?.aborted || account.signal.aborted) return null;
  try {
    account.require();
    const shards = preferredShards(options.shards ?? await loadShards(permission), permission, options.random);
    for (const shard of shards) {
      requireOnline(permission);
      account.require();
      if (options.signal?.aborted) return null;
      try {
        const response = await backendRequest(permission, (signal) => (options.request ?? fetch)(`${shard.url}/account/profile`, {
          cache: 'no-store', credentials: 'include', headers: { [ACCOUNT_SESSION_HEADER]: account.sessionId },
          signal: AbortSignal.any([signal, account.signal, AbortSignal.timeout(8_000), ...(options.signal ? [options.signal] : [])]),
        }));
        if ([400, 401, 403, 404].includes(response.status)) return null;
        if (!response.ok) continue;
        const value: unknown = await response.json();
        requireOnline(permission);
        account.require();
        if (options.signal?.aborted) return null;
        if (isProfileView(value) && value.gamerTag === account.leaderboardName) return value;
      } catch {
        if (permission.signal.aborted || account.signal.aborted || options.signal?.aborted) return null;
      }
    }
  } catch { return null; }
  return null;
}