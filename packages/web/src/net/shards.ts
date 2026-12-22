import { isRoomCode, MAX_SHARDS, NETWORK_PROTOCOL_VERSION, ROOM_CODE_ALPHABET, shardOf, type RoomVisibility } from '@neonfall/core/net';
import { isRoomPlayerLimit, isSupportedProtocolVersion } from '@neonfall/core/net/protocol';
import { backendRequest, onlinePermission, requireOnline, type NetworkPermission } from './connectivity';
import { wakeShard } from './shardWake';
import { validateCreatedRoom, validateHealthStatus } from '@neonfall/contract/validators';
import { ACCOUNT_SESSION_HEADER } from '@neonfall/core/net/account';

export interface Shard {
  id: number;
  url: string;
  /** Azure deployment region from the trusted static shard map. */
  region?: string;
  /** False while draining: still serves its rooms, but hosts no new ones. */
  accepting: boolean;
  /** Optional physical members of this logical shard. `url` remains its legacy primary. */
  instances?: ShardInstance[];
  /** Runs no replica while idle: the first request starts one, so callers wake it before short-deadline calls. */
  sleeps?: boolean;
}

export interface ShardInstance {
  instance: string;
  url: string;
  partition: string;
  namespace: string;
}

export interface ShardInstanceGroup {
  shard: Shard;
  instances: ShardInstance[];
}

/** Physical instances stay grouped by logical shard so they never multiply shard weight. */
export function groupShardInstances(shards: readonly Shard[]): ShardInstanceGroup[] {
  return shards.map((shard) => ({ shard, instances: shard.instances ?? [] }));
}

/** Flatten only configured physical members; legacy callers continue using `Shard.url`. */
export function flattenShardInstances(shards: readonly Shard[]): Array<{ shard: Shard; instance: ShardInstance }> {
  return shards.flatMap((shard) => (shard.instances ?? []).map((instance) => ({ shard, instance })));
}

/** Just enough of a fetch response to be faked in tests. */
interface RoomResponse {
  ok: boolean;
  status: number;
  headers?: Pick<Headers, 'get'>;
  json: () => Promise<unknown>;
}

export type RoomRequest = (url: string, init?: RequestInit) => Promise<RoomResponse>;

function resolveShardUrl(url: string): string {
  if (typeof window === 'undefined') return url;

  const parsed = new URL(url, window.location.origin);
  if (
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1'
  ) {
    parsed.hostname = window.location.hostname;
  }
  return parsed.toString().replace(/\/$/, '');
}

function fallbackShard(): Shard {
  const url = (import.meta.env.VITE_SERVER_URL as string | undefined) ?? 'http://localhost:8787';
  const hostname = new URL(url, 'http://localhost').hostname;
  const local = hostname === 'localhost' || hostname === '127.0.0.1';
  return { id: 0, url: resolveShardUrl(url), ...(local ? { region: 'local' } : {}), accepting: true };
}

const SHARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHARD_REGION_PATTERN = /^[a-z0-9]{2,32}$/;

function parseInstance(value: unknown): ShardInstance | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.instance !== 'string' || !SHARD_ID_PATTERN.test(candidate.instance) ||
    typeof candidate.partition !== 'string' || !SHARD_ID_PATTERN.test(candidate.partition) ||
    !isValidRoomNamespace(candidate.namespace) || typeof candidate.url !== 'string' || candidate.url.length > 2048) return null;
  try {
    const parsed = new URL(candidate.url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash ||
      parsed.origin === 'null') return null;
    const url = resolveShardUrl(parsed.toString()).replace(/\/$/, '');
    return { instance: candidate.instance, partition: candidate.partition, namespace: candidate.namespace, url };
  } catch {
    return null;
  }
}

function isValidRoomNamespace(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= ROOM_CODE_ALPHABET.length &&
    new Set(value).size === value.length && [...value].every((character) => ROOM_CODE_ALPHABET.includes(character));
}

function hasValidPartitionNamespaces(instances: readonly ShardInstance[]): boolean {
  const partitionNamespaces = new Map<string, string>();
  for (const instance of instances) {
    const namespace = [...ROOM_CODE_ALPHABET]
      .filter((character) => instance.namespace.includes(character))
      .join('');
    const inherited = partitionNamespaces.get(instance.partition);
    if (inherited !== undefined) {
      if (inherited !== namespace) return false;
      continue;
    }
    for (const [partition, existing] of partitionNamespaces) {
      if (partition !== instance.partition && [...namespace].some((character) => existing.includes(character))) return false;
    }
    partitionNamespaces.set(instance.partition, namespace);
  }
  return true;
}

interface HealthBody {
  shard: number;
  accepting: boolean;
  version: string;
  rooms: number;
  minProtocolVersion: number;
  protocolVersion: number;
  uptimeSeconds?: number;
}

interface HealthStatus {
  body: HealthBody;
  ready?: boolean;
  state?: 'warming' | 'standby' | 'restoring' | 'ready' | 'handoff' | 'drained';
  instance?: string;
  partition?: string;
  generation?: string;
  handoffId?: string;
  successor?: { instance: string; generation: string };
}

