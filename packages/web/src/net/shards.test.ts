import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NETWORK_PROTOCOL_VERSION, ROOM_CODE_ALPHABET, shardOf } from '@neonfall/core/net';
import { onlinePermission, setConnectivity } from './connectivity';
import {
  authServerUrl,
  createRoom,
  fetchServerVersion,
  loadShards,
  orderShards,
  pinnedShard,
  preferredShards,
  readyShardEndpoints,
  resolveRoomEndpoint,
  shardUrlFor,
  flattenShardInstances,
  groupShardInstances,
  inspectShardInstances,
  type ShardInstance,
  type RoomRequest,
  type Shard,
} from './shards';

beforeEach(() => setConnectivity('online', 'AdaGuest'));
afterEach(() => { setConnectivity('offline', ''); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('makes no backend calls while offline, even with injected transports', async () => {
  setConnectivity('offline', 'AdaGuest');
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  await expect(loadShards()).rejects.toThrow('Offline');
  await expect(createRoom({ shards: [shard(0)], request })).rejects.toThrow('Offline');
  expect(await fetchServerVersion({ shards: [shard(0)], request })).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('does not fail over after permission is revoked', async () => {
  const request = vi.fn(async () => {
    setConnectivity('offline', 'AdaGuest');
    setConnectivity('online', 'AdaGuest');
    return respond(503);
  });
  await expect(createRoom({ shards: [shard(0), shard(1)], request })).rejects.toThrow('Offline');
  expect(request).toHaveBeenCalledTimes(1);
});

it('does not cache an aborted discovery as a localhost fallback', async () => {
  let release: (value: Response) => void = () => {};
  const request = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }))
    .mockResolvedValue(new Response(JSON.stringify({ shards: [shard(1)] })));
  vi.stubGlobal('fetch', request);
  const pending = loadShards();
  const rejected = expect(pending).rejects.toThrow('Offline');
  setConnectivity('offline', 'AdaGuest');
  setConnectivity('online', 'AdaGuest');
  release(new Response(JSON.stringify({ shards: [shard(0)] })));
  await rejected;
  expect(await loadShards()).toEqual([shard(1)]);
  expect(request).toHaveBeenCalledTimes(2);
});

it('labels the localhost fallback as local when shard-map discovery fails', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 503 })));
  expect(await loadShards()).toEqual([{ id: 0, url: 'http://localhost:8787', region: 'local', accepting: true }]);
});

it('wakes only shards the map marks as sleeping before handing the map out', async () => {
  const healthStates = ['warming', 'ready'];
  const request = vi.fn(async (url: string) => {
    if (url === '/shards.json') {
      return new Response(JSON.stringify({ shards: [
        { ...shard(0), sleeps: true }, shard(1), { ...shard(2), sleeps: 'yes' },
      ] }));
    }
    return new Response(JSON.stringify({ ok: true, state: healthStates.shift() ?? 'ready' }));
  });
  vi.stubGlobal('fetch', request);
  expect(await loadShards()).toEqual([{ ...shard(0), sleeps: true }, shard(1)]);
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/shards.json', 'https://s0.example/health', 'https://s0.example/health']);
});

it('refreshes the bounded trusted shard map after a minute and ignores invalid or duplicate owners', async () => {
  vi.useFakeTimers();
  const request = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ shards: [
      { ...shard(0), region: 'canadacentral' }, shard(0), shard(-1), shard(32),
      { ...shard(1), url: 'javascript:alert(1)' }, { ...shard(3), region: '../invalid' },
    ] })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ shards: [{ ...shard(0), region: 'canadacentral' }, shard(2)] })));
  vi.stubGlobal('fetch', request);
  expect(await loadShards()).toEqual([{ ...shard(0), region: 'canadacentral' }]);
  expect(await loadShards()).toEqual([{ ...shard(0), region: 'canadacentral' }]);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await loadShards()).toEqual([{ ...shard(0), region: 'canadacentral' }, shard(2)]);
  expect(request).toHaveBeenCalledTimes(2);
});

it('accepts only bounded, unique physical instance descriptors and keeps four logical sources grouped', async () => {
  const instance = (id: string, namespace: string, url = `https://${id}.example`, partition = `part-${id}`): ShardInstance => ({
    instance: id, partition, namespace, url,
  });
  const shards: unknown[] = Array.from({ length: 4 }, (_, id) => ({
    id, url: `https://s${id}.example`, accepting: true,
    instances: id === 0
      ? [instance('i0', 'A'), instance('i0-successor', 'A', 'https://successor.example', 'part-i0')]
      : [instance(`i${id}`, 'ABCD'[id] as string)],
  }));
  shards.push(
    { id: 4, url: 'https://s4.example', instances: Array.from({ length: 9 }, (_, i) => instance(`x${i}`, 'ABCDEFGHJ'[i] as string)) },
    { id: 5, url: 'https://s5.example', instances: [instance('same', 'A'), instance('same', 'B')] },
    { id: 6, url: 'https://s6.example', instances: [instance('relative', 'A', '/unsafe')] },
    { id: 7, url: 'https://s7.example', instances: [instance('bad-url', 'A', 'javascript:alert(1)')] },
  );
  const request = vi.fn().mockResolvedValue(new Response(JSON.stringify({ shards })));
  vi.stubGlobal('fetch', request);

  const loaded = await loadShards();
  expect(loaded.map(({ id }) => id)).toEqual([0, 1, 2, 3]);
  expect(groupShardInstances(loaded)).toHaveLength(4);
  expect(flattenShardInstances(loaded).map(({ shard: entry, instance: member }) => [entry.id, member.instance]))
    .toEqual([[0, 'i0'], [0, 'i0-successor'], [1, 'i1'], [2, 'i2'], [3, 'i3']]);
  expect(loaded[0]).toMatchObject({ id: 0, url: 'https://s0.example', instances: [
    { instance: 'i0' }, { instance: 'i0-successor' },
  ] });
});

