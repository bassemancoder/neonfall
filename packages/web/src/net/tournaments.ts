import {
  ACCOUNT_SESSION_HEADER, isTournamentCatalog, isTournamentMatchId, isTournamentMe, isTournamentRankingPage, isTournamentReplay,
  isTournamentView, parseTournamentId,
  type TournamentCatalog, type TournamentMe, type TournamentRankingPage, type TournamentReplay, type TournamentView,
} from '@neonfall/core/net';
import { loadShards, preferredShards, type Shard } from './shards';
import { backendRequest, onlinePermission, requireOnline, type NetworkPermission } from './connectivity';
import { readReplay, type ReplayResult } from './replay';
import type { AccountIdentity } from './account';

const TIMEOUT_MS = 8000;
const REPLAY_TIMEOUT_MS = 30_000;

let serverOffsetMs = 0;

/** The tournament servers' clock, as measured by the latest read that carried `serverNow`. */
export function tournamentNow(): number {
  return Date.now() + serverOffsetMs;
}

interface TournamentResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

export type TournamentRequest = (url: string, init?: RequestInit) => Promise<TournamentResponse>;

export interface TournamentOptions {
  shards?: readonly Shard[];
  request?: TournamentRequest;
  random?: () => number;
  signal?: AbortSignal;
}

export type TournamentWrite =
  | { state: 'ok'; me: TournamentMe }
  | { state: 'closed' | 'signedOut' | 'unavailable' | 'cancelled' };

function defaultRequest(url: string, init?: RequestInit): Promise<TournamentResponse> {
  return fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS) }) as Promise<TournamentResponse>;
}

async function shardList(options: TournamentOptions, permission: NetworkPermission): Promise<Shard[]> {
  const shards = options.shards ?? await loadShards(permission);
  requireOnline(permission);
  return [...shards];
}

/** Public reads: any shard answers, nearest first. */
async function readAny<Value>(
  path: string, validate: (value: unknown) => value is Value, options: TournamentOptions, account?: AccountIdentity,
): Promise<Value | null> {
  const permission = onlinePermission();
  if (!permission || options.signal?.aborted) return null;
  const request = options.request ?? defaultRequest;
  let shards: Shard[];
  try { shards = preferredShards(await shardList(options, permission), permission, options.random); } catch { return null; }
  for (const shard of shards) {
    const value = await readFrom(shard, path, validate, request, permission, options.signal, account);
    if (value !== undefined) return value;
    if (permission.signal.aborted || options.signal?.aborted) return null;
  }
  return null;
}

/** undefined means "try another shard"; null means stop. */
async function readFrom<Value>(
  shard: Shard, path: string, validate: (value: unknown) => value is Value, request: TournamentRequest,
  permission: NetworkPermission, signal?: AbortSignal, account?: AccountIdentity,
): Promise<Value | null | undefined> {
  try {
    account?.require();
    const response = await backendRequest(permission, (requestSignal) => request(`${shard.url}${path}`, {
      cache: 'no-store',
      signal: AbortSignal.any([requestSignal, ...(account ? [account.signal] : []), ...(signal ? [signal] : [])]),
      ...(account ? { credentials: 'include', headers: { [ACCOUNT_SESSION_HEADER]: account.sessionId } } : { credentials: 'omit' }),
    }));
    if ([400, 401, 403, 404].includes(response.status)) return null;
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    requireOnline(permission);
    account?.require();
    if (signal?.aborted) return null;
    if (!validate(body)) return undefined;
    const serverNow = (body as { serverNow?: unknown }).serverNow;
    if (typeof serverNow === 'number') serverOffsetMs = serverNow - Date.now();
    return body;
  } catch {
    return account?.signal.aborted || signal?.aborted ? null : undefined;
  }
}

async function hostShard(hostShardId: number, options: TournamentOptions, permission: NetworkPermission): Promise<Shard | null> {
  return (await shardList(options, permission)).find((shard) => shard.id === hostShardId) ?? null;
}

export function fetchTournamentCatalog(options: TournamentOptions = {}): Promise<TournamentCatalog | null> {
  return readAny('/tournaments', isTournamentCatalog, options);
}

export function fetchTournamentRanking(options: TournamentOptions & { account?: AccountIdentity } = {}): Promise<TournamentRankingPage | null> {
  return readAny(options.account ? '/account/tournaments/ranking' : '/tournaments/ranking', isTournamentRankingPage, options, options.account);
}

