import { DEFAULT_CHILL_LEVEL, isChillLevel } from '@neonfall/core/engine/modes';
import { supportsMatchGameMode } from '@neonfall/core/game';
import { isBlockGeometry } from '@neonfall/core/engine/types';
import {
  isRoomCode, isTacticsLength, MAX_ROOM_SPECTATORS, MAX_ROOMS_PER_SHARD,
  NETWORK_PROTOCOL_VERSION, shardOf, type PublicRoomPage, type PublicRoomSummary,
} from '@neonfall/core/net';
import { isRoomPlayerLimit, isSupportedProtocolVersion } from '@neonfall/core/net/protocol';
import { backendRequest, onlinePermission, requireOnline, type NetworkPermission } from './connectivity';
import { loadShards, readyShardEndpoints, type RoomRequest, type Shard } from './shards';
import { validatePublicRoomPage } from '@neonfall/contract/validators';

export type PublicRoomType = PublicRoomSummary['matchMode'] | 'coopExtended' | 'versusWarPowers' | 'tactics';

export function publicRoomType(room: PublicRoomSummary): PublicRoomType {
  if (room.tactics) return 'tactics';
  if (room.matchMode === 'coop' && room.extended) return 'coopExtended';
  if (room.matchMode === 'versusWar' && room.powers) return 'versusWarPowers';
  return room.matchMode;
}

export type PublicRoomSortColumn = 'name' | 'type' | 'players' | 'ping' | 'shard';
export type PublicRoomSortDirection = 'ascending' | 'descending';
export type ListedPublicRoom = PublicRoomSummary & { shard: number; ping: number | null };

export function comparePublicRooms(
  left: ListedPublicRoom,
  right: ListedPublicRoom,
  column: PublicRoomSortColumn,
  direction: PublicRoomSortDirection,
): number {
  let difference = 0;
  switch (column) {
    case 'name': difference = left.name.localeCompare(right.name); break;
    case 'type': difference = publicRoomType(left).localeCompare(publicRoomType(right)); break;
    case 'players': difference = left.playerCount - right.playerCount; break;
    case 'shard': difference = left.shard - right.shard; break;
    case 'ping':
      if (left.ping === null && right.ping !== null) return 1;
      if (left.ping !== null && right.ping === null) return -1;
      difference = (left.ping ?? 0) - (right.ping ?? 0);
      break;
  }
  return difference * (direction === 'ascending' ? 1 : -1) ||
    left.name.localeCompare(right.name) || left.shard - right.shard || left.code.localeCompare(right.code);
}

export interface PublicShardRooms {
  shard: number;
  state: 'ready' | 'unavailable' | 'incompatible';
  rooms: PublicRoomSummary[];
  ping: number | null;
}

function parseRoom(room: PublicRoomSummary, shard: number): PublicRoomSummary | null {
  if (!isRoomCode(room.code) || shardOf(room.code) !== shard ||
    room.name.length > 48 || !/^[A-Za-z]+ [A-Za-z]+(?: \d+)?$/.test(room.name) ||
    !isRoomPlayerLimit(room.maxPlayers) || (!room.tactics && room.matchMode === 'teamWar' && room.maxPlayers !== 4) || room.maxSpectators !== MAX_ROOM_SPECTATORS ||
    room.playerCount < 0 || room.playerCount > room.maxPlayers ||
    room.spectatorCount < 0 || room.spectatorCount > MAX_ROOM_SPECTATORS) return null;
  const chillLevel = room.chillLevel ?? DEFAULT_CHILL_LEVEL;
  if (room.gameMode === 'chill' ? !isChillLevel(chillLevel) : room.chillLevel !== undefined) return null;
  if (room.matchMode === 'teamWar' && (!supportsMatchGameMode('teamWar', room.gameMode) || room.extended || room.powers)) return null;
  const tacticsLength = room.tactics?.length;
  if (tacticsLength !== undefined && !isTacticsLength(tacticsLength)) return null;
  const blockGeometry = room.blockGeometry ?? 'planar';
  if (!isBlockGeometry(blockGeometry)) return null;
  return {
    code: room.code, name: room.name, matchMode: room.matchMode,
    gameMode: room.gameMode, extended: room.extended, powers: room.powers,
    ...(blockGeometry === 'projected3d' ? { blockGeometry } : {}),
    ...(room.gameMode === 'chill' ? { chillLevel } : {}),
    ...(tacticsLength !== undefined
      ? { tactics: { length: tacticsLength, ...(room.tactics?.advanced === true ? { advanced: true } : {}) } } : {}),
    phase: room.phase, playerCount: room.playerCount,
    spectatorCount: room.spectatorCount, maxPlayers: room.maxPlayers, maxSpectators: MAX_ROOM_SPECTATORS,
  };
}