it('routes disjoint multi-character namespaces and preserves each partition across handover', async () => {
  const sourceNamespace = ROOM_CODE_ALPHABET.slice(0, 16);
  const otherNamespace = ROOM_CODE_ALPHABET.slice(16);
  const instances: ShardInstance[] = [
    { instance: 'a', url: 'https://a.example', partition: 'partition-a', namespace: sourceNamespace },
    { instance: 'b', url: 'https://b.example', partition: 'partition-a', namespace: sourceNamespace },
    { instance: 'c', url: 'https://c.example', partition: 'partition-b', namespace: otherNamespace },
    { instance: 'd', url: 'https://d.example', partition: 'partition-b', namespace: otherNamespace },
  ];
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ shards: [
    { id: 0, url: 'https://legacy.example', accepting: true, instances },
  ] }))));
  const request: RoomRequest = async (url) => {
    const instance = instances.find((candidate) => url.startsWith(candidate.url))!;
    const active = instance.instance === 'a' || instance.instance === 'c';
    return respond(200, { ok: true, shard: 0, version: 'test', accepting: true, rooms: 0,
      protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION,
      ready: active, state: active ? 'ready' : 'standby', instance: instance.instance,
      partition: instance.partition, generation: `${instance.instance}-g1` });
  };

  await expect(resolveRoomEndpoint(`A${sourceNamespace[0]}QQQQ`, { request })).resolves.toMatchObject({
    url: 'https://a.example', instance: 'a',
  });
  await expect(resolveRoomEndpoint(`A${otherNamespace[0]}QQQQ`, { request })).resolves.toMatchObject({
    url: 'https://c.example', instance: 'c',
  });
});

it('rejects malformed, non-inherited, and overlapping room-code charsets', async () => {
  const instance = (id: string, partition: string, namespace: string): ShardInstance => ({
    instance: id, partition, namespace, url: `https://${id}.example`,
  });
  const shards = [
    shard(0),
    ...[
      [instance('empty', 'empty', '')],
      [instance('duplicate', 'duplicate', `${ROOM_CODE_ALPHABET[0]}${ROOM_CODE_ALPHABET[0]}`)],
      [instance('oversized', 'oversized', ROOM_CODE_ALPHABET + ROOM_CODE_ALPHABET[0])],
      [instance('invalid', 'invalid', `${ROOM_CODE_ALPHABET[0]}!`)],
      [instance('inherit-a', 'inherit', ROOM_CODE_ALPHABET.slice(0, 2)),
        instance('inherit-b', 'inherit', ROOM_CODE_ALPHABET.slice(0, 3))],
      [instance('overlap-a', 'overlap-a', ROOM_CODE_ALPHABET.slice(0, 2)),
        instance('overlap-b', 'overlap-b', ROOM_CODE_ALPHABET.slice(1, 3))],
    ].map((instances, index) => ({
      id: index + 1, url: `https://s${index + 1}.example`, accepting: true, instances,
    })),
  ];
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ shards }))));

  await expect(loadShards()).resolves.toEqual([shard(0)]);
});

it('bounds a configured health pool even when a transport ignores AbortSignal', async () => {
  vi.useFakeTimers();
  const request = vi.fn<RoomRequest>(() => new Promise(() => {}));
  const grouped: Shard = { ...shard(0), instances: [
    { instance: 'a', url: 'https://a.example', partition: 'p', namespace: 'A' },
    { instance: 'c', url: 'https://c.example', partition: 'p', namespace: 'A' },
  ] };
  const pending = readyShardEndpoints(grouped, { request, timeoutMs: 100 });
  await vi.advanceTimersByTimeAsync(100);
  await expect(pending).resolves.toEqual([]);
  expect(request).toHaveBeenCalledTimes(2);
});

describe('ready endpoints for a listing', () => {
  const slot = (instance: string, override: Record<string, unknown> = {}) => respond(200, {
    ok: true, shard: 2, version: 'test', accepting: true, rooms: 0, ready: true, state: 'ready',
    instance, partition: 's2', generation: 'g1',
    protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION, ...override,
  });
  const paired: Shard = { id: 2, url: 'https://s2-a.example', accepting: true, instances: [
    { instance: 'a', url: 'https://s2-a.example', partition: 's2', namespace: ROOM_CODE_ALPHABET },
    { instance: 'b', url: 'https://s2-b.example', partition: 's2', namespace: ROOM_CODE_ALPHABET },
  ] };

  it('waits past the room-lookup cap for a far shard\'s first answer', async () => {
    vi.useFakeTimers();
    const request = vi.fn<RoomRequest>(() => new Promise((resolve) => { setTimeout(() => resolve(slot('a')), 1_200); }));
    const pending = readyShardEndpoints(paired, { request });
    await vi.advanceTimersByTimeAsync(1_200);
    await expect(pending).resolves.toMatchObject([{ url: 'https://s2-a.example', instance: 'a' }]);
  });

  it('asks only the mapped app while it is active', async () => {
    const request = vi.fn<RoomRequest>(async (url) => slot(url.includes('s2-a') ? 'a' : 'b'));
    await expect(readyShardEndpoints(paired, { request })).resolves.toMatchObject([{ instance: 'a' }]);
    expect(request.mock.calls.map(([url]) => url)).toEqual(['https://s2-a.example/health']);
  });

  it('falls back to the sibling when the mapped app is not active', async () => {
    const request = vi.fn<RoomRequest>(async (url) => url.includes('s2-a')
      ? slot('a', { ready: false, state: 'drained', accepting: false }) : slot('b'));
    await expect(readyShardEndpoints(paired, { request })).resolves.toMatchObject([{ url: 'https://s2-b.example', instance: 'b' }]);
    expect(request.mock.calls.map(([url]) => url)).toEqual(['https://s2-a.example/health', 'https://s2-b.example/health']);
  });

  it('falls back to the sibling when the mapped app is stopped', async () => {
    const request = vi.fn<RoomRequest>(async (url) => url.includes('s2-a') ? respond(403) : slot('b'));
    await expect(readyShardEndpoints(paired, { request })).resolves.toMatchObject([{ instance: 'b' }]);
  });
});

it('aborts a room lookup and rejects a late configured-instance health result', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ shards: [{
    id: 0, url: 'https://legacy.example', accepting: true, instances: [
      { instance: 'active', url: 'https://active.example', partition: 'p', namespace: 'B' },
    ],
  }] }))));
  let release!: (value: Awaited<ReturnType<RoomRequest>>) => void;
  const request: RoomRequest = () => new Promise((resolve) => { release = resolve; });
  const controller = new AbortController();
  const pending = resolveRoomEndpoint('ABQQQQ', { request, signal: controller.signal });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  controller.abort(new DOMException('Superseded', 'AbortError'));
  await expect(pending).rejects.toThrow('Superseded');
  release(respond(200, { ok: true, shard: 0, version: 'test', accepting: true, rooms: 0,
    protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION,
    ready: true, state: 'ready', instance: 'active', partition: 'p', generation: 'g1' }));
});