function parseHealthStatus(value: unknown): HealthStatus | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const validated: unknown = { ...source };
  if (!validateHealthStatus(validated)) return null;
  const body = validated as HealthBody;
  const state = source.state;
  if (source.ready !== undefined && typeof source.ready !== 'boolean') return null;
  if (state !== undefined && !['warming', 'standby', 'restoring', 'ready', 'handoff', 'drained'].includes(String(state))) return null;
  for (const key of ['instance', 'partition', 'generation', 'handoffId'] as const) {
    if (source[key] !== undefined && (typeof source[key] !== 'string' || !SHARD_ID_PATTERN.test(source[key] as string))) return null;
  }
  let successor: HealthStatus['successor'];
  if (source.successor !== undefined) {
    if (typeof source.successor !== 'object' || source.successor === null || Array.isArray(source.successor)) return null;
    const candidate = source.successor as Record<string, unknown>;
    if (typeof candidate.instance !== 'string' || !SHARD_ID_PATTERN.test(candidate.instance) ||
      typeof candidate.generation !== 'string' || !SHARD_ID_PATTERN.test(candidate.generation)) return null;
    successor = { instance: candidate.instance, generation: candidate.generation };
  }
  return {
    body,
    ...(source.ready === undefined ? {} : { ready: source.ready as boolean }),
    ...(state === undefined ? {} : { state: state as NonNullable<HealthStatus['state']> }),
    ...(typeof source.instance === 'string' ? { instance: source.instance } : {}),
    ...(typeof source.partition === 'string' ? { partition: source.partition } : {}),
    ...(typeof source.generation === 'string' ? { generation: source.generation } : {}),
    ...(typeof source.handoffId === 'string' ? { handoffId: source.handoffId } : {}),
    ...(successor ? { successor } : {}),
  };
}

const SHARD_MAP_CACHE_MS = 60_000;
/** A failed refresh keeps serving the last good map, but tries again sooner. */
const SHARD_MAP_RETRY_MS = 5_000;
/** How soon a room code naming an unknown shard may force another read of the map. */
const SHARD_MAP_FORCE_MS = 5_000;

interface CachedMap { permission: NetworkPermission; startedAt: number; expiresAt: number; forced: boolean; promise: Promise<Shard[]> }
let cached: CachedMap | null = null;
let known: { permission: NetworkPermission; shards: Shard[] } | null = null;

function parseShards(body: unknown): Shard[] {
  if (!body || typeof body !== 'object' || !('shards' in body) || !Array.isArray(body.shards)) return [];
  const shards: Shard[] = [];
  for (const candidate of body.shards.slice(0, MAX_SHARDS)) {
    if (!candidate || typeof candidate !== 'object' || typeof candidate.url !== 'string' ||
      !Number.isInteger(candidate.id) || candidate.id < 0 || candidate.id >= MAX_SHARDS ||
      (candidate.region !== undefined && (typeof candidate.region !== 'string' || !SHARD_REGION_PATTERN.test(candidate.region))) ||
      (candidate.accepting !== undefined && typeof candidate.accepting !== 'boolean') ||
      (candidate.sleeps !== undefined && typeof candidate.sleeps !== 'boolean') ||
      shards.some((shard) => shard.id === candidate.id)) continue;
    try {
      const url = new URL(resolveShardUrl(candidate.url));
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) continue;
      const shard: Shard = {
        id: candidate.id,
        url: url.toString().replace(/\/$/, ''),
        ...(candidate.region === undefined ? {} : { region: candidate.region }),
        accepting: candidate.accepting !== false,
        ...(candidate.sleeps === true ? { sleeps: true } : {}),
      };
      if (candidate.instances !== undefined) {
        if (!Array.isArray(candidate.instances) || candidate.instances.length === 0 || candidate.instances.length > 8) continue;
        const instances: Array<ShardInstance | null> = candidate.instances.map((instance: unknown) => parseInstance(instance));
        if (instances.some((instance) => instance === null)) continue;
        const configured = instances as ShardInstance[];
        if (new Set(configured.map((instance) => instance.instance)).size !== configured.length ||
          new Set(configured.map((instance) => instance.url)).size !== configured.length ||
          !hasValidPartitionNamespaces(configured)) continue;
        shard.instances = configured;
      }
      shards.push(shard);
    } catch { continue; }
  }
  return shards;
}

/**
 * The shard map is a static file served beside the app, so discovery shares fate with
 * the page itself rather than depending on any one server being up. A failed or empty
 * refresh keeps the last map this Online session validated, so rooms on other shards
 * stay reachable; only a session that never read a map falls back to the default server.
 * Shards that sleep while idle are woken before the map is handed out (see shardWake.ts),
 * so callers' short request deadlines never meet a cold start.
 */
export async function loadShards(permission = onlinePermission(), force = false): Promise<Shard[]> {
  requireOnline(permission);
  const now = Date.now();
  if (cached?.permission.signal === permission.signal && (force
    ? cached.forced && now - cached.startedAt < SHARD_MAP_FORCE_MS : now < cached.expiresAt)) return cached.promise;
  const entry: CachedMap = {
    permission, startedAt: now, expiresAt: now + SHARD_MAP_CACHE_MS, forced: force, promise: Promise.resolve([]),
  };
  entry.promise = backendRequest(permission, (signal) => fetch('/shards.json', { cache: 'no-cache', signal }))
    .then((response) => (response.ok ? response.json() : Promise.reject(new Error('no map'))))
    .then((body: unknown) => {
      requireOnline(permission);
      const shards = parseShards(body);
      if (shards.length === 0) throw new Error('empty map');
      known = { permission, shards };
      return shards;
    })
    .catch(() => {
      requireOnline(permission);
      entry.expiresAt = Date.now() + SHARD_MAP_RETRY_MS;
      return known?.permission.signal === permission.signal ? known.shards : [fallbackShard()];
    })
    .then(async (shards) => {
      await Promise.all(shards.filter((shard) => shard.sleeps).map((shard) => wakeShard(shard.url, permission)));
      requireOnline(permission);
      return shards;
    });

  cached = entry;
  return entry.promise;
}

/**
 * The sign-in shard's currently mapped app. The build names any app of that shard; the map
 * says which of its slots is active now, so a tab keeps signing in across deployments.
 */
export async function authServerUrl(configured: string, permission = onlinePermission(), force = false): Promise<string> {
  const origin = new URL(configured).origin;
  const shards = await loadShards(permission, force);
  const shard = shards.find((entry) => new URL(entry.url).origin === origin ||
    entry.instances?.some((instance) => new URL(instance.url).origin === origin));
  return shard ? shard.url : configured;
}

/** Where a room lives, derived from its code alone. No directory lookup involved. */
export async function shardUrlFor(code: string): Promise<string | null> {
  const endpoint = await resolveRoomEndpoint(code);
  return endpoint?.url ?? null;
}

