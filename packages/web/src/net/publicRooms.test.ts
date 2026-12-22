import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NETWORK_PROTOCOL_VERSION, shardPrefix, type PublicRoomSummary } from '@neonfall/core/net';
import { comparePublicRooms, discoverPublicRooms, publicRoomType, type ListedPublicRoom, type PublicRoomDiscoveryOptions, type PublicRoomSortColumn } from './publicRooms';
import { setConnectivity } from './connectivity';
import type { RoomRequest, Shard } from './shards';

beforeEach(() => setConnectivity('online', 'AdaGuest'));
afterEach(() => { setConnectivity('offline', ''); vi.unstubAllGlobals(); });

const shard = (id: number): Shard => ({ id, url: `https://s${id}.example`, accepting: true });
const room = (id = 0): PublicRoomSummary => ({
  code: `${shardPrefix(id)}BCDEF`, name: 'Solar Arcade', phase: 'lobby', matchMode: 'versus',
  gameMode: 'marathon', extended: false, powers: false, playerCount: 1, spectatorCount: 0,
  maxPlayers: 6, maxSpectators: 5,
});
const response = (id: number, rooms = [room(id)]) => new Response(JSON.stringify({ shard: id,
  protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION, rooms }));
function options(overrides: Partial<PublicRoomDiscoveryOptions> = {}): PublicRoomDiscoveryOptions {
  return { signal: new AbortController().signal, shards: [shard(0)], cooldowns: new Map(),
    onShards: vi.fn(), onShard: vi.fn(), ...overrides };
}

describe('public room sorting', () => {
  const rooms: ListedPublicRoom[] = [
    { ...room(10), shard: 10, name: 'Solar Arcade', ping: 120, playerCount: 3, matchMode: 'versusWar' },
    { ...room(2), shard: 2, name: 'Lunar Orbit', ping: 9, playerCount: 1, matchMode: 'coop', extended: true },
    { ...room(1), shard: 1, name: 'Neon Station', ping: 35, playerCount: 2, matchMode: 'versus' },
  ];

  it.each<{ column: PublicRoomSortColumn; order: number[] }>([
    { column: 'name', order: [2, 1, 10] },
    { column: 'type', order: [2, 1, 10] },
    { column: 'players', order: [2, 1, 10] },
    { column: 'ping', order: [2, 1, 10] },
    { column: 'shard', order: [1, 2, 10] },
  ])('sorts $column in both directions using numeric counts and latency', ({ column, order }) => {
    expect([...rooms].sort((left, right) => comparePublicRooms(left, right, column, 'ascending')).map((entry) => entry.shard)).toEqual(order);
    expect([...rooms].sort((left, right) => comparePublicRooms(left, right, column, 'descending')).map((entry) => entry.shard)).toEqual([...order].reverse());
  });

  it('keeps unknown pings last in either direction and breaks ties consistently', () => {
    const tied = [
      { ...rooms[0], name: 'Lunar Orbit', ping: 9 },
      { ...rooms[1], code: 'CCCCCC' },
      rooms[1],
      { ...rooms[2], name: 'Azure Arcade', ping: null },
    ];
    for (const direction of ['ascending', 'descending'] as const) {
      const sorted = [...tied].sort((left, right) => comparePublicRooms(left, right, 'ping', direction));
      expect(sorted.map((entry) => entry.code)).toEqual([room(2).code, 'CCCCCC', room(10).code, room(1).code]);
    }
  });
});