function shard(id: number, accepting = true): Shard {
  return { id, url: `https://s${id}.example`, accepting };
}

/**
 * Fisher-Yates swaps index i with floor(random * (i+1)), so a value just under 1 always
 * picks i itself and leaves the order untouched.
 */
const keepOrder = () => 0.999999;

function respond(status: number, body: unknown = {}): Awaited<ReturnType<RoomRequest>> {
  const responseBody = typeof body === 'object' && body !== null && !Array.isArray(body) &&
    'code' in body && typeof body.code === 'string' && !('shard' in body)
    ? { ...body, shard: shardOf(body.code) } : body;
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(responseBody) };
}

/** A current, accepting health reply for a probe URL; null for anything else. */
function health(url: string, override: Record<string, unknown> = {}): Awaited<ReturnType<RoomRequest>> | null {
  if (!url.endsWith('/health')) return null;
  const id = Number(/s(\d+)\.example/.exec(url)?.[1]);
  return respond(200, { ok: true, shard: id, version: 'test', accepting: true, rooms: 0,
    protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION, ...override });
}

describe('choosing a shard to host on', () => {
  it('prefers shards that are accepting', () => {
    const ordered = orderShards([shard(0, false), shard(1), shard(2, false), shard(3)], keepOrder);
    expect(ordered.map((entry) => entry.id)).toEqual([1, 3, 0, 2]);
  });

  it('still offers draining shards last, in case the map is stale', () => {
    const ordered = orderShards([shard(0, false)], keepOrder);
    expect(ordered.map((entry) => entry.id)).toEqual([0]);
  });

  it('spreads load rather than always picking the same shard', () => {
    const shards = [shard(0), shard(1), shard(2), shard(3)];
    const first = new Set<number>();
    for (let i = 0; i < 40; i++) {
      first.add(orderShards(shards)[0]?.id as number);
    }
    expect(first.size).toBeGreaterThan(1);
  });
});

describe('creating a room across shards', () => {
  const posts = (request: { mock: { calls: unknown[][] } }): string[] =>
    request.mock.calls.map(([url]) => url as string).filter((url) => !url.endsWith('/health'));

  it('sends public visibility only when selected and rejects a mismatched code owner', async () => {
    const request = vi.fn<RoomRequest>(async (url) => health(url) ?? respond(201, { code: 'BQQQQQ' }));
    expect(await createRoom({ visibility: 'public', shards: [shard(0), shard(1)], request, random: keepOrder, now: () => 0 })).toBe('BQQQQQ');
    expect(posts(request)).toEqual(['https://s0.example/rooms?visibility=public', 'https://s1.example/rooms?visibility=public']);
  });

  it.each([2, 3, 4, 5, 6])('requires the server to acknowledge an explicitly requested %i-seat limit', async (playerLimit) => {
    const request = vi.fn<RoomRequest>(async () => respond(201, { code: 'AQQQQQ', maxPlayers: playerLimit }));
    expect(await createRoom({ visibility: 'public', playerLimit, shards: [shard(0)], request })).toBe('AQQQQQ');
    expect(posts(request)).toEqual([`https://s0.example/rooms?visibility=public&playerLimit=${playerLimit}`]);
  });

  it.each([undefined, 6])('refuses an ignored two-seat request (acknowledgement=%s)', async (maxPlayers) => {
    const request = vi.fn<RoomRequest>(async () => respond(201, { code: 'AQQQQQ', maxPlayers }));
    await expect(createRoom({ playerLimit: 2, shards: [shard(0)], request })).rejects.toThrow();
    expect(posts(request)).toHaveLength(1);
  });

  it.each([1, 7, 2.5, NaN])('rejects an invalid creation limit before sending requests: %s', async (playerLimit) => {
    const request = vi.fn<RoomRequest>();
    await expect(createRoom({ playerLimit, shards: [shard(0)], request })).rejects.toThrow('Invalid room player limit.');
    expect(request).not.toHaveBeenCalled();
  });

  it('does not complete or fail over after its owning screen cancels creation', async () => {
    const controller = new AbortController();
    const request = vi.fn<RoomRequest>(async (url) => {
      const probe = health(url);
      if (probe) return probe;
      controller.abort();
      return respond(201, { code: 'AQQQQQ' });
    });
    await expect(createRoom({ signal: controller.signal, shards: [shard(0), shard(1)], request, random: keepOrder, now: () => 0 })).rejects.toThrow();
    expect(posts(request)).toHaveLength(1);
  });

  it('uses a lone shard without measuring it first', async () => {
    const tried: string[] = [];
    const request: RoomRequest = async (url) => {
      tried.push(url);
      return respond(201, { code: 'BQQQQQ' });
    };

    const code = await createRoom({ shards: [shard(1)], request, random: keepOrder });
    expect(code).toBe('BQQQQQ');
    expect(tried).toEqual(['https://s1.example/rooms']);
  });

  it('skips a shard whose health says it is draining', async () => {
    const request = vi.fn<RoomRequest>(async (url) =>
      health(url, { accepting: !url.includes('s0') }) ?? respond(201, { code: 'BQQQQQ' }));

    expect(await createRoom({ shards: [shard(0), shard(1)], request, random: keepOrder, now: () => 0 })).toBe('BQQQQQ');
    expect(posts(request)).toEqual(['https://s1.example/rooms']);
  });

  it('lands on the next shard when a healthy one turns the room down', async () => {
    const request = vi.fn<RoomRequest>(async (url) =>
      health(url) ?? (url.includes('s0') ? respond(503) : respond(201, { code: 'BQQQQQ' })));

    expect(await createRoom({ shards: [shard(0), shard(1)], request, random: keepOrder, now: () => 0 })).toBe('BQQQQQ');
    expect(posts(request)).toHaveLength(2);
  });

  it('skips a shard that cannot be reached at all', async () => {
    const request: RoomRequest = async (url) => {
      if (url.includes('s0')) throw new Error('network down');
      return health(url) ?? respond(201, { code: 'BQQQQQ' });
    };

    await expect(
      createRoom({ shards: [shard(0), shard(1)], request, random: keepOrder, now: () => 0 }),
    ).resolves.toBe('BQQQQQ');
  });

  it('reads a ?shard override only for a mapped-range integer id', () => {
    expect(pinnedShard('?shard=2')).toBe(2);
    expect(pinnedShard('?e2e=1&shard=0')).toBe(0);
    expect(pinnedShard('?shard=31')).toBe(31);
    for (const search of ['', '?shard=', '?shard=32', '?shard=-1', '?shard=1.5', '?shard=s1', '?shard=001']) {
      expect(pinnedShard(search)).toBeNull();
    }
  });

  it('hosts a pinned room on that shard alone, without measuring or failing over', async () => {
    const request = vi.fn<RoomRequest>(async () => respond(201, { code: 'CQQQQQ' }));
    expect(await createRoom({ shard: 2, shards: [shard(0), shard(1), shard(2)], request })).toBe('CQQQQQ');
    expect(request.mock.calls.map(([url]) => url)).toEqual(['https://s2.example/rooms']);

    const refusing = vi.fn<RoomRequest>(async () => respond(503));
    await expect(createRoom({ shard: 1, shards: [shard(0), shard(1, false)], request: refusing }))
      .rejects.toThrow('Shard 1 did not create a room.');
    expect(refusing.mock.calls.map(([url]) => url)).toEqual(['https://s1.example/rooms']);

    const unused = vi.fn<RoomRequest>();
    await expect(createRoom({ shard: 3, shards: [shard(0), shard(1)], request: unused }))
      .rejects.toThrow('Shard 3 is not in the shard map.');
    expect(unused).not.toHaveBeenCalled();
  });

  it('reports being busy when every shard is draining', async () => {
    const request: RoomRequest = async () => respond(503);

    await expect(
      createRoom({ shards: [shard(0, false), shard(1, false)], request }),
    ).rejects.toThrow(/busy/i);
  });

  it('reports being busy when every shard reports it is draining', async () => {
    const request = vi.fn<RoomRequest>(async (url) => health(url, { accepting: false }) ?? respond(201, { code: 'AQQQQQ' }));

    await expect(createRoom({ shards: [shard(0), shard(1)], request, now: () => 0 })).rejects.toThrow(/busy/i);
    expect(posts(request)).toEqual([]);
  });

  it('reports being unreachable when nothing answers', async () => {
    const request: RoomRequest = async () => {
      throw new Error('network down');
    };

    await expect(createRoom({ shards: [shard(0), shard(1)], request })).rejects.toThrow(
      /could not reach/i,
    );
  });

  it('treats a malformed reply as a failed shard rather than crashing', async () => {
    const request: RoomRequest = async (url) =>
      health(url) ?? (url.includes('s0') ? respond(201, { nope: true }) : respond(201, { code: 'BQQQQQ' }));

    await expect(
      createRoom({ shards: [shard(0), shard(1)], request, random: keepOrder, now: () => 0 }),
    ).resolves.toBe('BQQQQQ');
  });
});