function parsePage(value: unknown, shard: number): PublicRoomPage | null {
  if (!validatePublicRoomPage(value) || value.shard !== shard ||
    !isSupportedProtocolVersion(NETWORK_PROTOCOL_VERSION,
      value.minProtocolVersion, value.protocolVersion) ||
    value.rooms.length > MAX_ROOMS_PER_SHARD) return null;
  const rooms: PublicRoomSummary[] = [];
  for (const candidate of value.rooms) {
    const room = parseRoom(candidate, shard);
    if (!room || rooms.some((current) => current.code === room.code)) return null;
    rooms.push(room);
  }
  return { shard, protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: value.minProtocolVersion, rooms };
}

function boundedBySignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) {
      void operation.catch(() => {});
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

export interface PublicRoomDiscoveryOptions {
  signal: AbortSignal;
  onShards: (shards: readonly Shard[]) => void;
  onShard: (result: PublicShardRooms) => void;
  cooldowns: Map<number, number>;
  permission?: NetworkPermission | null;
  shards?: readonly Shard[];
  request?: RoomRequest;
  now?: () => number;
}

export async function discoverPublicRooms(options: PublicRoomDiscoveryOptions): Promise<void> {
  const permission = options.permission ?? onlinePermission();
  requireOnline(permission);
  const now = options.now ?? Date.now;
  const request: RoomRequest = options.request ?? ((url, init) => fetch(url, init));
  const active = () => { requireOnline(permission); options.signal.throwIfAborted(); };
  active();
  const shards = options.shards ?? await loadShards(permission);
  active();
  options.onShards(shards);
  const ids = new Set(shards.map((shard) => shard.id));
  for (const id of options.cooldowns.keys()) if (!ids.has(id)) options.cooldowns.delete(id);
  let next = 0;
  const worker = async () => {
    while (next < shards.length) {
      active();
      const shard = shards[next++];
      if ((options.cooldowns.get(shard.id) ?? 0) > now()) continue;
      let cooldown = 10_000;
      try {
        const endpoints = await readyShardEndpoints(shard, { permission, signal: options.signal, request });
        if (endpoints.length === 0) {
          options.cooldowns.set(shard.id, now() + cooldown);
          options.onShard({ shard: shard.id, state: 'unavailable', rooms: [], ping: null });
          continue;
        }
        const pages: PublicRoomPage[] = [];
        let incompatible = false;
        let minimumPing = Infinity;
        let endpointIndex = 0;
        const endpointWorker = async () => {
          while (endpointIndex < endpoints.length) {
            active();
            const endpoint = endpoints[endpointIndex++];
            if (!endpoint) continue;
            const started = performance.now();
            try {
              const result = await boundedBySignal(backendRequest(permission, async (permissionSignal) => {
                  const signal = AbortSignal.any([permissionSignal, options.signal, AbortSignal.timeout(3_000)]);
                  const response = await request(`${endpoint.url}/rooms/public?protocolVersion=${NETWORK_PROTOCOL_VERSION}`, { cache: 'no-store', credentials: 'omit', signal });
                  if (!response.ok) {
                    const seconds = Number(response.headers?.get('retry-after'));
                    if (response.status === 429 && Number.isFinite(seconds)) cooldown = Math.max(cooldown, Math.max(10_000, Math.min(60_000, seconds * 1000)));
                    return { page: null, incompatible: response.status === 404 };
                  }
                  const page = parsePage(await response.json(), shard.id);
                  signal.throwIfAborted();
                  return { page, incompatible: !page };
                }), AbortSignal.any([permission.signal, options.signal, AbortSignal.timeout(3_000)]));
              active();
              if (result.page) {
                pages.push(result.page);
                minimumPing = Math.min(minimumPing, Math.max(0, Math.round(performance.now() - started)));
              } else incompatible ||= result.incompatible;
            } catch {
              active();
            }
          }
        };

        await Promise.all(Array.from({ length: Math.min(4, endpoints.length) }, endpointWorker));
        const merged = new Map<string, PublicRoomSummary>();
        let conflict = false;
        for (const page of pages) {
          for (const room of page.rooms) {
            const previous = merged.get(room.code);
            if (previous && JSON.stringify(previous) !== JSON.stringify(room)) conflict = true;
            else merged.set(room.code, room);
          }
        }
        if (conflict) {
          options.cooldowns.set(shard.id, now() + cooldown);
          options.onShard({ shard: shard.id, state: 'incompatible', rooms: [], ping: null });
        } else if (pages.length > 0) {
          options.cooldowns.delete(shard.id);
          options.onShard({ shard: shard.id, state: 'ready', rooms: [...merged.values()], ping: minimumPing });
        } else {
          options.cooldowns.set(shard.id, now() + cooldown);
          options.onShard({ shard: shard.id, state: incompatible ? 'incompatible' : 'unavailable', rooms: [], ping: null });
        }
      } catch {
        active();
        options.cooldowns.set(shard.id, now() + cooldown);
        options.onShard({ shard: shard.id, state: 'unavailable', rooms: [], ping: null });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, shards.length) }, () => worker()));
}