import { ACCOUNT_SESSION_HEADER, anonGuestTag, isRoomCode, shardOf } from '@neonfall/core/net';
import {
  isPartyJoined, isPartyView, PARTY_TOKEN_HEADER,
  type PartyCommand, type PartyJoined, type PartyView,
} from '@neonfall/core/net/party';
import { loadPlayerId } from '@/app/persistence';
import { accountStore } from './account';
import { backendRequest, onlinePermission, requireOnline } from './connectivity';
import { loadShards, preferredShards, readyShardEndpoints, resolveRoomEndpoint } from './shards';

const TIMEOUT_MS = 8_000;

export type PartyReply<T> = { ok: true; value: T } | { ok: false; status: number; message: string };

/** Who is asking: the account session when signed in, else the guest's device id and Anon tag. */
function identity(name: string): { headers: Record<string, string>; credentials: RequestCredentials; body: Record<string, unknown> } {
  const account = accountStore.getSnapshot().account;
  if (account) {
    return { headers: { [ACCOUNT_SESSION_HEADER]: account.sessionId }, credentials: 'include', body: {} };
  }
  return { headers: { 'X-Device-Id': loadPlayerId() }, credentials: 'omit', body: { name: anonGuestTag(name) } };
}

async function post<T>(base: string, path: string, body: Record<string, unknown>, validate: (value: unknown) => value is T,
  extra: { headers?: Record<string, string>; credentials?: RequestCredentials } = {}): Promise<PartyReply<T>> {
  const permission = onlinePermission();
  requireOnline(permission);
  try {
    const response = await backendRequest(permission, (signal) => fetch(`${base}${path}`, {
      method: 'POST', cache: 'no-store', credentials: extra.credentials ?? 'omit',
      headers: { 'Content-Type': 'application/json', ...extra.headers },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    }));
    const value: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const message = typeof value === 'object' && value !== null && typeof (value as { error?: unknown }).error === 'string'
        ? (value as { error: string }).error : 'The party server could not be reached.';
      return { ok: false, status: response.status, message };
    }
    if (!validate(value)) return { ok: false, status: 502, message: 'The party server sent an invalid reply.' };
    return { ok: true, value };
  } catch {
    return { ok: false, status: 0, message: 'The party server could not be reached.' };
  }
}

async function baseFor(code: string): Promise<string | null> {
  if (!isRoomCode(code) || shardOf(code) < 0) return null;
  try {
    return (await resolveRoomEndpoint(code))?.url ?? null;
  } catch {
    return null;
  }
}

/** Hosts a party on the nearest shard that accepts it. */
export async function createParty(name: string): Promise<PartyReply<PartyJoined & { base: string }>> {
  const permission = onlinePermission();
  requireOnline(permission);
  const shards = preferredShards(await loadShards(permission), permission);
  const who = identity(name);
  let last: PartyReply<PartyJoined & { base: string }> = { ok: false, status: 0, message: 'The party server could not be reached.' };
  for (const shard of shards) {
    const ready = await readyShardEndpoints(shard, { permission });
    const base = ready[0]?.url ?? shard.url;
    const reply = await post(base, '/parties', who.body, isPartyJoined, who);
    if (reply.ok) return { ok: true, value: { ...reply.value, base } };
    last = reply;
    if (reply.status !== 503 && reply.status !== 0) return reply;
  }
  return last;
}

/** Null when the code names no party, so the caller can try a room instead. */
export async function joinParty(code: string, name: string): Promise<PartyReply<PartyJoined & { base: string }> | null> {
  const base = await baseFor(code);
  if (!base) return null;
  const who = identity(name);
  const reply = await post(base, '/parties/join', { ...who.body, code }, isPartyJoined, who);
  if (!reply.ok && reply.status === 404) return null;
  return reply.ok ? { ok: true, value: { ...reply.value, base } } : reply;
}

export function pollParty(base: string, code: string, token: string): Promise<PartyReply<PartyView>> {
  return post(base, '/parties/poll', { code }, isPartyView, { headers: { [PARTY_TOKEN_HEADER]: token } });
}

export function sendPartyCommand(base: string, code: string, token: string, command: PartyCommand): Promise<PartyReply<PartyView>> {
  return post(base, '/parties/command', { code, command }, isPartyView, { headers: { [PARTY_TOKEN_HEADER]: token } });
}

export function leaveParty(base: string, code: string, token: string): Promise<PartyReply<null>> {
  return post(base, '/parties/leave', { code }, (value): value is null => value === null, { headers: { [PARTY_TOKEN_HEADER]: token } });
}