describe('hosting on the nearest shard', () => {
  const codes = ['AQQQQQ', 'BQQQQQ', 'CQQQQQ'];

  /** Health answers after each shard's delay; room creation answers at once with that shard's code. */
  function regions(delays: Record<number, number | null>, reply: (id: number) => Record<string, unknown> = () => ({})) {
    return vi.fn<RoomRequest>((url, init) => {
      const id = Number(/s(\d+)\.example/.exec(url)?.[1]);
      if (!url.endsWith('/health')) return Promise.resolve(respond(201, { code: codes[id] }));
      const delay = delays[id];
      return new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        if (delay !== null && delay !== undefined) setTimeout(() => resolve(health(url, reply(id))!), delay);
      });
    });
  }

  async function host(shards: Shard[], request: RoomRequest, random: () => number = keepOrder): Promise<string> {
    vi.useFakeTimers();
    const pending = createRoom({ shards, request, random, now: () => Date.now() });
    pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    return pending;
  }

  it.each([
    [[shard(0), shard(1), shard(2)]],
    [[shard(2), shard(0), shard(1)]],
  ])('picks the fastest healthy shard whatever the map order', async (shards) => {
    const request = regions({ 0: 300, 1: 40, 2: 120 });
    expect(await host(shards, request)).toBe('BQQQQQ');
    expect(request.mock.calls.filter(([url]) => !url.endsWith('/health'))).toHaveLength(1);
  });

  it.each([[0, 'AQQQQQ'], [1, 'BQQQQQ'], [2, 'CQQQQQ']])('picks shard %i when it is the nearest', async (nearest, code) => {
    const delays = { 0: 250, 1: 250, 2: 250, [nearest]: 30 };
    expect(await host([shard(0), shard(1), shard(2)], regions(delays))).toBe(code);
  });

  it('measures every shard at once within one shared window', async () => {
    const request = regions({ 0: 400, 1: 400, 2: 400 });
    vi.useFakeTimers();
    const pending = createRoom({ shards: [shard(0), shard(1), shard(2)], request, random: keepOrder, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls.map(([url]) => url)).toEqual(
      ['https://s0.example/health', 'https://s1.example/health', 'https://s2.example/health']);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(pending).resolves.toBe('AQQQQQ');
  });

  it('does not let a shard that never answers hold up or spoil the others', async () => {
    const request = regions({ 0: 80, 1: 50, 2: null });
    expect(await host([shard(0), shard(1), shard(2)], request)).toBe('BQQQQQ');
  });

  it.each([
    [[0, 1, 2, 3, 4]],
    [[4, 3, 2, 1, 0]],
  ])('measures a fast shard beyond the first four before slow shards take repeat samples (order %j)', async (order) => {
    const delays: Record<number, number> = { 0: 1_100, 1: 1_100, 2: 1_100, 3: 1_100, 4: 20 };
    const request = vi.fn<RoomRequest>((url, init) => {
      const id = Number(/s(\d+)\.example/.exec(url)?.[1]);
      if (!url.endsWith('/health')) return Promise.resolve(respond(201, { code: `${'ABCDE'[id]}QQQQQ` }));
      return new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        setTimeout(() => resolve(health(url)!), delays[id]);
      });
    });
    vi.useFakeTimers();
    const pending = createRoom({ shards: order.map((id) => shard(id)), request, random: keepOrder, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toBe('EQQQQQ');
    expect(request.mock.calls.filter(([url]) => url === 'https://s4.example/health').length).toBeGreaterThan(0);
  });

  it('still measures a fast fifth shard when the first four never answer, never exceeding four requests at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const request = vi.fn<RoomRequest>((url, init) => {
      const id = Number(/s(\d+)\.example/.exec(url)?.[1]);
      if (!url.endsWith('/health')) return Promise.resolve(respond(201, { code: `${'ABCDE'[id]}QQQQQ` }));
      peak = Math.max(peak, ++inFlight);
      return new Promise<Awaited<ReturnType<RoomRequest>>>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        if (id === 4) setTimeout(() => resolve(health(url)!), 20);
      }).finally(() => { inFlight--; });
    });
    vi.useFakeTimers();
    const pending = createRoom({ shards: [0, 1, 2, 3, 4].map((id) => shard(id)), request, random: keepOrder, now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(3_100);
    await expect(pending).resolves.toBe('EQQQQQ');
    expect(peak).toBeLessThanOrEqual(4);
    expect(request.mock.calls.filter(([url]) => url === 'https://s4.example/health').length).toBeGreaterThan(0);
  });

  it('caps a room request at three seconds even when it is the only candidate left', async () => {
    const request = vi.fn<RoomRequest>((url, init) => {
      const probe = health(url, { accepting: !url.includes('s1') });
      if (probe) return Promise.resolve(probe);
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });
    vi.useFakeTimers();
    let settled = false;
    const pending = createRoom({ shards: [shard(0), shard(1)], request, random: keepOrder, now: () => 0 });
    const rejected = expect(pending).rejects.toThrow(/could not reach/i);
    pending.catch(() => undefined).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(2_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBe(true);
    await rejected;
    expect(request.mock.calls.filter(([url]) => !url.endsWith('/health'))).toEqual([['https://s0.example/rooms', expect.anything()]]);
  });

  it('measures again after a shard answers a room request with an error or a malformed reply', async () => {
    const s0 = [respond(500), respond(201, { code: 'nope' })];
    const request = vi.fn<RoomRequest>(async (url) =>
      health(url) ?? (url.includes('s0') ? s0.shift() ?? respond(201, { code: 'AQQQQQ' }) : respond(201, { code: 'BQQQQQ' })));
    const probes = () => request.mock.calls.filter(([url]) => url.endsWith('/health')).length;
    const shards = [shard(0), shard(1)];
    let seen = 0;
    for (const expected of ['BQQQQQ', 'BQQQQQ', 'AQQQQQ']) {
      expect(await createRoom({ shards, request, random: keepOrder, now: () => 0 })).toBe(expected);
      expect(probes()).toBeGreaterThan(seen);
      seen = probes();
    }
  });

  it('retries a failed probe once and keeps sampling', async () => {
    let failed = false;
    const inner = regions({ 0: 200, 1: 30 });
    const request = vi.fn<RoomRequest>((url, init) => {
      if (url === 'https://s1.example/health' && !failed) {
        failed = true;
        return Promise.reject(new Error('reset'));
      }
      return inner(url, init);
    });
    expect(await host([shard(0), shard(1)], request)).toBe('BQQQQQ');
    expect(request.mock.calls.filter(([url]) => url === 'https://s1.example/health')).toHaveLength(4);
  });

  it('never retries more than once per shard', async () => {
    const request = vi.fn<RoomRequest>(async (url) => {
      if (url.includes('s1')) throw new Error('down');
      return health(url) ?? respond(201, { code: 'AQQQQQ' });
    });
    expect(await host([shard(0), shard(1)], request)).toBe('AQQQQQ');
    expect(request.mock.calls.filter(([url]) => url === 'https://s1.example/health')).toHaveLength(2);
  });

  it('refuses a shard that reports another identity or protocol, without retrying it', async () => {
    const request = regions({ 0: 10, 1: 20, 2: 90 }, (id) =>
      id === 0 ? { protocolVersion: NETWORK_PROTOCOL_VERSION + 1,
        minProtocolVersion: NETWORK_PROTOCOL_VERSION + 1 } : id === 1 ? { shard: 9 } : {});
    expect(await host([shard(0), shard(1), shard(2)], request)).toBe('CQQQQQ');
    expect(request.mock.calls.filter(([url]) => url === 'https://s0.example/health')).toHaveLength(1);
    expect(request.mock.calls.filter(([url]) => url.endsWith('/rooms'))).toHaveLength(1);
  });

  it('probes a shard whose protocol range includes this client', async () => {
    const request = regions({ 0: 10, 1: 20 }, (id) => id === 0
      ? { protocolVersion: NETWORK_PROTOCOL_VERSION + 1, minProtocolVersion: NETWORK_PROTOCOL_VERSION }
      : {});
    expect(await host([shard(0), shard(1)], request)).toBe('AQQQQQ');
    expect(request.mock.calls.filter(([url]) => url === 'https://s0.example/health')).toHaveLength(3);
  });

  it('refuses a newer-only protocol range and falls back to a compatible shard', async () => {
    const request = regions({ 0: 10, 1: 20 }, (id) => id === 0
      ? { protocolVersion: NETWORK_PROTOCOL_VERSION + 1, minProtocolVersion: NETWORK_PROTOCOL_VERSION + 1 }
      : {});
    expect(await host([shard(0), shard(1)], request)).toBe('BQQQQQ');
    expect(request.mock.calls.filter(([url]) => url === 'https://s0.example/health')).toHaveLength(1);
  });

  it('shares the load between shards that are about equally near', async () => {
    const delays = { 0: 50, 1: 60, 2: 200 };
    expect(await host([shard(0), shard(1), shard(2)], regions(delays), keepOrder)).toBe('AQQQQQ');
    vi.useRealTimers();
    setConnectivity('offline', '');
    setConnectivity('online', 'AdaGuest');
    expect(await host([shard(0), shard(1), shard(2)], regions(delays), () => 0)).toBe('BQQQQQ');
  });

  it('reuses a recent measurement instead of probing again', async () => {
    const request = regions({ 0: 90, 1: 20 });
    expect(await host([shard(0), shard(1)], request)).toBe('BQQQQQ');
    const probes = request.mock.calls.filter(([url]) => url.endsWith('/health')).length;
    expect(await host([shard(0), shard(1)], request)).toBe('BQQQQQ');
    expect(request.mock.calls.filter(([url]) => url.endsWith('/health'))).toHaveLength(probes);
  });

  it('lets shared services try the measured nearest shard first, without measuring themselves', async () => {
    const shards = [shard(0), shard(1), shard(2)];
    const permission = onlinePermission()!;
    expect(preferredShards(shards, permission, keepOrder).map((entry) => entry.id)).toEqual([0, 1, 2]);
    await host(shards, regions({ 0: 250, 1: 250, 2: 20 }));
    expect(preferredShards(shards, permission, keepOrder)[0]?.id).toBe(2);
    expect(preferredShards(shards, permission, keepOrder)).toHaveLength(3);
  });

  it('retains one measured physical endpoint per logical shard for shared HTTP job affinity', async () => {
    const instances: Shard[] = [{ id: 0, url: 'https://primary.example', accepting: true, instances: [
      { instance: 'primary', url: 'https://primary.example', partition: 'p0', namespace: 'A' },
      { instance: 'successor', url: 'https://successor.example', partition: 'p0', namespace: 'A' },
    ] }];
    const request: RoomRequest = async (url) => respond(200, {
      ok: true, shard: 0, version: 'test', accepting: true, rooms: 0,
      protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION,
      ready: true, state: 'ready', instance: url.includes('successor') ? 'successor' : 'primary',
      partition: 'p0', generation: url.includes('successor') ? 'generation-2' : 'generation-1',
    });
    await createRoom({ shards: instances, request: vi.fn<RoomRequest>(async (url) =>
      url.endsWith('/rooms') ? respond(201, { code: 'AQQQQQ' }) : request(url)), random: keepOrder, now: () => Date.now() });

    const preferred = preferredShards(instances, onlinePermission()!, keepOrder);
    const retryOrder = preferredShards(instances, onlinePermission()!, keepOrder);
    expect(preferred).toHaveLength(1);
    expect(['https://primary.example', 'https://successor.example']).toContain(preferred[0]?.url);
    expect(retryOrder[0]?.url).toBe(preferred[0]?.url);
    expect(preferred[0]).toMatchObject({ id: 0, instances: instances[0]!.instances });
  });

  it('abandons measurement when Online is switched off', async () => {
    const request = regions({ 0: 500, 1: 500 });
    vi.useFakeTimers();
    const pending = createRoom({ shards: [shard(0), shard(1)], request, now: () => Date.now() });
    const rejected = expect(pending).rejects.toThrow('Offline');
    await vi.advanceTimersByTimeAsync(100);
    setConnectivity('offline', 'Ada');
    await vi.advanceTimersByTimeAsync(3_000);
    await rejected;
    expect(request.mock.calls.filter(([url]) => url.endsWith('/rooms'))).toHaveLength(0);
  });

  it('judges an A/B shard by its warm round trips, not the first request that opens the connection', async () => {
    const paired = (id: number): Shard => ({ id, url: `https://s${id}-a.example`, accepting: true,
      instances: ['a', 'b'].map((slot) => ({ instance: slot, url: `https://s${id}-${slot}.example`, partition: `s${id}`, namespace: ROOM_CODE_ALPHABET })) });
    // Measured live: the near shard's first answer took 214ms, then about 30ms; the far one stayed near 100ms.
    const delays: Record<string, number[]> = { 's0-a': [214, 32, 27], 's1-a': [105, 103, 100] };
    const request = vi.fn<RoomRequest>((url, init) => {
      const [, id, slot] = /s(\d+)-([ab])\.example/.exec(url) ?? [];
      if (url.endsWith('/rooms')) return Promise.resolve(respond(201, { code: `${'AB'[Number(id)]}QQQQQ` }));
      if (slot === 'b') return Promise.resolve(respond(403));
      return new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        setTimeout(() => resolve(respond(200, { ok: true, shard: Number(id), version: 'test', accepting: true, rooms: 0,
          protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION,
          ready: true, state: 'ready', instance: 'a', partition: `s${id}`, generation: 'g1' })),
        delays[`s${id}-a`]!.shift() ?? 30);
      });
    });
    expect(await host([paired(0), paired(1)], request)).toBe('AQQQQQ');
    expect(request.mock.calls.filter(([url]) => url === 'https://s0-a.example/health')).toHaveLength(3);
    expect(request.mock.calls.filter(([url]) => url === 'https://s0-b.example/health')).toHaveLength(1);
  });
});