/** Bracket reads go to the host shard, which has the freshest state. */
export async function fetchTournamentView(id: string, hostShardId: number, options: TournamentOptions = {}): Promise<TournamentView | null> {
  const permission = onlinePermission();
  if (!permission || options.signal?.aborted) return null;
  try {
    const shard = await hostShard(hostShardId, options, permission);
    if (!shard) return readAny(`/tournaments/view?id=${encodeURIComponent(id)}`, isTournamentView, options);
    const value = await readFrom(shard, `/tournaments/view?id=${encodeURIComponent(id)}`, isTournamentView,
      options.request ?? defaultRequest, permission, options.signal);
    return value ?? null;
  } catch {
    return null;
  }
}

/** Polling this while registered is also the check-in the host shard uses at the start. */
export async function fetchTournamentMe(
  id: string, hostShardId: number, account: AccountIdentity, options: TournamentOptions = {},
): Promise<TournamentMe | null> {
  const permission = onlinePermission();
  if (!permission || options.signal?.aborted) return null;
  try {
    const shard = await hostShard(hostShardId, options, permission);
    if (!shard) return null;
    const value = await readFrom(shard, `/account/tournaments/me?id=${encodeURIComponent(id)}`, isTournamentMe,
      options.request ?? defaultRequest, permission, options.signal, account);
    return value ?? null;
  } catch {
    return null;
  }
}

export async function writeTournamentRegistration(
  action: 'register' | 'unregister', id: string, hostShardId: number, account: AccountIdentity, options: TournamentOptions = {},
): Promise<TournamentWrite> {
  const permission = onlinePermission();
  if (!permission || options.signal?.aborted) return { state: 'cancelled' };
  const request = options.request ?? defaultRequest;
  try {
    account.require();
    const shard = await hostShard(hostShardId, options, permission);
    if (!shard) return { state: 'unavailable' };
    const response = await backendRequest(permission, (requestSignal) => request(`${shard.url}/account/tournaments/${action}`, {
      method: 'POST', cache: 'no-store', credentials: 'include',
      signal: AbortSignal.any([requestSignal, account.signal, ...(options.signal ? [options.signal] : [])]),
      headers: { 'content-type': 'application/json', [ACCOUNT_SESSION_HEADER]: account.sessionId },
      body: JSON.stringify({ tournamentId: id }),
    }));
    if (response.status === 401) return { state: 'signedOut' };
    if (response.status === 409) return { state: 'closed' };
    if (!response.ok) return { state: 'unavailable' };
    const body: unknown = await response.json();
    requireOnline(permission);
    return isTournamentMe(body) ? { state: 'ok', me: body } : { state: 'unavailable' };
  } catch {
    return options.signal?.aborted || account.signal.aborted ? { state: 'cancelled' } : { state: 'unavailable' };
  }
}

function replayRequest(url: string, init?: RequestInit): Promise<TournamentResponse> {
  return fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(REPLAY_TIMEOUT_MS) }).then((response) => ({
    ok: response.ok, status: response.status,
    json: () => readReplay(response, init?.signal),
  }));
}

/** One recorded game of a finished final; the host shard first, then any shard sharing its store. */
export async function fetchTournamentReplay(
  id: string, matchId: string, game: number, hostShardId: number, options: TournamentOptions = {},
): Promise<ReplayResult<TournamentReplay>> {
  if (!parseTournamentId(id) || !isTournamentMatchId(matchId) || !Number.isInteger(game) || game < 0 || game > 5) {
    return { state: 'unavailable' };
  }
  const permission = onlinePermission();
  if (!permission || options.signal?.aborted) return { state: 'cancelled' };
  const path = `/tournaments/replay?id=${encodeURIComponent(id)}&match=${matchId}&game=${game}`;
  const validate = (value: unknown): value is TournamentReplay =>
    isTournamentReplay(value) && value.tournamentId === id && value.matchId === matchId && value.game === game;
  try {
    const shards = await shardList(options, permission);
    const host = shards.find((shard) => shard.id === hostShardId);
    for (const shard of host ? [host] : preferredShards(shards, permission, options.random)) {
      const value = await readFrom(shard, path, validate, options.request ?? replayRequest, permission, options.signal);
      if (value === null) return options.signal?.aborted ? { state: 'cancelled' } : { state: 'unavailable' };
      if (value !== undefined) return { state: 'ready', replay: value };
      if (permission.signal.aborted || options.signal?.aborted) return { state: 'cancelled' };
    }
    return { state: 'error' };
  } catch {
    return options.signal?.aborted || permission.signal.aborted ? { state: 'cancelled' } : { state: 'error' };
  }
}