export interface RoomRecoveryProof {
  resumeToken: string;
  resumeMatchId?: string;
  resumeGeneration?: number;
  rejoin?: boolean;
  accountSessionId?: string;
}

export interface ResolvedRoomEndpoint {
  shard: number;
  url: string;
  instance?: string;
  generation?: string;
}

export interface ResolveRoomEndpointOptions {
  permission?: NetworkPermission;
  signal?: AbortSignal;
  request?: RoomRequest;
  recovery?: RoomRecoveryProof;
}

export class RoomResolutionConflictError extends Error {
  constructor() {
    super('Conflicting room membership owners.');
    this.name = 'RoomResolutionConflictError';
  }
}

interface ActiveInstance {
  instance: ShardInstance;
  rtt: number;
  health: HealthStatus;
}

const INSTANCE_RESOLVE_MS = 3_000;
const INSTANCE_REQUEST_MS = 600;
const INSTANCE_PROBE_CONCURRENCY = 4;
const INSTANCE_POLL_MS = 200;

function healthIsActive(shard: Shard, instance: ShardInstance, health: HealthStatus): boolean {
  return health.body.shard === shard.id && health.body.accepting && health.ready !== false &&
    (health.state === undefined || health.state === 'ready') &&
    (health.instance === undefined || health.instance === instance.instance) &&
    (health.partition === undefined || health.partition === instance.partition) &&
    isSupportedProtocolVersion(NETWORK_PROTOCOL_VERSION,
      health.body.minProtocolVersion, health.body.protocolVersion);
}

function boundedBySignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) {
      abort();
      return;
    }
    const done = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    operation.then(
      (value) => { done(); resolve(value); },
      (error: unknown) => { done(); reject(error); },
    );
  });
}

async function activeInstances(
  shard: Shard,
  permission: NetworkPermission,
  signal: AbortSignal,
  request: RoomRequest,
  options: { requestMs?: number; mappedFirst?: boolean } = {},
): Promise<ActiveInstance[]> {
  const configured = shard.instances ?? [];
  const mapped = options.mappedFirst ? configured.find((instance) => instance.url === shard.url) : undefined;
  // Stopped standby apps answer without CORS headers, so skip them while the mapped app is active.
  const results = mapped ? await probeInstances(shard, [mapped], permission, signal, request, options.requestMs) : [];
  if (results.length === 0) {
    results.push(...await probeInstances(shard, configured.filter((instance) => instance !== mapped),
      permission, signal, request, options.requestMs));
  }
  requireOnline(permission);
  signal.throwIfAborted();
  return results;
}

async function probeInstances(
  shard: Shard,
  configured: readonly ShardInstance[],
  permission: NetworkPermission,
  signal: AbortSignal,
  request: RoomRequest,
  requestMs = INSTANCE_REQUEST_MS,
): Promise<ActiveInstance[]> {
  const results: ActiveInstance[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < configured.length && !signal.aborted) {
      const instance = configured[next++];
      if (!instance) continue;
      const cap = deadline(requestMs);
      try {
        const started = performance.now();
        const probeSignal = AbortSignal.any([signal, cap.signal]);
        const health = await boundedBySignal((async () => {
          const response = await backendRequest(permission, (permissionSignal) => request(`${instance.url}/health`, {
            cache: 'no-store', credentials: 'omit', signal: AbortSignal.any([permissionSignal, probeSignal]),
          }));
          return response.ok ? parseHealthStatus(await response.json()) : null;
        })(), probeSignal);
        if (health && healthIsActive(shard, instance, health)) {
          results.push({ instance, health, rtt: Math.max(0, performance.now() - started) });
        }
      } catch {
        requireOnline(permission);
        signal.throwIfAborted();
      } finally {
        cap.clear();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(INSTANCE_PROBE_CONCURRENCY, configured.length) }, worker));
  requireOnline(permission);
  signal.throwIfAborted();
  return results;
}

export interface ReadyShardEndpoint {
  url: string;
  rtt: number;
  instance?: string;
  version?: string;
  minProtocolVersion?: number;
  protocolVersion?: number;
}

export async function readyShardEndpoints(
  shard: Shard,
  options: { permission?: NetworkPermission; signal?: AbortSignal; request?: RoomRequest; timeoutMs?: number } = {},
): Promise<ReadyShardEndpoint[]> {
  if (!shard.instances) return [{ url: shard.url, rtt: 0 }];
  const permission = options.permission ?? onlinePermission();
  requireOnline(permission);
  const request = options.request ?? ((url, init) => fetch(url, init) as Promise<RoomResponse>);
  const timeoutMs = options.timeoutMs ?? INSTANCE_RESOLVE_MS;
  const cap = deadline(timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([permission.signal, options.signal, cap.signal])
    : AbortSignal.any([permission.signal, cap.signal]);
  try {
    // One attempt per listing, so a far shard's first connection needs the whole window.
    return (await activeInstances(shard, permission, signal, request, { requestMs: timeoutMs, mappedFirst: true }))
      .map(({ instance, rtt, health }) => ({ url: instance.url, rtt, instance: instance.instance,
        version: health.body.version, minProtocolVersion: health.body.minProtocolVersion,
        protocolVersion: health.body.protocolVersion }));
  } catch {
    requireOnline(permission);
    options.signal?.throwIfAborted();
    return [];
  } finally {
    cap.clear();
  }
}

interface ResumeStatus {
  status: 'ready' | 'restoring' | 'unavailable';
  instance?: string;
  generation?: string;
}

function parseResumeStatus(value: unknown): ResumeStatus | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (body.status !== 'ready' && body.status !== 'restoring' && body.status !== 'unavailable') return null;
  if (body.instance !== undefined && (typeof body.instance !== 'string' || !SHARD_ID_PATTERN.test(body.instance))) return null;
  if (body.generation !== undefined && (typeof body.generation !== 'string' || !SHARD_ID_PATTERN.test(body.generation))) return null;
  return {
    status: body.status,
    ...(typeof body.instance === 'string' ? { instance: body.instance } : {}),
    ...(typeof body.generation === 'string' ? { generation: body.generation } : {}),
  };
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
    const stop = (): void => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', stop, { once: true });
  });
}