describe('finding the shard behind a room code', () => {
  it('keeps the last good map when a refresh fails, so other shards stay reachable', async () => {
    vi.useFakeTimers();
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ shards: [shard(0), shard(1), shard(2)] })))
      .mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', request);
    expect(await shardUrlFor('CQQQQQ')).toBe('https://s2.example');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await shardUrlFor('CQQQQQ')).toBe('https://s2.example');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('re-reads the map once for a shard it has not heard of, then stops asking', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ shards: [shard(0)] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ shards: [shard(0), shard(2)] })));
    vi.stubGlobal('fetch', request);
    expect(await shardUrlFor('CQQQQQ')).toBe('https://s2.example');
    expect(await shardUrlFor('DQQQQQ')).toBeNull();
    expect(await shardUrlFor('DQQQQQ')).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });

  function physicalMap() {
    return { shards: [{ id: 0, url: 'https://legacy.example', accepting: true, instances: [
      { instance: 'instance-a', url: 'https://a.example', partition: 'partition-a', namespace: 'B' },
      { instance: 'instance-b', url: 'https://b.example', partition: 'partition-a', namespace: 'B' },
    ] }] };
  }

  function instanceHealth(url: string, state: 'ready' | 'standby' = 'ready') {
    const instance = url.includes('a.example') ? 'instance-a' : 'instance-b';
    const partition = 'partition-a';
    return respond(200, { ok: true, shard: 0, version: 'test', accepting: true, rooms: 0,
      protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION,
      ready: state === 'ready', state, instance, partition, generation: `${instance}-g1` });
  }

  it('routes fresh joins only to the configured namespace after checking active health', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(physicalMap()))));
    const request = vi.fn<RoomRequest>(async (url) => url.endsWith('/health')
      ? instanceHealth(url, url.includes('b.example') ? 'standby' : 'ready')
      : respond(200));

    await expect(resolveRoomEndpoint('ABQQQQ', { request })).resolves.toMatchObject({
      shard: 0, url: 'https://a.example', instance: 'instance-a', generation: 'instance-a-g1',
    });
    expect(request.mock.calls.map(([url]) => url)).toEqual(['https://a.example/health', 'https://b.example/health']);
    expect(request.mock.calls.every(([url]) => !String(url).includes('/rooms/resume-status'))).toBe(true);
  });

  it.each([
    ['guest', undefined, 'omit'],
    ['account', 'signed-session-marker', 'include'],
  ] as const)('probes protected membership ownership for %s using the expected credential mode', async (_kind, accountSessionId, credentials) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(physicalMap()))));
    const request = vi.fn<RoomRequest>(async (url) => {
      if (url.endsWith('/health')) return instanceHealth(url);
      return respond(200, { status: url.startsWith('https://a.') ? 'unavailable' : 'ready',
        instance: 'instance-b', generation: 'instance-b-g1' });
    });
    const recovery = { resumeToken: 'secret-resume', resumeMatchId: 'match-1', resumeGeneration: 3,
      rejoin: true, ...(accountSessionId ? { accountSessionId } : {}) };

    await expect(resolveRoomEndpoint('ABQQQQ', { request, recovery })).resolves.toMatchObject({
      url: 'https://b.example', instance: 'instance-b', generation: 'instance-b-g1',
    });
    const probes = request.mock.calls.filter(([url]) => String(url).endsWith('/rooms/resume-status'));
    expect(probes).toHaveLength(2);
    for (const [url, init] of probes) {
      expect(String(url)).not.toContain('secret-resume');
      expect(init).toMatchObject({ method: 'POST', credentials, signal: expect.any(AbortSignal) });
      expect(JSON.parse(String(init?.body))).toMatchObject({ code: 'ABQQQQ', resumeToken: 'secret-resume',
        resumeMatchId: 'match-1', resumeGeneration: 3, rejoin: true,
        ...(accountSessionId ? { accountSessionId } : {}) });
      if (accountSessionId) expect(init?.headers).toMatchObject({ 'X-Neonfall-Session': accountSessionId });
      else expect(init?.headers).not.toHaveProperty('X-Neonfall-Session');
    }
  });

  it('fails closed when protected status reports two distinct membership owners', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(physicalMap()))));
    const request: RoomRequest = async (url) => url.endsWith('/health') ? instanceHealth(url)
      : respond(200, { status: 'ready', instance: url.startsWith('https://a.') ? 'instance-a' : 'instance-b',
        generation: url.startsWith('https://a.') ? 'instance-a-g1' : 'instance-b-g1' });
    await expect(resolveRoomEndpoint('ABQQQQ', { request, recovery: { resumeToken: 'secret' } }))
      .rejects.toThrow('Conflicting room membership owners.');
  });

  it('leaves legacy single-URL room routing untouched', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ shards: [shard(0)] }))));
    const request = vi.fn<RoomRequest>();
    await expect(resolveRoomEndpoint('ABQQQQ', { request })).resolves.toEqual({ shard: 0, url: 'https://s0.example' });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('choosing the sign-in app at runtime', () => {
  const pair = (id: number, active: 'a' | 'b') => ({
    id, url: `https://s${id}-${active}.example`, accepting: true,
    instances: ['a', 'b'].map((slot) => ({ instance: slot, url: `https://s${id}-${slot}.example`, partition: `s${id}`, namespace: ROOM_CODE_ALPHABET })),
  });

  it('follows the sign-in shard to whichever slot the map routes to now', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ shards: [pair(0, 'b'), pair(1, 'a')] }))));
    await expect(authServerUrl('https://s0-a.example')).resolves.toBe('https://s0-b.example');
    await expect(authServerUrl('https://s0-b.example')).resolves.toBe('https://s0-b.example');
    await expect(authServerUrl('https://s1-b.example')).resolves.toBe('https://s1-a.example');
  });

  it('keeps the configured server for a map without it or without slots', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ shards: [shard(0)] }))));
    await expect(authServerUrl('https://s0.example')).resolves.toBe('https://s0.example');
    await expect(authServerUrl('http://localhost:8787')).resolves.toBe('http://localhost:8787');
  });

  it('never reads the map while offline', async () => {
    setConnectivity('offline', 'Ada');
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    await expect(authServerUrl('https://s0-a.example')).rejects.toThrow('Offline');
    expect(request).not.toHaveBeenCalled();
  });
});

