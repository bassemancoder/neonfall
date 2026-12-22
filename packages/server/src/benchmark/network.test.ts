import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomInt, randomUUID } from 'node:crypto';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { TournamentCatalog } from '@neonfall/contract/types';
import { MIN_NETWORK_PROTOCOL_VERSION, NETWORK_PROTOCOL_VERSION } from '@neonfall/core/net';
import { createRouter } from '../http/router';
import { RoomRegistry } from '../rooms/RoomRegistry';
import { SocketServer } from '../net/SocketServer';
import { Leaderboard } from '../scores/Leaderboard';
import { MemoryScoreStore } from '../scores/store/ScoreStore';
import { VerificationQueue } from '../scores/verify';
import { NO_COUNTRIES } from '../scores/geo';
import { RateLimiter } from '../rateLimit';
import { finishThroughPort } from '../rooms/testHelpers';
import { Coordination } from './coordination';
import { assertHealth, assertTournamentWindow, runNetworkBenchmark } from './network';
import { parseNetworkOptions, validateNetworkOptions } from './networkOptions';

const localArgs = ['--target=http://127.0.0.1:55321', '--origin=http://127.0.0.1:55322'];

async function networkHarness(maxConnectionsPerIp = 16) {
  const registry = new RoomRegistry({ shardId: 0, randomInt, token: randomUUID, now: Date.now });
  const created = vi.spyOn(registry, 'create');
  const rooms = () => created.mock.results.filter((result) => result.type === 'return').map((result) => result.value);
  const store = new MemoryScoreStore();
  const writes = vi.spyOn(store, 'put');
  const leaderboard = new Leaderboard({ store, queue: new VerificationQueue(4), now: Date.now, cacheMs: 0, budgetMs: 1_000 });
  const limiter = () => new RateLimiter({ capacity: 20, refillMs: 1_000, now: Date.now });
  const handler = createRouter({ registry, leaderboard, countries: NO_COUNTRIES, submissions: limiter(),
    reads: limiter(), roomCreations: limiter(), shardId: 0, version: 'network-test', accepting: true, allowedOrigins: [] });
  const requests: { path: string; method: string; authenticated: boolean }[] = [];
  const state = { catalog: { serverNow: Date.now(), tournaments: [] } as TournamentCatalog, rejectCreation: false, rejectSecond: false };
  const server = createServer((request, response) => {
    requests.push({ path: request.url ?? '', method: request.method ?? '', authenticated: !!request.headers.cookie || !!request.headers['x-neonfall-session'] });
    if (request.url === '/tournaments') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(state.catalog));
    } else if (state.rejectCreation && request.method === 'POST') {
      response.writeHead(429); response.end('{}');
    } else handler(request, response);
  });
  const verifyAccount = vi.fn();
  const sockets = new SocketServer(server, { allowedOrigins: [], trustProxy: false, now: Date.now,
    limits: { maxConnectionsPerIp },
    admission: (): boolean => !state.rejectSecond || sockets.size < 1, connection: () => ({ registry, now: Date.now, verifyAccount }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test listener');
  expect([4173, 8787]).not.toContain(address.port);
  const target = `http://127.0.0.1:${address.port}`;
  const options = parseNetworkOptions([`--target=${target}`, `--origin=${target}`, '--run', '--duration=10']);
  onTestFinished(async () => {
    sockets.dispose();
    for (const room of rooms()) registry.delete(room.code);
    server.closeIdleConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  return { registry, rooms, sockets, requests, state, options, writes, verifyAccount };
}

describe('network benchmark bounds', () => {
  it('defaults to a one-room dry run with no implicit remote target', () => {
    expect(() => parseNetworkOptions([])).toThrow('Required');
    expect(parseNetworkOptions(localArgs)).toMatchObject({ rooms: 1, durationSeconds: 180, run: false, matchMode: 'versusWar' });
  });

  it.each(['--rooms=0', '--rooms=7', '--rooms=1.5', '--duration=9', '--duration=901', '--duration=NaN', '--shard=-1', '--shard=32', '--mode=coop', '--unknown=true'])('rejects invalid arguments: %s', (argument) => {
    expect(() => parseNetworkOptions([...localArgs, argument])).toThrow();
  });

  it.each([
    'https://other.example', 'http://s0-a.neonfall.example.com', 'https://s1-a.neonfall.example.com',
    'https://s0-a.neonfall.example.com.evil.example', 'https://s0-a.neonfall.example.com:8443',
    'https://user:secret@s0-a.neonfall.example.com', 'https://s0-a.neonfall.example.com/path',
    'https://s0-a.neonfall.example.com?token=secret', 'https://s0-a.neonfall.example.com#fragment',
    'https://s0-c.neonfall.example.com', 'https://s0-a.other.example.com',
  ])('refuses an unapproved target without exposing its value', (target) => {
    const args = [`--target=${target}`, '--origin=https://neonfall.example.com'];
    expect(() => parseNetworkOptions(args)).toThrow();
    try { parseNetworkOptions(args); } catch (error) { expect(String(error)).not.toContain(target); }
  });

  it('requires the site origin for every target, refusing a non-HTTPS or port-qualified remote site', () => {
    expect(() => parseNetworkOptions(['--target=https://s0-a.neonfall.example.com'])).toThrow('--origin');
    for (const origin of ['http://neonfall.example.com', 'https://neonfall.example.com:8443', 'https://localhost']) {
      expect(() => parseNetworkOptions(['--target=https://s0-a.neonfall.example.com', `--origin=${origin}`])).toThrow();
    }
  });

  it('requires a second exact-target acknowledgement for remote execution', () => {
    const target = 'https://s1-b.neonfall.example.com';
    const args = [`--target=${target}`, '--origin=https://neonfall.example.com', '--shard=1'];
    expect(parseNetworkOptions(args).run).toBe(false);
    expect(() => parseNetworkOptions([...args, '--run'])).toThrow('confirm-target');
    expect(() => parseNetworkOptions([...args, '--run', '--confirm-target=https://s1-a.neonfall.example.com'])).toThrow('confirm-target');
    expect(parseNetworkOptions([...args, '--run', `--confirm-target=${target}`]).run).toBe(true);
    expect(() => parseNetworkOptions([...args, '--origin=https://other.example'])).toThrow('origin');
  });

  it('validates programmatic options with the same caps', () => {
    const options = parseNetworkOptions(localArgs);
    expect(() => validateNetworkOptions({ ...options, rooms: 100 })).toThrow('Rooms');
    expect(() => validateNetworkOptions({ ...options, durationSeconds: Infinity })).toThrow('Duration');
    expect(parseNetworkOptions([...localArgs, '--run', '--rooms=6', '--duration=900', '--mode=versus'])).toMatchObject({ run: true, rooms: 6, durationSeconds: 900, matchMode: 'versus' });
  });
});

describe('real network benchmark', () => {
  it('coordinates twelve actual local games across four worker lifetimes without relaxing owned inventory', async () => {
    const setup = await networkHarness(32);
    const pool = new Coordination(Date.now, 10_000);
    const abort = new AbortController();
    for (let id = 0; id < 4; id++) pool.hello(id, `203.0.113.${id + 1}`);
    pool.advance();
    const until = async (predicate: () => boolean, signal: AbortSignal) => {
      while (!predicate()) {
        signal.throwIfAborted();
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
    };
    const heartbeat = setInterval(() => {
      for (let id = 0; id < 4; id++) pool.heartbeat(id);
      if (pool.phase === 'stopped') abort.abort();
    }, 100);
    try {
      const results = await Promise.all([0, 1, 2, 3].map((worker) => runNetworkBenchmark({ ...setup.options, rooms: 3 }, {
        signal: abort.signal,
        coordination: {
          inventory: async (_health, signal) => { signal.throwIfAborted(); },
          beforeCreate: (signal) => until(() => pool.acquire(worker), signal),
          created: async (code) => { pool.created(worker, code); pool.inventory(setup.registry.size); },
          ready: async (signal) => { pool.ready(worker); await until(() => pool.phase === 'measuring', signal); return pool.view().remainingMs; },
          cleanup: async (signal) => { pool.done(worker, null); await until(() => pool.phase === 'between', signal); return setup.registry.size === 0; },
        },
      })));
      expect(results.every((result) => result.kind === 'networkBenchmarkResult' && result.success)).toBe(true);
      expect(setup.registry.size).toBe(0);
      expect(setup.requests.filter((request) => request.method === 'POST')).toHaveLength(12);
      expect(pool.failure).toBeNull();
      expect(pool.phase).toBe('between');
    } finally { abort.abort(); clearInterval(heartbeat); }
  }, 40_000);

  it('rejects owner/build changes and a tournament within the whole run plus its safety margin', () => {
    const options = parseNetworkOptions(localArgs);
    const health = { ok: true as const, accepting: true, shard: 0, version: 'one', rooms: 0, protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION,
      generation: 'boot-one', uptimeSeconds: 100 };
    expect(() => assertHealth({ ...health, version: 'two' }, options, health)).toThrow('changed');
    expect(() => assertHealth({ ...health, generation: 'boot-two' }, options, health)).toThrow('changed');
    expect(() => assertHealth({ ...health, uptimeSeconds: 1 }, options, health)).toThrow('changed');
    expect(() => assertHealth({ ...health, shard: 1 }, options)).toThrow('compatible');
    expect(() => assertHealth({ ...health, minProtocolVersion: 99 }, options)).toThrow('compatible');
    const catalog: TournamentCatalog = { serverNow: Date.now(), tournaments: [{
      id: 'tournament:2026-10-02:utc', slot: 'utc', date: '2026-10-02', startsAt: Date.now() + 21 * 60_000,
      registrationOpensAt: Date.now(), status: 'scheduled', entrants: 0, maxEntrants: 64, hostShard: 0, rounds: 0, currentRound: 0, live: [],
    }] };
    expect(() => assertTournamentWindow(catalog, options)).toThrow('tournament');
    catalog.tournaments[0].hostShard = 1;
    expect(() => assertTournamentWindow(catalog, options)).not.toThrow();
  });

  it('does no IO in a dry run', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      const result = await runNetworkBenchmark(parseNetworkOptions(['--target=https://s2-b.neonfall.example.com', '--origin=https://neonfall.example.com', '--shard=2']));
      expect(result).toMatchObject({ kind: 'networkBenchmarkPlan', dryRun: true, sockets: 2 });
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });

  it('plays and rematches over real sockets, answers heartbeats, then removes all owned rooms', async () => {
    const setup = await networkHarness();
    const run = runNetworkBenchmark(setup.options);
    await vi.waitFor(() => expect(setup.rooms()[0]?.matchSnapshot?.boards.every((board) => board.stats.piecesPlaced > 0)).toBe(true), { timeout: 8_000 });
    const room = setup.rooms()[0];
    expect(room.state()).toMatchObject({ phase: 'playing', visibility: 'private', maxPlayers: 2,
      leaderboardEligibility: { state: 'unranked', reason: 'hostAccount' } });
    expect(room.state().players.every((player) => !player.bot && player.connected && player.ping !== null)).toBe(true);
    expect(room.recordMaxTicks).toBeUndefined();
    const firstRound = room.roundId;
    finishThroughPort(room);
    await vi.waitFor(() => { expect(room.state().phase).toBe('playing'); expect(room.roundId).not.toBe(firstRound); }, { timeout: 4_000 });
    const result = await run;
    expect(result).toMatchObject({ kind: 'networkBenchmarkResult', success: true, productive: true, cleanupConfirmed: true, createdRooms: 1 });
    if (result.kind !== 'networkBenchmarkResult') throw new Error('Missing result');
    expect(result.peers).toHaveLength(2);
    for (const peer of result.peers) {
      expect(peer.rounds).toBeGreaterThanOrEqual(2);
      expect(peer.inputs).toBeGreaterThan(0);
      expect(peer.pieces).toBeGreaterThan(0);
      expect(peer.snapshots).toBeGreaterThan(20);
      expect(peer.bytesReceived).toBeGreaterThan(peer.bytesSent);
    }
    expect(setup.registry.size).toBe(0);
    await vi.waitFor(() => expect(setup.sockets.size).toBe(0));
    expect(setup.writes).not.toHaveBeenCalled();
    expect(setup.verifyAccount).not.toHaveBeenCalled();
    expect(setup.requests.every((request) => !request.authenticated && ['/health', '/tournaments', '/rooms?visibility=private&playerLimit=2'].includes(request.path))).toBe(true);
    expect(setup.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('resumeToken');
    expect(JSON.stringify(result)).not.toContain('clientId');
    expect(JSON.stringify(result)).not.toContain(firstRound);
  });

  it('refuses a nonempty shard before creating rooms', async () => {
    const setup = await networkHarness();
    const existing = setup.registry.create();
    const result = await runNetworkBenchmark(setup.options);
    expect(result).toMatchObject({ success: false, reason: 'Target already has rooms; use a quiet window', createdRooms: 0 });
    expect(setup.registry.get(existing.code)).toBe(existing);
    expect(setup.requests.some((request) => request.method === 'POST')).toBe(false);
  });

  it.each([4, 5, 6])('keeps %i two-player Versus games active with client-side planners', async (rooms) => {
    const setup = await networkHarness();
    const result = await runNetworkBenchmark({ ...setup.options, rooms, matchMode: 'versus', durationSeconds: 30 });
    expect(result).toMatchObject({ success: true, createdRooms: rooms, productive: true, cleanupConfirmed: true });
    if (result.kind !== 'networkBenchmarkResult') throw new Error('Missing result');
    expect(result.peers).toHaveLength(rooms * 2);
    expect(result.peers.every((peer) => peer.pieces > 0 && peer.activeSeconds > 4)).toBe(true);
    expect(result.peers.reduce((sum, peer) => sum + peer.lines, 0), JSON.stringify(result.peers)).toBeGreaterThan(0);
    expect(setup.registry.size).toBe(0);
  }, 40_000);

  it('stops on creation rejection without retries', async () => {
    const setup = await networkHarness();
    setup.state.rejectCreation = true;
    const result = await runNetworkBenchmark(setup.options);
    expect(result).toMatchObject({ success: false, reason: 'HTTP request rejected (429)', createdRooms: 0 });
    expect(setup.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    expect(setup.sockets.size).toBe(0);
  });

  it('cleans an admitted host when the second socket is rejected', async () => {
    const setup = await networkHarness();
    setup.state.rejectSecond = true;
    const result = await runNetworkBenchmark(setup.options);
    expect(result).toMatchObject({ success: false, cleanupConfirmed: true, createdRooms: 1 });
    expect(setup.registry.size).toBe(0);
    await vi.waitFor(() => expect(setup.sockets.size).toBe(0));
  });

  it('cancels active clients and creates no later rooms', async () => {
    const setup = await networkHarness();
    const abort = new AbortController();
    const run = runNetworkBenchmark({ ...setup.options, rooms: 4 }, { signal: abort.signal });
    await vi.waitFor(() => expect(setup.rooms()[0]?.state().phase).toBe('playing'));
    abort.abort();
    const result = await run;
    expect(result).toMatchObject({ success: false, reason: 'Cancelled', createdRooms: 1, cleanupConfirmed: true });
    expect(setup.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    expect(setup.registry.size).toBe(0);
  });

  it('stops after unexpected socket loss without a reconnect storm', async () => {
    const setup = await networkHarness();
    const run = runNetworkBenchmark(setup.options);
    await vi.waitFor(() => expect(setup.rooms()[0]?.state().phase).toBe('playing'));
    setup.sockets.dispose();
    const result = await run;
    expect(result).toMatchObject({ success: false, createdRooms: 1, cleanupConfirmed: true });
    expect(setup.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    expect(setup.registry.size).toBe(0);
  });

  it('refuses tournament activity before any room POST', async () => {
    const setup = await networkHarness();
    const now = Date.now();
    setup.state.catalog = { serverNow: now, tournaments: [{ id: 'tournament:2026-10-02:utc', slot: 'utc', date: '2026-10-02',
      startsAt: now, registrationOpensAt: now - 900_000, status: 'running', entrants: 2, maxEntrants: 64,
      hostShard: 0, rounds: 1, currentRound: 1, live: [] }] };
    const result = await runNetworkBenchmark(setup.options);
    expect(result).toMatchObject({ success: false, createdRooms: 0, reason: 'Target has a running or upcoming tournament' });
    expect(setup.requests.some((request) => request.method === 'POST')).toBe(false);
  });
});