/**
 * Resolves only configured members of one logical shard. Legacy maps still route directly
 * to their single primary URL; grouped maps require ready health and, for recovery, explicit
 * server confirmation of the protected membership owner.
 */
export async function resolveRoomEndpoint(
  code: string,
  options: ResolveRoomEndpointOptions = {},
): Promise<ResolvedRoomEndpoint | null> {
  const permission = onlinePermission();
  const effectivePermission = options.permission ?? permission;
  if (!effectivePermission) return null;
  requireOnline(effectivePermission);
  const id = shardOf(code);
  if (id < 0) return null;

  let shards = await loadShards(effectivePermission);
  requireOnline(effectivePermission);
  if (!shards.some((shard) => shard.id === id)) {
    // A shard added since this map was read; one bounded re-read, never a loop.
    shards = await loadShards(effectivePermission, true);
    requireOnline(effectivePermission);
  }
  const shard = shards.find((candidate) => candidate.id === id);
  if (!shard) return null;
  if (!shard.instances) return { shard: shard.id, url: shard.url };

  const request: RoomRequest = options.request ?? ((url, init) => fetch(url, init) as Promise<RoomResponse>);
  const total = deadline(INSTANCE_RESOLVE_MS);
  const signal = options.signal
    ? AbortSignal.any([effectivePermission.signal, options.signal, total.signal])
    : AbortSignal.any([effectivePermission.signal, total.signal]);
  const recovery = options.recovery;
  const owners = new Map<string, ResolvedRoomEndpoint>();
  try {
    while (!signal.aborted) {
      const active = await activeInstances(shard, effectivePermission, signal, request);
      if (!recovery) {
        const namespace = code[1];
        const candidates = active.filter((entry) => entry.instance.namespace.includes(namespace));
        if (candidates.length > 1) throw new RoomResolutionConflictError();
        const selected = candidates[0];
        if (selected) return {
          shard: shard.id, url: selected.instance.url, instance: selected.instance.instance,
          ...(selected.health.generation ? { generation: selected.health.generation } : {}),
        };
      } else {
        for (const candidate of active.filter((entry) => entry.instance.namespace.includes(code[1]))) {
          const body = {
            code,
            resumeToken: recovery.resumeToken,
            ...(recovery.resumeMatchId ? { resumeMatchId: recovery.resumeMatchId } : {}),
            ...(recovery.resumeGeneration === undefined ? {} : { resumeGeneration: recovery.resumeGeneration }),
            ...(recovery.rejoin ? { rejoin: true } : {}),
            ...(recovery.accountSessionId ? { accountSessionId: recovery.accountSessionId } : {}),
          };
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          if (recovery.accountSessionId) headers[ACCOUNT_SESSION_HEADER] = recovery.accountSessionId;
          const cap = deadline(INSTANCE_REQUEST_MS);
          try {
            const probeSignal = AbortSignal.any([signal, cap.signal]);
            const status = await boundedBySignal((async () => {
              const response = await backendRequest(effectivePermission, (permissionSignal) => request(
                `${candidate.instance.url}/rooms/resume-status`, {
                  method: 'POST', body: JSON.stringify(body), headers,
                  credentials: recovery.accountSessionId ? 'include' : 'omit',
                  signal: AbortSignal.any([permissionSignal, probeSignal]),
                },
              ));
              return response.ok ? parseResumeStatus(await response.json()) : null;
            })(), probeSignal);
            if (!status || status.status !== 'ready') continue;
            const owner = shard.instances.find((instance) => instance.instance === (status.instance ?? candidate.instance.instance));
            if (!owner || !owner.namespace.includes(code[1]) || owner.partition !== candidate.instance.partition) continue;
            const health = active.find((entry) => entry.instance.instance === owner.instance)?.health;
            if (!health || (status.generation !== undefined && health.generation !== undefined && status.generation !== health.generation)) continue;
            const resolved: ResolvedRoomEndpoint = {
              shard: shard.id, url: owner.url, instance: owner.instance,
              ...(status.generation ?? health.generation ? { generation: status.generation ?? health.generation } : {}),
            };
            owners.set(`${resolved.instance}|${resolved.generation ?? ''}`, resolved);
          } catch {
            requireOnline(effectivePermission);
            signal.throwIfAborted();
          } finally {
            cap.clear();
          }
        }
        if (owners.size > 1) throw new RoomResolutionConflictError();
        const owner = owners.values().next().value as ResolvedRoomEndpoint | undefined;
        if (owner) return owner;
      }
      await abortableDelay(INSTANCE_POLL_MS, signal);
    }
  } catch (error) {
    if (error instanceof RoomResolutionConflictError) throw error;
    requireOnline(effectivePermission);
    options.signal?.throwIfAborted();
  } finally {
    total.clear();
  }
  requireOnline(effectivePermission);
  options.signal?.throwIfAborted();
  return null;
}

function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j] as T, result[i] as T];
  }
  return result;
}

/**
 * Accepting shards first so load spreads, draining ones last in case the map is stale
 * and they are in fact still taking rooms.
 */
export function orderShards(shards: readonly Shard[], random: () => number = Math.random): Shard[] {
  const accepting = shards.filter((shard) => shard.accepting !== false);
  const draining = shards.filter((shard) => shard.accepting === false);
  return [...shuffle(accepting, random), ...shuffle(draining, random)];
}

const PROBE_WINDOW_MS = 3_000;
const PROBE_SAMPLES = 3;
const PROBE_ATTEMPTS = 4;
const PROBE_CONCURRENCY = 4;
const PROBE_CACHE_MS = 30_000;
/** Shards this close to the fastest count as equally near, so load still spreads between them. */
const NEAR_TIE_MS = 20;
const NEAR_TIE_RATIO = 0.15;