describe('reading the server build stamp', () => {
  it('reports the version a shard is running', async () => {
    const request: RoomRequest = async (url) => {
      expect(url).toBe('https://s0.example/health');
      return respond(200, { ok: true, shard: 0, version: '640edc3', accepting: true, rooms: 0,
        protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION });
    };

    await expect(
      fetchServerVersion({ shards: [shard(0)], request, random: keepOrder, includeProtocolRange: true }),
    ).resolves.toEqual({ version: '640edc3', minProtocolVersion: NETWORK_PROTOCOL_VERSION,
      protocolVersion: NETWORK_PROTOCOL_VERSION });
  });

  it('falls through to a shard that is reachable', async () => {
    const request: RoomRequest = async (url) => {
      if (url.includes('s0')) throw new Error('unreachable');
      return respond(200, { ok: true, shard: 1, version: '640edc3', accepting: true, rooms: 0,
        protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION });
    };

    await expect(
      fetchServerVersion({ shards: [shard(0), shard(1)], request, random: keepOrder, includeProtocolRange: true }),
    ).resolves.toEqual({ version: '640edc3', minProtocolVersion: NETWORK_PROTOCOL_VERSION,
      protocolVersion: NETWORK_PROTOCOL_VERSION });
  });

  it('reports nothing when a server answers without a version', async () => {
    const request: RoomRequest = async () => respond(200, { ok: true });

    await expect(
      fetchServerVersion({ shards: [shard(0)], request, random: keepOrder }),
    ).resolves.toBeNull();
  });

  it('reports nothing when no shard can be reached', async () => {
    const request: RoomRequest = async () => {
      throw new Error('offline');
    };

    await expect(
      fetchServerVersion({ shards: [shard(0), shard(1)], request, random: keepOrder }),
    ).resolves.toBeNull();
  });

  const slots = (id: number, active: 'a' | 'b'): Shard => ({
    id, url: `https://s${id}-${active}.example`, accepting: true,
    instances: ['a', 'b'].map((slot) => ({ instance: slot, url: `https://s${id}-${slot}.example`, partition: `s${id}`, namespace: ROOM_CODE_ALPHABET })),
  });
  const slotHealth = (url: string, version: string, override: Record<string, unknown> = {}) => respond(200, {
    ok: true, shard: 0, version, accepting: true, rooms: 0, ready: true, state: 'ready',
    instance: /-([ab])\./.exec(url)![1], partition: 's0',
    protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION, ...override,
  });

  it('still reports a slot whose protocol range excludes this page, which is what makes it stale', async () => {
    const request: RoomRequest = async (url) => slotHealth(url, 'newbuild',
      { minProtocolVersion: NETWORK_PROTOCOL_VERSION + 1, protocolVersion: NETWORK_PROTOCOL_VERSION + 1 });

    await expect(fetchServerVersion({ shards: [slots(0, 'a')], request, random: keepOrder, includeProtocolRange: true }))
      .resolves.toEqual({ version: 'newbuild', minProtocolVersion: NETWORK_PROTOCOL_VERSION + 1,
        protocolVersion: NETWORK_PROTOCOL_VERSION + 1 });
  });

  it('skips a standby slot for the one serving players', async () => {
    const request: RoomRequest = async (url) => url.includes('s0-a')
      ? slotHealth(url, 'oldbuild', { ready: false, state: 'standby' })
      : slotHealth(url, 'newbuild');

    await expect(fetchServerVersion({ shards: [slots(0, 'a')], request, random: keepOrder })).resolves.toBe('newbuild');
  });

  it('waits for a reply slower than a placement probe, as on a phone just woken up', async () => {
    const request: RoomRequest = (url) => new Promise((resolve) => setTimeout(() => resolve(slotHealth(url, 'newbuild')), 900));

    await expect(fetchServerVersion({ shards: [slots(0, 'b')], request, random: keepOrder })).resolves.toBe('newbuild');
  });
});