describe('public shard discovery', () => {
  const physicalShard = (): Shard => ({ ...shard(0), instances: [
    { instance: 'active-a', url: 'https://a.example', partition: 'part-a', namespace: 'B' },
    { instance: 'standby-b', url: 'https://b.example', partition: 'part-b', namespace: 'C' },
  ] });

  function healthFor(url: string, state: 'ready' | 'standby' = 'ready') {
    const first = url.startsWith('https://a.');
    const instance = first ? 'active-a' : 'standby-b';
    const partition = first ? 'part-a' : 'part-b';
    return new Response(JSON.stringify({ ok: true, shard: 0, version: 'test', accepting: true, rooms: 0,
      protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION,
      ready: state === 'ready', state, instance, partition, generation: `${instance}-g1` }));
  }

  it('merges distinct room sets from ready members and excludes standby duplicates', async () => {
    const second: PublicRoomSummary = { ...room(), code: 'ACDEFG', name: 'Moon Harbor' };
    const request = vi.fn<RoomRequest>(async (url) => {
      if (url.endsWith('/health')) return healthFor(url, url.startsWith('https://b.') ? 'standby' : 'ready');
      return response(0, [room(), second]);
    });
    const config = options({ shards: [physicalShard()], request });

    await discoverPublicRooms(config);

    expect(config.onShard).toHaveBeenCalledExactlyOnceWith({ shard: 0, state: 'ready',
      rooms: [room(), second], ping: expect.any(Number) });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      'https://a.example/health', 'https://b.example/health', `https://a.example/rooms/public?protocolVersion=${NETWORK_PROTOCOL_VERSION}`,
    ]);
  });

  it('keeps available authoritative rooms when a sibling instance is unreachable', async () => {
    const request = vi.fn<RoomRequest>(async (url) => {
      if (url.endsWith('/health')) return url.startsWith('https://a.') ? healthFor(url) : new Response('{}', { status: 503 });
      return response(0, [room()]);
    });
    const config = options({ shards: [physicalShard()], request });

    await discoverPublicRooms(config);

    expect(config.onShard).toHaveBeenCalledExactlyOnceWith({ shard: 0, state: 'ready', rooms: [room()], ping: expect.any(Number) });
    expect(request.mock.calls.some(([url]) => new URL(url).pathname === '/rooms/public' && new URL(url).hostname === 'b.example')).toBe(false);
  });

  it('fails closed when ready members publish contradictory summaries for one room code', async () => {
    const request = vi.fn<RoomRequest>(async (url) => {
      if (url.endsWith('/health')) return healthFor(url);
      return response(0, [url.startsWith('https://a.') ? room() : { ...room(), playerCount: 2 }]);
    });
    const config = options({ shards: [physicalShard()], request });

    await discoverPublicRooms(config);

    expect(config.onShard).toHaveBeenCalledExactlyOnceWith({ shard: 0, state: 'incompatible', rooms: [], ping: null });
  });

  it('accepts room pages from a shard whose advertised range includes this client', async () => {
    const config = options({ request: async () => new Response(JSON.stringify({
      shard: 0, protocolVersion: NETWORK_PROTOCOL_VERSION + 1,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION, rooms: [room()],
    })) });
    await discoverPublicRooms(config);
    expect(config.onShard).toHaveBeenCalledWith({ shard: 0, state: 'ready', rooms: [room()], ping: expect.any(Number) });
  });

  it('rejects room pages when the shard range starts newer than this client', async () => {
    const config = options({ request: async () => new Response(JSON.stringify({
      shard: 0, protocolVersion: NETWORK_PROTOCOL_VERSION + 1,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION + 1, rooms: [room()],
    })) });
    await discoverPublicRooms(config);
    expect(config.onShard).toHaveBeenCalledWith({ shard: 0, state: 'incompatible', rooms: [], ping: null });
  });

  it.each([2, 3, 4, 5, 6])('discovers a public room capped at %i independently of occupancy', async (maxPlayers) => {
    const listed = { ...room(), maxPlayers };
    const config = options({ request: async () => response(0, [listed]) });
    await discoverPublicRooms(config);
    expect(config.onShard).toHaveBeenCalledWith({ shard: 0, state: 'ready', rooms: [listed], ping: expect.any(Number) });
  });

  it.each([0, 1, 7, 2.5, '2', null])('rejects an invalid advertised capacity: %s', async (maxPlayers) => {
    const config = options({ request: async () => response(0, [{ ...room(), maxPlayers } as never]) });
    await discoverPublicRooms(config);
    expect(config.onShard).toHaveBeenCalledWith({ shard: 0, state: 'incompatible', rooms: [], ping: null });
  });

  it('rejects over-capacity rooms and Team War limits other than four', async () => {
    for (const listed of [
      { ...room(), maxPlayers: 2, playerCount: 3 },
      ...[2, 3, 5, 6].map((maxPlayers) => ({ ...room(), matchMode: 'teamWar' as const, maxPlayers })),
    ]) {
      const config = options({ request: async () => response(0, [listed]) });
      await discoverPublicRooms(config);
      expect(config.onShard).toHaveBeenCalledWith({ shard: 0, state: 'incompatible', rooms: [], ping: null });
    }
  });

  it('ignores and strips undeclared fields in a public-room response', async () => {
    const listed = { ...room(), futureRoomField: true };
    const body = { shard: 0, protocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION, rooms: [listed], futurePageField: true };
    const config = options({ request: async () => ({ ok: true, status: 200, json: async () => body }) });

    await discoverPublicRooms(config);

    expect(body).toEqual({ shard: 0, protocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION, rooms: [room()] });
    expect(config.onShard).toHaveBeenCalledWith({ shard: 0, state: 'ready', rooms: [room()], ping: expect.any(Number) });
  });

  it.each(['solo', 'coop', 'versus', 'versusWar', 'teamWar'] as const)(
    'discovers Architect %s public rooms, including online solo', async (matchMode) => {
      const listed = { ...room(), matchMode, gameMode: 'architect' as const, maxPlayers: matchMode === 'teamWar' ? 4 : 6 };
      const config = options({ request: async () => response(0, [listed]) });
      await discoverPublicRooms(config);
      expect(config.onShard).toHaveBeenCalledWith({ shard: 0, state: 'ready',
        rooms: [listed], ping: expect.any(Number) });
    },
  );

  it.each([undefined, 1, 20, 0, 21, 1.5, '5', null])('validates public Chill levels and Team War compatibility: %s', async (chillLevel) => {
    const valid = chillLevel === undefined || chillLevel === 1 || chillLevel === 20;
    const listed = { ...room(), matchMode: 'teamWar', gameMode: 'chill', chillLevel, maxPlayers: 4 };
    const config = options({ request: async () => new Response(JSON.stringify({
      shard: 0, protocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION, rooms: [listed],
    })) });
    await discoverPublicRooms(config);
    expect(config.onShard).toHaveBeenCalledWith({ shard: 0, state: valid ? 'ready' : 'incompatible',
      rooms: valid ? [{ ...listed, chillLevel: chillLevel ?? 1 }] : [], ping: valid ? expect.any(Number) : null });
  });

  it('rejects a Chill-only level on an ordinary public room', async () => {
    const config = options({ request: async () => response(0, [{ ...room(), chillLevel: 5 }]) });
    await discoverPublicRooms(config);
    expect(config.onShard).toHaveBeenCalledWith({ shard: 0, state: 'incompatible', rooms: [], ping: null });
  });

  it('lists a Tactics room as its own type despite its placeholder match mode', async () => {
    const tactics = { ...room(), tactics: { length: 'long' as const } };
    const config = options({ request: async () => response(0, [tactics]) });
    await discoverPublicRooms(config);
    expect(config.onShard).toHaveBeenCalledWith({ shard: 0, state: 'ready', rooms: [tactics], ping: expect.any(Number) });
    expect(publicRoomType(tactics)).toBe('tactics');

    const broken = options({ request: async () => response(0, [{ ...room(), tactics: { length: 'epic' } } as never]) });
    await discoverPublicRooms(broken);
    expect(broken.onShard).toHaveBeenCalledWith({ shard: 0, state: 'incompatible', rooms: [], ping: null });
  });

  it('publishes fast shard results without waiting for another shard and measures the viewer request', async () => {
    let release!: (value: Response) => void;
    const request = vi.fn<RoomRequest>((url) => url.includes('s0.')
      ? new Promise((resolve) => { release = resolve; }) : Promise.resolve(response(1)));
    const config = options({ shards: [shard(0), { ...shard(1), accepting: false }], request });
    const pending = discoverPublicRooms(config);
    await vi.waitFor(() => expect(config.onShard).toHaveBeenCalledWith({ shard: 1, state: 'ready', rooms: [room(1)], ping: expect.any(Number) }));
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      `https://s0.example/rooms/public?protocolVersion=${NETWORK_PROTOCOL_VERSION}`,
      `https://s1.example/rooms/public?protocolVersion=${NETWORK_PROTOCOL_VERSION}`,
    ]);
    release(response(0));
    await pending;
    expect(config.onShard).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][1]).toMatchObject({ cache: 'no-store', credentials: 'omit', signal: expect.any(AbortSignal) });
  });

  it('bounds concurrent requests and does not open gameplay sockets', async () => {
    let active = 0;
    let maximum = 0;
    const socket = vi.fn();
    vi.stubGlobal('WebSocket', socket);
    const request: RoomRequest = (url) => new Promise((resolve) => {
      active++;
      maximum = Math.max(maximum, active);
      queueMicrotask(() => { active--; resolve(response(Number(new URL(url).hostname.slice(1).split('.')[0]))); });
    });
    const config = options({ shards: Array.from({ length: 10 }, (_, id) => shard(id)), request });
    await discoverPublicRooms(config);
    expect(maximum).toBe(4);
    expect(config.onShard).toHaveBeenCalledTimes(10);
    expect(socket).not.toHaveBeenCalled();
  });

  it('isolates failed shards, honors cooldowns, and clears them after a successful retry', async () => {
    let now = 0;
    const request = vi.fn<RoomRequest>().mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '30' } }))
      .mockResolvedValueOnce(response(0, []));
    const config = options({ request, now: () => now });
    await discoverPublicRooms(config);
    expect(config.onShard).toHaveBeenLastCalledWith({ shard: 0, state: 'unavailable', rooms: [], ping: null });
    now = 10_000;
    await discoverPublicRooms(config);
    expect(request).toHaveBeenCalledTimes(1);
    now = 30_000;
    await discoverPublicRooms(config);
    expect(config.onShard).toHaveBeenLastCalledWith({ shard: 0, state: 'ready', rooms: [], ping: expect.any(Number) });
    expect(config.cooldowns.size).toBe(0);
  });

  it.each(['version', 'owner', 'code', 'count', 'duplicate', 'name', 'overflow'])('rejects incompatible %s data without following response URLs', async (failure) => {
    const page = { shard: 0, protocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: NETWORK_PROTOCOL_VERSION, rooms: [room()] };
    if (failure === 'version') page.protocolVersion--;
    if (failure === 'owner') page.shard = 1;
    if (failure === 'code') page.rooms[0].code = room(1).code;
    if (failure === 'count') page.rooms[0].playerCount = 7;
    if (failure === 'duplicate') page.rooms.push(room());
    if (failure === 'name') page.rooms[0].name = '<script>Bad</script>';
    if (failure === 'overflow') page.rooms = Array.from({ length: 257 }, () => room());
    const request = vi.fn<RoomRequest>().mockResolvedValue(new Response(JSON.stringify({ ...page, url: 'https://untrusted.example' })));
    const config = options({ request });
    await discoverPublicRooms(config);
    expect(config.onShard).toHaveBeenCalledWith({ shard: 0, state: 'incompatible', rooms: [], ping: null });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(['screen', 'offline'])('cancels %s work without publishing stale results or opening more shard requests', async (source) => {
    const controller = new AbortController();
    const request = vi.fn<RoomRequest>(async (_url, init) => {
      if (source === 'screen') controller.abort();
      else { setConnectivity('offline', 'AdaGuest'); setConnectivity('online', 'AdaGuest'); }
      expect(init?.signal?.aborted).toBe(true);
      return response(0);
    });
    const config = options({ signal: controller.signal, shards: [shard(0), shard(1)], request });
    await expect(discoverPublicRooms(config)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    expect(config.onShard).not.toHaveBeenCalled();
  });

  it('never discovers rooms Offline', async () => {
    setConnectivity('offline', 'AdaGuest');
    const request = vi.fn();
    await expect(discoverPublicRooms(options({ request }))).rejects.toThrow('Offline');
    expect(request).not.toHaveBeenCalled();
  });

  it('classifies room types using the actual co-op width and match variant', () => {
    expect(publicRoomType({ ...room(), matchMode: 'teamWar' })).toBe('teamWar');
    expect(publicRoomType(room())).toBe('versus');
    expect(publicRoomType({ ...room(), matchMode: 'versusWar' })).toBe('versusWar');
    expect(publicRoomType({ ...room(), matchMode: 'versusWar', powers: true })).toBe('versusWarPowers');
    expect(publicRoomType({ ...room(), matchMode: 'coop' })).toBe('coop');
    expect(publicRoomType({ ...room(), matchMode: 'coop', extended: true })).toBe('coopExtended');
    expect(publicRoomType({ ...room(), matchMode: 'versus', extended: true })).toBe('versus');
  });

  it.each([false, true])('validates Team War listings without publishing team assignments (invalid=%s)', async (invalid) => {
    const team: PublicRoomSummary = { ...room(), matchMode: 'teamWar', powers: invalid, maxPlayers: 4 };
    const config = options({ request: async () => response(0, [{ ...team, teamOrder: [0, 2, 1, 3] }]) });
    await discoverPublicRooms(config);
    expect(config.onShard).toHaveBeenCalledWith({
      shard: 0, state: invalid ? 'incompatible' : 'ready', rooms: invalid ? [] : [team],
      ping: invalid ? null : expect.any(Number),
    });
  });
});