type ProbeResult =
  | { state: 'healthy'; rtt: number; url: string; instance?: string }
  | { state: 'refused' }
  | { state: 'unknown' };

let measured: { permission: NetworkPermission; at: number; results: Map<string, ProbeResult> } | null = null;

const probeKey = (shard: Shard): string => `${shard.id}|${shard.url}|${(shard.instances ?? []).map((entry) =>
  `${entry.instance}@${entry.url}#${entry.partition}#${entry.namespace}`).join(',')}`;

function freshMeasurements(permission: NetworkPermission, now: number): Map<string, ProbeResult> | null {
  return measured?.permission.signal === permission.signal && now - measured.at < PROBE_CACHE_MS ? measured.results : null;
}

function forgetMeasurement(permission: NetworkPermission, shard: Shard): void {
  if (measured?.permission.signal === permission.signal) measured.results.delete(probeKey(shard));
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] as number : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
    const stop = (): void => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', stop, { once: true });
  });
}

/** A signal that aborts after `ms`, driven by setTimeout so fake test clocks can move it. */
function deadline(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

interface ProbeOptions {
  request: RoomRequest;
  permission: NetworkPermission;
  signal: AbortSignal;
  now: () => number;
  random: () => number;
  requestMs: number;
}

interface ProbeState {
  shard: Shard;
  samples: number[];
  instanceSamples: ActiveInstance[];
  attempts: number;
  retried: boolean;
  refused: boolean;
  done: boolean;
}

/** One health request for a shard; marks it done when it has enough samples or must stop. */
async function probeOnce(state: ProbeState, options: ProbeOptions): Promise<void> {
  const { request, permission, signal, now, random, requestMs } = options;
  requireOnline(permission);
  state.attempts++;
  const configured = state.shard.instances;
  const instance = configured?.[(state.attempts - 1) % configured.length];
  const url = instance?.url ?? state.shard.url;
  let transient = false;
  const cap = deadline(requestMs);
  try {
    const started = now();
    const probeSignal = AbortSignal.any([signal, cap.signal]);
    const result = await boundedBySignal((async () => {
      const response = await backendRequest(permission, (permissionSignal) => request(`${url}/health`, {
        cache: 'no-store', credentials: 'omit', signal: AbortSignal.any([permissionSignal, probeSignal]),
      }));
      return {
        status: response.status,
        ok: response.ok,
        reply: response.ok ? parseHealthStatus(await response.json()) : null,
      };
    })(), probeSignal);
    const elapsed = Math.max(0, now() - started);
    if (result.status === 429) {
      state.done = !configured || state.attempts >= configured.length;
      return;
    }
    if (!result.ok) transient = result.status >= 500;
    else {
      const reply = result.reply;
      if (!reply || (instance
        ? !healthIsActive(state.shard, instance, reply)
        : reply.body.shard !== state.shard.id || reply.body.accepting !== true ||
          !isSupportedProtocolVersion(NETWORK_PROTOCOL_VERSION,
            reply.body.minProtocolVersion, reply.body.protocolVersion))) {
        if (configured) {
          state.done = state.attempts >= configured.length;
          return;
        }
        state.refused = true;
        state.done = true;
        return;
      }
      if (instance) state.instanceSamples.push({ instance, health: reply, rtt: elapsed });
      else state.samples.push(elapsed);
      state.done = instance
        ? state.attempts >= configured.length
        : state.samples.length >= PROBE_SAMPLES || state.attempts >= PROBE_ATTEMPTS;
      return;
    }
  } catch {
    requireOnline(permission);
    transient = !signal.aborted;
  } finally {
    cap.clear();
  }
  if (configured) {
    state.done = state.attempts >= configured.length;
    return;
  }
  if (!transient || state.retried || state.attempts >= PROBE_ATTEMPTS) {
    state.done = true;
    return;
  }
  state.retried = true;
  try { await wait(25 + Math.floor(random() * 75), signal); } catch { state.done = true; }
}

/** Resolves true when the slot answered as active, so it may be sampled again. */
async function probePhysicalInstance(state: ProbeState, instance: ShardInstance, options: ProbeOptions): Promise<boolean> {
  const { request, permission, signal, now, requestMs } = options;
  requireOnline(permission);
  state.attempts++;
  const cap = deadline(requestMs);
  try {
    const started = now();
    const probeSignal = AbortSignal.any([signal, cap.signal]);
    const reply = await boundedBySignal((async () => {
      const response = await backendRequest(permission, (permissionSignal) => request(`${instance.url}/health`, {
        cache: 'no-store', credentials: 'omit', signal: AbortSignal.any([permissionSignal, probeSignal]),
      }));
      return response.ok ? parseHealthStatus(await response.json()) : null;
    })(), probeSignal);
    if (reply && healthIsActive(state.shard, instance, reply)) {
      state.instanceSamples.push({ instance, health: reply, rtt: Math.max(0, now() - started) });
      return true;
    }
    return false;
  } catch {
    requireOnline(permission);
    return false;
  } finally {
    cap.clear();
    state.done = state.attempts >= (state.shard.instances?.length ?? 0);
  }
}

/** The first request to a slot also opens (or wakes) its connection, so later ones decide its distance. */
function slotRtt(samples: readonly number[]): number {
  return samples.length > 1 ? median(samples.slice(1)) : samples[0] as number;
}

function probeResult(state: ProbeState): ProbeResult {
  if (state.refused) return { state: 'refused' };
  if (state.instanceSamples.length > 0) {
    const bySlot = new Map<ShardInstance, number[]>();
    for (const { instance, rtt } of state.instanceSamples) bySlot.set(instance, [...(bySlot.get(instance) ?? []), rtt]);
    const [instance, rtt] = [...bySlot].map(([slot, samples]) => [slot, slotRtt(samples)] as const)
      .reduce((best, entry) => entry[1] < best[1] ? entry : best);
    return { state: 'healthy', rtt, url: instance.url, instance: instance.instance };
  }
  return state.samples.length ? { state: 'healthy', rtt: median(state.samples), url: state.shard.url } : { state: 'unknown' };
}

async function measureShards(shards: readonly Shard[], options: Omit<ProbeOptions, 'signal' | 'requestMs'> & { signal?: AbortSignal; fresh?: boolean }): Promise<Map<string, ProbeResult>> {
  const { permission } = options;
  const cachedResults = options.fresh ? null : freshMeasurements(permission, Date.now());
  if (cachedResults && shards.every((shard) => cachedResults.has(probeKey(shard)))) return cachedResults;
  const window = deadline(PROBE_WINDOW_MS);
  const signal = options.signal ? AbortSignal.any([window.signal, options.signal]) : window.signal;
  const states: ProbeState[] = shards.map((shard) => ({
    shard, samples: [], instanceSamples: [], attempts: 0, retried: false, refused: false, done: false,
  }));
  // Visit every logical shard before a repeat member so one group cannot starve the map tail.
  const queue: Array<{ state: ProbeState; instance?: ShardInstance }> = [];
  const rounds = Math.max(1, ...states.map((state) => state.shard.instances?.length ?? 1));
  for (let index = 0; index < rounds; index++) {
    for (const state of states) {
      const instance = state.shard.instances?.[index];
      if (instance) queue.push({ state, instance });
      else if (index === 0 && !state.shard.instances) queue.push({ state });
    }
  }
  const possibleRequests = states.reduce((count, state) =>
    count + (state.shard.instances?.length ?? PROBE_ATTEMPTS), 0);
  // Each request gets a fair share of the one window, even for a long physical pool.
  // Repeat samples of an active slot queue behind every first request and use what time is left.
  const requestMs = PROBE_WINDOW_MS / Math.ceil(possibleRequests / PROBE_CONCURRENCY);
  const worker = async (): Promise<void> => {
    while (queue.length > 0 && !signal.aborted) {
      const task = queue.shift() as { state: ProbeState; instance?: ShardInstance };
      const probeOptions = { ...options, signal, requestMs };
      if (task.instance) {
        const active = await probePhysicalInstance(task.state, task.instance, probeOptions);
        const taken = task.state.instanceSamples.filter((sample) => sample.instance === task.instance).length;
        if (active && taken < PROBE_SAMPLES) queue.push(task);
      } else {
        await probeOnce(task.state, probeOptions);
        if (!task.state.done) queue.push(task);
      }
    }
  };
  try {
    await Promise.allSettled(Array.from({ length: Math.min(PROBE_CONCURRENCY, shards.length) }, () => worker()));
  } finally {
    window.clear();
  }
  requireOnline(permission);
  options.signal?.throwIfAborted();
  const results = new Map(states.map((state) => [probeKey(state.shard), probeResult(state)]));
  measured = { permission, at: Date.now(), results };
  return results;
}

/**
 * Healthy shards first, nearest by measured round trip, with near ties shuffled so equally
 * close shards share the load. Shards whose health could not be read follow in the usual
 * order; ones that answered but refused (draining, wrong shard or protocol) are dropped.
 */
function rankShards(shards: readonly Shard[], results: Map<string, ProbeResult>, random: () => number): Shard[] {
  const healthy = shards
    .map((shard) => ({ shard, result: results.get(probeKey(shard)) }))
    .filter((entry): entry is { shard: Shard; result: Extract<ProbeResult, { state: 'healthy' }> } => entry.result?.state === 'healthy');
  const ranked: Shard[] = [];
  if (healthy.length) {
    const best = Math.min(...healthy.map((entry) => entry.result.rtt));
    const band = best + Math.max(NEAR_TIE_MS, best * NEAR_TIE_RATIO);
    ranked.push(...shuffle(healthy.filter((entry) => entry.result.rtt <= band).map((entry) => entry.shard), random));
    ranked.push(...healthy.filter((entry) => entry.result.rtt > band)
      .sort((a, b) => a.result.rtt - b.result.rtt).map((entry) => entry.shard));
  }
  const rest = orderShards(shards.filter((shard) => !ranked.includes(shard) &&
    results.get(probeKey(shard))?.state !== 'refused'), random);
  return [...ranked, ...rest];
}

/**
 * The order shared services (scores, Daily, tickets) should try shards in: nearest first when
 * this session already measured them, otherwise the usual shuffle. Never waits to measure.
 */
export function preferredShards(shards: readonly Shard[], permission: NetworkPermission, random: () => number = Math.random): Shard[] {
  const results = freshMeasurements(permission, Date.now());
  if (!results) return orderShards(shards, random);
  const ranked = rankShards(shards, results, random);
  // Shared services can still use a shard that refused new rooms.
  const ordered = [...ranked, ...orderShards(shards.filter((shard) => !ranked.includes(shard)), random)];
  return ordered.map((shard) => {
    const result = results.get(probeKey(shard));
    return shard.instances && result?.state === 'healthy' ? { ...shard, url: result.url } : shard;
  });
}

export interface CreateRoomOptions {
  visibility?: RoomVisibility;
  playerLimit?: number;
  signal?: AbortSignal;
  /** Host only on this shard, skipping placement and failover; see `pinnedShard`. */
  shard?: number;
  shards?: readonly Shard[];
  request?: RoomRequest;
  random?: () => number;
  now?: () => number;
}

/** The debugging `?shard=<id>` override for new rooms, or null for automatic placement. */
export function pinnedShard(search: string): number | null {
  const value = new URLSearchParams(search).get('shard');
  return value !== null && /^\d{1,2}$/.test(value) && Number(value) < MAX_SHARDS ? Number(value) : null;
}

export interface ShardReport {
  shards: { shard: Shard; state: ProbeResult['state']; rtt: number | null }[];
  /** Automatic placement's order right now; near ties are shuffled, so it can vary. */
  ranked: number[];
}

/** A fresh measurement of every mapped shard, as automatic room placement sees them. */
export async function reportShards(options: { signal?: AbortSignal; request?: RoomRequest } = {}): Promise<ShardReport> {
  const permission = onlinePermission();
  requireOnline(permission);
  const shards = await loadShards(permission);
  const request: RoomRequest = options.request ?? ((url, init) => fetch(url, init) as Promise<RoomResponse>);
  const results = await measureShards(shards, {
    request, permission, random: Math.random, now: () => performance.now(), fresh: true,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return {
    shards: shards.map((shard) => {
      const result = results.get(probeKey(shard)) ?? { state: 'unknown' as const };
      return {
        shard, state: result.state,
        rtt: result.state === 'healthy' ? result.rtt : null,
      };
    }),
    ranked: rankShards(shards, results, Math.random).map((shard) => shard.id),
  };
}

export interface SlotStatus {
  /** Deployment slot (`a`/`b`), or null for a shard with only its legacy URL. */
  instance: string | null;
  url: string;
  /** The shard map currently routes this shard to this slot. */
  mapped: boolean;
  reachable: boolean;
  /** Ready to own rooms and speaks this page's protocol. */
  active: boolean;
  compatible: boolean;
  rtt: number | null;
  state?: NonNullable<HealthStatus['state']>;
  ready?: boolean;
  accepting?: boolean;
  version?: string;
  rooms?: number;
  minProtocolVersion?: number;
  protocolVersion?: number;
  uptimeSeconds?: number;
  generation?: string;
  handoffId?: string;
  successor?: { instance: string; generation: string };
}

export interface ShardStatus {
  id: number;
  accepting: boolean;
  slots: SlotStatus[];
}

export interface ShardStatusReport {
  shards: ShardStatus[];
  checkedAt: number;
}

const STATUS_SAMPLES = 3;
const STATUS_REQUEST_MS = 5_000;

/** Every slot of every mapped shard, whether or not it could host a room right now. */
export async function inspectShardInstances(options: { signal?: AbortSignal; request?: RoomRequest } = {}): Promise<ShardStatusReport> {
  const permission = onlinePermission();
  requireOnline(permission);
  const signal = options.signal ?? new AbortController().signal;
  const request: RoomRequest = options.request ?? ((url, init) => fetch(url, init) as Promise<RoomResponse>);
  const shards = await loadShards(permission, true);
  signal.throwIfAborted();
  const targets = shards.flatMap((shard) => shard.instances?.length
    ? shard.instances.map((instance) => ({ shard, instance: instance as ShardInstance | null, url: instance.url }))
    : [{ shard, instance: null, url: shard.url }]);
  const slots = new Map<(typeof targets)[number], SlotStatus>();

  const probe = async (target: (typeof targets)[number]): Promise<SlotStatus> => {
    const samples: number[] = [];
    let health: HealthStatus | null = null;
    for (let attempt = 0; attempt < STATUS_SAMPLES; attempt++) {
      const cap = deadline(STATUS_REQUEST_MS);
      const probeSignal = AbortSignal.any([signal, cap.signal]);
      try {
        const started = performance.now();
        const reply = await boundedBySignal((async () => {
          const response = await backendRequest(permission, (permissionSignal) => request(`${target.url}/health`, {
            cache: 'no-store', credentials: 'omit', signal: AbortSignal.any([permissionSignal, probeSignal]),
          }));
          return response.ok ? parseHealthStatus(await response.json()) : null;
        })(), probeSignal);
        if (!reply) break;
        samples.push(Math.max(0, performance.now() - started));
        health = reply;
      } catch {
        requireOnline(permission);
        signal.throwIfAborted();
        break;
      } finally {
        cap.clear();
      }
    }
    const mapped = target.url === target.shard.url;
    if (!health) return { instance: target.instance?.instance ?? null, url: target.url, mapped, reachable: false, active: false, compatible: false, rtt: null };
    const compatible = isSupportedProtocolVersion(NETWORK_PROTOCOL_VERSION, health.body.minProtocolVersion, health.body.protocolVersion);
    const active = target.instance
      ? healthIsActive(target.shard, target.instance, health)
      : compatible && health.body.shard === target.shard.id && health.body.accepting && health.ready !== false &&
        (health.state === undefined || health.state === 'ready');
    return {
      instance: target.instance?.instance ?? health.instance ?? null,
      url: target.url, mapped, reachable: true, active, compatible, rtt: median(samples),
      accepting: health.body.accepting, version: health.body.version, rooms: health.body.rooms,
      minProtocolVersion: health.body.minProtocolVersion, protocolVersion: health.body.protocolVersion,
      ...(health.body.uptimeSeconds === undefined ? {} : { uptimeSeconds: health.body.uptimeSeconds }),
      ...(health.state === undefined ? {} : { state: health.state }),
      ...(health.ready === undefined ? {} : { ready: health.ready }),
      ...(health.generation === undefined ? {} : { generation: health.generation }),
      ...(health.handoffId === undefined ? {} : { handoffId: health.handoffId }),
      ...(health.successor === undefined ? {} : { successor: health.successor }),
    };
  };

  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < targets.length) {
      const target = targets[next++]!;
      slots.set(target, await probe(target));
    }
  };
  await Promise.all(Array.from({ length: Math.min(INSTANCE_PROBE_CONCURRENCY, targets.length) }, worker));
  requireOnline(permission);
  signal.throwIfAborted();
  return {
    shards: shards.map((shard) => ({
      id: shard.id,
      accepting: shard.accepting,
      slots: targets.filter((target) => target.shard === shard).map((target) => slots.get(target)!),
    })),
    checkedAt: Date.now(),
  };
}

const CREATE_BUDGET_MS = 12_000;
const CREATE_ATTEMPT_MS = 3_000;

/**
 * Hosts on the nearest healthy shard, walking the rest one at a time until one accepts.
 * Rooms are never requested from several shards at once, which would strand extras.
 */
export async function createRoom(options: CreateRoomOptions = {}): Promise<string> {
  if (options.playerLimit !== undefined && !isRoomPlayerLimit(options.playerLimit)) throw new Error('Invalid room player limit.');
  const permission = onlinePermission();
  requireOnline(permission);
  const budget = deadline(CREATE_BUDGET_MS);
  const signal = options.signal ? AbortSignal.any([budget.signal, options.signal]) : budget.signal;
  const random = options.random ?? Math.random;
  const request: RoomRequest =
    options.request ?? ((url, init) => fetch(url, init) as Promise<RoomResponse>);

  let refused = false;
  let limited = false;
  try {
    const shards = options.shards ?? (await loadShards(permission));
    requireOnline(permission);
    const pinned = options.shard === undefined ? null : shards.find((shard) => shard.id === options.shard);
    if (pinned === undefined) throw new Error(`Shard ${options.shard} is not in the shard map.`);
    const requiresMeasurement = shards.length > 1 || shards.some((shard) => !!shard.instances);
    const results = pinned
      ? (pinned.instances ? await measureShards([pinned], { request, permission, signal, random, now: options.now ?? (() => performance.now()) }) : null)
      : requiresMeasurement ? await measureShards(shards, {
        request, permission, signal, random, now: options.now ?? (() => performance.now()),
      }) : null;
    const ranked = pinned ? [pinned] : results ? rankShards(shards, results, random) : orderShards(shards, random);
    const candidates = ranked.filter((shard) => !shard.instances || results?.get(probeKey(shard))?.state === 'healthy');
    if (ranked.length === 0 && shards.length > 0) refused = true;

    for (const shard of candidates) {
      requireOnline(permission);
      options.signal?.throwIfAborted();
      if (budget.signal.aborted) break;
      const attempt = shards.length > 1 ? deadline(CREATE_ATTEMPT_MS) : null;
      try {
        const parameters = new URLSearchParams();
        if (options.visibility === 'public') parameters.set('visibility', 'public');
        if (options.playerLimit !== undefined) parameters.set('playerLimit', String(options.playerLimit));
        const query = parameters.size ? `?${parameters}` : '';
        const endpoint = results?.get(probeKey(shard));
        const url = endpoint?.state === 'healthy' ? endpoint.url : shard.url;
        const response = await backendRequest(permission, (requestSignal) => request(`${url}/rooms${query}`, {
          method: 'POST', credentials: 'omit',
          signal: AbortSignal.any([requestSignal, signal, ...(attempt ? [attempt.signal] : [])]),
        }));
        if (response.status === 503) {
          refused = true;
          forgetMeasurement(permission, shard);
          continue;
        }
        if (response.status === 429) {
          limited = true;
          continue;
        }
        if (!response.ok) {
          forgetMeasurement(permission, shard);
          continue;
        }

        const body: unknown = await response.json();
        requireOnline(permission);
        options.signal?.throwIfAborted();
        if (validateCreatedRoom(body) && body.shard === shard.id && isRoomCode(body.code) &&
          (options.playerLimit === undefined || body.maxPlayers === options.playerLimit) &&
          shardOf(body.code) === shard.id) return body.code;
        forgetMeasurement(permission, shard);
      } catch {
        requireOnline(permission);
        options.signal?.throwIfAborted();
        forgetMeasurement(permission, shard);
        continue;
      } finally {
        attempt?.clear();
      }
    }
  } finally {
    budget.clear();
  }

  requireOnline(permission);
  options.signal?.throwIfAborted();
  if (options.shard !== undefined && !limited) throw new Error(`Shard ${options.shard} did not create a room.`);
  throw new Error(
    limited ? 'Too many room requests. Try again in a moment.' : refused
      ? 'Every server is busy right now. Try again in a moment.'
      : 'Could not reach the game server.',
  );
}

export interface ServerVersionOptions {
  shards?: readonly Shard[];
  request?: RoomRequest;
  random?: () => number;
  includeProtocolRange?: true;
}

export interface ServerVersion {
  version: string;
  minProtocolVersion: number;
  protocolVersion: number;
}

/** A phone's first request can spend well over a probe's 600ms on DNS and TLS alone. */
const VERSION_REQUEST_MS = 4_000;

/**
 * The build stamp and protocol range of whichever shard answers first. Unreachable shards
 * are skipped, so a single one being down still reports a version rather than nothing.
 */
export function fetchServerVersion(options: ServerVersionOptions & { includeProtocolRange: true }): Promise<ServerVersion | null>;
export function fetchServerVersion(options?: ServerVersionOptions): Promise<string | null>;
export async function fetchServerVersion(
  options: ServerVersionOptions = {},
): Promise<ServerVersion | string | null> {
  const permission = onlinePermission();
  if (!permission) return null;
  let shards: readonly Shard[];
  try { shards = options.shards ?? (await loadShards(permission)); } catch { return null; }
  const request: RoomRequest =
    options.request ?? ((url, init) => fetch(url, init) as Promise<RoomResponse>);

  for (const shard of orderShards(shards, options.random)) {
    const urls = [shard.url, ...(shard.instances ?? []).map((instance) => instance.url)]
      .filter((url, index, all) => all.indexOf(url) === index);
    for (const url of urls) {
      if (permission.signal.aborted) return null;
      const cap = deadline(VERSION_REQUEST_MS);
      try {
        const signal = AbortSignal.any([permission.signal, cap.signal]);
        const reply = await boundedBySignal((async () => {
          const response = await backendRequest(permission, (permissionSignal) => request(`${url}/health`, {
            cache: 'no-store', credentials: 'omit', signal: AbortSignal.any([permissionSignal, signal]),
          }));
          return response.ok ? parseHealthStatus(await response.json()) : null;
        })(), signal);
        // Any protocol counts: an excluded one is exactly what makes this page stale.
        if (reply && reply.body.shard === shard.id && reply.ready !== false &&
          (reply.state === undefined || reply.state === 'ready')) {
          const details = {
            version: reply.body.version,
            minProtocolVersion: reply.body.minProtocolVersion,
            protocolVersion: reply.body.protocolVersion,
          };
          return options.includeProtocolRange ? details : details.version;
        }
      } catch {
        requireOnline(permission);
      } finally {
        cap.clear();
      }
    }
  }

  return null;
}