describe('inspecting every shard slot for the status page', () => {
  const slots = (id: number): ShardInstance[] => ['a', 'b'].map((instance) => ({
    instance, url: `https://s${id}-${instance}.example`, partition: `s${id}`, namespace: ROOM_CODE_ALPHABET,
  }));
  const map = () => ({ shards: [
    { id: 0, url: 'https://s0-a.example', accepting: true, instances: slots(0) },
    { id: 1, url: 'https://s1-b.example', accepting: false, instances: slots(1) },
    shard(2),
  ] });
  const reply = (url: string, override: Record<string, unknown> = {}) => {
    const [, id, instance] = /s(\d+)(?:-([ab]))?\.example/.exec(url)!;
    return respond(200, { ok: true, shard: Number(id), version: 'abc1234', accepting: true, rooms: 2,
      protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION,
      ...(instance ? { instance, partition: `s${id}`, generation: `abc1234.${instance}` } : {}), ...override });
  };

  it('probes both slots of every shard and labels the one the map routes to', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(map()))));
    const request = vi.fn<RoomRequest>(async (url) => {
      if (url.startsWith('https://s0-b') || url.startsWith('https://s1-a')) throw new TypeError('Failed to fetch');
      if (url.startsWith('https://s1-b')) return reply(url, { accepting: false, ready: false, state: 'drained',
        successor: { instance: 'a', generation: 'next.1' } });
      return reply(url, { ready: true, state: 'ready', uptimeSeconds: 2 * 86_400 + 60 });
    });

    const report = await inspectShardInstances({ request });

    expect(report.shards.map(({ id, accepting, slots: entries }) => [id, accepting, entries.map((slot) => [
      slot.instance, slot.mapped, slot.reachable, slot.active, slot.state ?? null,
    ])])).toEqual([
      [0, true, [['a', true, true, true, 'ready'], ['b', false, false, false, null]]],
      [1, false, [['a', false, false, false, null], ['b', true, true, false, 'drained']]],
      [2, true, [[null, true, true, true, 'ready']]],
    ]);
    expect(report.shards[0]!.slots[0]).toMatchObject({ version: 'abc1234', rooms: 2, generation: 'abc1234.a', compatible: true,
      uptimeSeconds: 2 * 86_400 + 60 });
    expect(report.shards[1]!.slots[1]).not.toHaveProperty('uptimeSeconds');
    expect(report.shards[1]!.slots[1]!.successor).toEqual({ instance: 'a', generation: 'next.1' });
    expect(report.shards[0]!.slots[1]!.rtt).toBeNull();
    // Three samples for each reachable slot, one failed attempt for each unreachable one.
    expect(request).toHaveBeenCalledTimes(3 * 3 + 2);
  });

  it('reports the median of its samples as the ping', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ shards: [shard(0)] }))));
    const elapsed = [80, 20, 30];
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const request: RoomRequest = async (url) => { clock += elapsed.shift()!; return reply(url); };

    const report = await inspectShardInstances({ request });

    expect(report.shards[0]!.slots[0]!.rtt).toBe(30);
    vi.restoreAllMocks();
  });

  it('marks a slot unreachable when its health request times out', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ shards: [shard(0)] }))));
    const pending = inspectShardInstances({ request: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(5_000);
    const report = await pending;
    expect(report.shards[0]!.slots[0]).toMatchObject({ reachable: false, active: false, rtt: null });
  });

  it('flags a slot whose protocol range excludes this page', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ shards: [shard(0)] }))));
    const request: RoomRequest = async (url) => reply(url, {
      protocolVersion: NETWORK_PROTOCOL_VERSION + 2, minProtocolVersion: NETWORK_PROTOCOL_VERSION + 1,
    });
    const report = await inspectShardInstances({ request });
    expect(report.shards[0]!.slots[0]).toMatchObject({ reachable: true, compatible: false, active: false });
  });

  it('stops when aborted and never probes while offline', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(map()))));
    const controller = new AbortController();
    const request = vi.fn<RoomRequest>(() => new Promise(() => {}));
    const pending = inspectShardInstances({ request, signal: controller.signal });
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    controller.abort(new DOMException('Left', 'AbortError'));
    await expect(pending).rejects.toThrow('Left');

    setConnectivity('offline', 'Ada');
    const offline = vi.fn<RoomRequest>();
    await expect(inspectShardInstances({ request: offline })).rejects.toThrow('Offline');
    expect(offline).not.toHaveBeenCalled();
  });
});
