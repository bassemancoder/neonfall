import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NETWORK_PROTOCOL_VERSION,
  ROOM_CODE_ALPHABET,
  SNAPSHOT_EVERY_TICKS,
  type ClientMessage,
  type RoomState,
  type ServerMessage,
} from '@neonfall/core/net';
import type { Clock } from '@neonfall/core/host';
import { createRouter, type Router, type RouterDeps } from '../http/router';
import { SocketServer } from '../net/SocketServer';
import { decodeServerFrame, encodeClientFrame } from '../net/transport';
import { SnapshotFollower } from '@neonfall/core/net/snapshotDelta';
import type { MatchSnapshot } from '@neonfall/core/game';
import { Connection } from '../net/Connection';
import { PROCESS_LEASE_MS } from './ProcessLease';
import { Leaderboard } from '../scores/Leaderboard';
import { NO_COUNTRIES } from '../scores/geo';
import { RateLimiter } from '../rateLimit';
import { MemoryScoreStore } from '../scores/store/ScoreStore';
import { VerificationQueue } from '../scores/verify';
import { RoomRegistry } from '../rooms/RoomRegistry';
import type { Room } from '../rooms/Room';
import {
  HANDOVER_PROOF_HEADERS,
  HandoverCoordinator,
  createHandoverProof,
} from './HandoverCoordinator';
import type { HandoverEndpoint, HandoverJob, HandoverPeer } from './protocol';
import { MemoryHandoverStore, type HandoverRecord, type HandoverStore } from './store';

const TEST_KEY = Buffer.alloc(32, 73);
const SHARD = 1;
const PARTITION_A = 'partition-a';
const PARTITION_B = 'partition-b';
const NAMESPACE_A = ROOM_CODE_ALPHABET.slice(0, 16);
const NAMESPACE_B = ROOM_CODE_ALPHABET.slice(16);
const TEST_ORIGIN = 'http://handover-integration.test';

class ManualClock implements Clock {
  private onTick: (() => void) | null = null;

  get running(): boolean {
    return this.onTick !== null;
  }

  start(onTick: () => void): void {
    this.onTick = onTick;
  }

  stop(): void {
    this.onTick = null;
  }

  advance(ticks: number): void {
    for (let tick = 0; tick < ticks; tick++) this.onTick?.();
  }
}

interface RuntimeNode {
  instance: string;
  partition: string;
  namespace: string;
  generation: string;
  active: boolean;
  peer: string;
  registry: RoomRegistry;
  server: Server;
  sockets: SocketServer;
  clocks: ManualClock[];
  url: string;
  endpoint: HandoverEndpoint;
  coordinator?: HandoverCoordinator;
  setCoordinator: (value: HandoverCoordinator) => void;
}

interface NodeSpec {
  instance: string;
  partition: string;
  namespace: string;
  generation: string;
  active: boolean;
  peer: string;
}

interface JoinResult {
  playerId: string;
  resumeToken: string;
  resumeGeneration: number;
  room: RoomState;
}

class WireClient {
  readonly socket: WebSocket;
  readonly messages: ServerMessage[] = [];
  private readonly waiters: Array<{
    matches: (message: ServerMessage) => boolean;
    resolve: (message: ServerMessage) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }> = [];

  private constructor(url: string) {
    this.socket = new WebSocket(url, { origin: TEST_ORIGIN });
    const follower = new SnapshotFollower();
    this.socket.on('message', (data) => {
      let message = decodeServerFrame(data) as ServerMessage;
      // Snapshots stay in their wire form (base64 cells), as these tests compare them.
      const wire = message as unknown as { type: string; snapshot: MatchSnapshot & { boards: Array<{ cells: unknown }> } };
      if (message.type === 'snapshot') {
        follower.full({ ...wire.snapshot, boards: wire.snapshot.boards.map((board) => ({
          ...board, cells: Uint8Array.from(Buffer.from(board.cells as unknown as string, 'base64')) })) } as MatchSnapshot);
      } else if (message.type === 'snapshotDelta') {
        const rebuilt = follower.delta(message.delta);
        if (!rebuilt) return;
        message = { type: 'snapshot', events: message.events, snapshot: { ...rebuilt, boards: rebuilt.boards.map((board) => ({
          ...board, cells: Buffer.from(board.cells).toString('base64') })) } as unknown as MatchSnapshot };
      }
      this.messages.push(message);
      for (let index = this.waiters.length - 1; index >= 0; index--) {
        const waiter = this.waiters[index]!;
        if (!waiter.matches(message)) continue;
        clearTimeout(waiter.timeout);
        this.waiters.splice(index, 1);
        waiter.resolve(message);
      }
    });
  }

  static async connect(url: string): Promise<WireClient> {
    const client = new WireClient(url.replace(/^http:/, 'ws:'));
    await new Promise<void>((resolve, reject) => {
      client.socket.once('open', resolve);
      client.socket.once('error', reject);
    });
    return client;
  }

  send(message: ClientMessage): void {
    this.socket.send(encodeClientFrame(message));
  }

  async join(code: string, nickname: string, role: 'player' | 'spectator', recovery?: JoinResult & { matchId: string }): Promise<JoinResult> {
    this.send({
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code, nickname, role,
      ...(recovery ? {
        resumeToken: recovery.resumeToken, resumeMatchId: recovery.matchId,
        resumeGeneration: recovery.resumeGeneration,
      } : {}),
    });
    const message = await this.waitFor((entry) => entry.type === 'joined' || entry.type === 'error');
    if (message.type !== 'joined') throw new Error('Expected successful room admission');
    return {
      playerId: message.playerId, resumeToken: message.resumeToken,
      resumeGeneration: message.resumeGeneration ?? 0, room: message.room,
    };
  }

  waitFor(matches: (message: ServerMessage) => boolean): Promise<ServerMessage> {
    const existing = this.messages.find(matches);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.resolve === resolve);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for a real room socket message.'));
      }, 10_000);
      this.waiters.push({ matches, resolve, reject, timeout });
    });
  }

  terminate(): void {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timeout);
      waiter.reject(new Error('Socket closed while a message was pending.'));
    }
    this.waiters.length = 0;
    this.socket.terminate();
  }
}

function publicRoomCodes(body: unknown): string[] {
  const rooms = (body as { rooms?: Array<{ code: string }> }).rooms;
  return rooms?.map((room) => room.code) ?? [];
}

function withoutPresence(snapshot: unknown): unknown {
  if (snapshot instanceof Uint8Array) return Buffer.from(snapshot).toString('base64');
  if (Array.isArray(snapshot)) return snapshot.map(withoutPresence);
  if (typeof snapshot !== 'object' || snapshot === null) return snapshot;
  return Object.fromEntries(Object.entries(snapshot)
    .filter(([key]) => !['connected', 'ping', 'substituteBot', 'botAssisted'].includes(key))
    .map(([key, value]) => [key, withoutPresence(value)]));
}

async function createRoom(node: RuntimeNode): Promise<string> {
  const response = await fetch(`${node.url}/rooms?visibility=public`, {
    method: 'POST', headers: { origin: TEST_ORIGIN },
  });
  expect(response.status).toBe(201);
  return (await response.json() as { code: string }).code;
}

async function waitForRoomPlayers(room: Room, predicate: (state: RoomState) => boolean): Promise<void> {
  await vi.waitFor(() => expect(predicate(room.state())).toBe(true), { timeout: 5_000, interval: 5 });
}

/** Guests join under dealt Anon tags, one block of numbers per room. */
const GUEST_TAG_BLOCKS = { Alpha: 50010, Bravo: 50020, Recovery: 50030 } as const;

async function openRoom(node: RuntimeNode, nicknamePrefix: keyof typeof GUEST_TAG_BLOCKS): Promise<{
  code: string;
  players: Array<{ client: WireClient; joined: JoinResult }>;
  spectator: { client: WireClient; joined: JoinResult };
  matchId: string;
  clock: ManualClock;
}> {
  const code = await createRoom(node);
  const players = await Promise.all(['host', 'guest'].map(async (role) => {
    const client = await WireClient.connect(node.url);
    const joined = await client.join(code, `Anon-${GUEST_TAG_BLOCKS[nicknamePrefix] + (role === 'host' ? 1 : 2)}`, 'player');
    return { client, joined };
  }));
  const spectatorClient = await WireClient.connect(node.url);
  const spectator = {
    client: spectatorClient,
    joined: await spectatorClient.join(code, `Anon-${GUEST_TAG_BLOCKS[nicknamePrefix] + 3}`, 'spectator'),
  };
  const room = node.registry.get(code)!;
  for (const { client, joined } of players) {
    client.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    await waitForRoomPlayers(room, (state) => state.players.find((player) => player.id === joined.playerId)?.ready === true);
  }
  const clockCount = node.clocks.length;
  players[0]!.client.send({ type: 'start', lobbyRevision: room.lobbyRevision });
  const started = await players[0]!.client.waitFor((message) => message.type === 'started');
  if (started.type !== 'started') throw new Error('Real room start did not arrive.');
  await players[0]!.client.waitFor((message) => message.type === 'snapshot' && message.snapshot.tick === 0);
  const clock = node.clocks[clockCount];
  if (!clock) throw new Error('The server did not allocate its real MatchHost clock.');
  return {
    code,
    players: players.map(({ client, joined }) => ({ client, joined })),
    spectator,
    matchId: started.config.matchId,
    clock,
  };
}

async function signBegin(target: RuntimeNode, job: HandoverJob): Promise<void> {
  const path = '/internal/handover/begin';
  const body = JSON.stringify(job);
  const proof = createHandoverProof(TEST_KEY, path, body, Date.now(), randomUUID());
  const response = await fetch(`${target.url}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [HANDOVER_PROOF_HEADERS.issuedAt]: String(proof.issuedAt),
      [HANDOVER_PROOF_HEADERS.nonce]: proof.nonce,
      [HANDOVER_PROOF_HEADERS.signature]: proof.signature,
    },
    body,
  });
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ status: 'accepted' });
}

async function waitForHealth(node: RuntimeNode, expected: Record<string, unknown>): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  await vi.waitFor(async () => {
    const response = await fetch(`${node.url}/health`);
    body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject(expected);
  }, { timeout: 12_000, interval: 10 });
  return body;
}

async function prepareNode(spec: NodeSpec, url: string): Promise<RuntimeNode> {
  const clocks: ManualClock[] = [];
  let coordinator: HandoverCoordinator | undefined;
  let random = 0;
  const now = () => Date.now();
  const createClock = () => {
    const clock = new ManualClock();
    clocks.push(clock);
    return clock;
  };
  const registry = new RoomRegistry({
    shardId: SHARD,
    roomNamespace: spec.namespace,
    randomInt: (bound) => random++ % bound,
    token: randomUUID,
    now,
    createClock,
    runtimeAllowed: () => coordinator?.runtimeAllowed ?? false,
  });
  let route: Router | undefined;
  const server = createServer((request, response) => {
    if (route) route(request, response);
    else { response.writeHead(503); response.end(); }
  });
  const sockets = new SocketServer(server, {
    allowedOrigins: [],
    now,
    admission: () => coordinator?.accepting ?? false,
    connection: () => ({ registry, now, createClock }),
  });
  const runtime: RuntimeNode = {
    ...spec,
    registry,
    server,
    sockets,
    clocks,
    url,
    endpoint: { shard: SHARD, instance: spec.instance, partition: spec.partition, generation: spec.generation, url },
    setCoordinator: (value) => {
      coordinator = value;
      const deps: RouterDeps = {
        registry,
        leaderboard: new Leaderboard({
          store: new MemoryScoreStore(), queue: new VerificationQueue(2), now, cacheMs: 0, budgetMs: 2_000,
        }),
        countries: NO_COUNTRIES,
        submissions: new RateLimiter({ capacity: 20, refillMs: 1_000, now }),
        reads: new RateLimiter({ capacity: 100, refillMs: 1_000, now }),
        roomCreations: new RateLimiter({ capacity: 20, refillMs: 1_000, now }),
        shardId: SHARD,
        version: 'handover-test',
        accepting: true,
        allowedOrigins: [],
        handover: value,
      };
      route = createRouter(deps);
      runtime.coordinator = value;
    },
  };
  return runtime;
}

async function listen(node: RuntimeNode): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    node.server.once('error', reject);
    node.server.listen(0, '127.0.0.1', resolve);
  });
  const address = node.server.address() as AddressInfo;
  node.url = `http://127.0.0.1:${address.port}`;
  node.endpoint = { ...node.endpoint, url: node.url };
}

async function closeFleet(nodes: RuntimeNode[]): Promise<void> {
  await Promise.all(nodes.map(async (node) => {
    node.coordinator?.dispose();
    node.sockets.dispose();
    if (!node.server.listening) return;
    await new Promise<void>((resolve) => node.server.close(() => resolve()));
  }));
}

function peerOf(node: RuntimeNode): HandoverPeer {
  return {
    shard: SHARD,
    instance: node.instance,
    partition: node.partition,
    generation: node.generation,
    url: node.url,
  };
}

async function fleet(options: { failDManifest?: boolean; failAManifestWrite?: boolean } = {}): Promise<RuntimeNode[]> {
  const store = new MemoryHandoverStore();
  const specs: NodeSpec[] = [
    { instance: 's1a', partition: PARTITION_A, namespace: NAMESPACE_A, generation: 'ga-1', active: true, peer: 's1c' },
    { instance: 's1b', partition: PARTITION_B, namespace: NAMESPACE_B, generation: 'gb-1', active: true, peer: 's1d' },
    { instance: 's1c', partition: PARTITION_A, namespace: NAMESPACE_A, generation: 'gc-1', active: false, peer: 's1a' },
    { instance: 's1d', partition: PARTITION_B, namespace: NAMESPACE_B, generation: 'gd-1', active: false, peer: 's1b' },
  ];
  const nodes = await Promise.all(specs.map((spec) => prepareNode(spec, '')));
  try {
    for (const node of nodes) await listen(node);
    const byName = new Map(nodes.map((node) => [node.instance, node]));
    for (const node of nodes) {
      const peer = byName.get(node.peer)!;
      let nodeStore: HandoverStore = store;
      if (options.failDManifest && node.instance === 's1d') {
        nodeStore = {
          read: async <T>(partition: string, id: string): Promise<HandoverRecord<T> | null> => {
            if (partition === `handover:${SHARD}:${PARTITION_B}:move-b-d` && id === 'manifest') {
              throw new Error('Injected target manifest read failure.');
            }
            return store.read<T>(partition, id);
          },
          create: <T>(record: HandoverRecord<T>) => store.create<T>(record),
          replace: <T>(record: HandoverRecord<T>, etag: string) => store.replace<T>(record, etag),
        };
      }
      if (options.failAManifestWrite && node.instance === 's1a') {
        const baseStore = nodeStore;
        let injected = false;
        nodeStore = {
          read: <T>(partition: string, id: string) => baseStore.read<T>(partition, id),
          create: <T>(record: HandoverRecord<T>) => {
            if (!injected && record.leaderboardId === `handover:${SHARD}:${PARTITION_A}:move-a-c` &&
                record.id === 'manifest') {
              injected = true;
              return Promise.reject(new Error('Injected source manifest write failure.'));
            }
            return baseStore.create<T>(record);
          },
          replace: <T>(record: HandoverRecord<T>, etag: string) => baseStore.replace<T>(record, etag),
        };
      }
      const coordinator = new HandoverCoordinator({
        endpoint: node.endpoint,
        roomNamespace: node.namespace,
        peers: [peerOf(peer)],
        key: TEST_KEY,
        store: nodeStore,
        registry: node.registry,
        bootstrapActive: node.active,
        standby: !node.active,
      });
      node.setCoordinator(coordinator);
    }
    await Promise.all(nodes.filter((node) => node.active).map((node) => node.coordinator!.initialize()));
    nodes.forEach((node) => node.coordinator!.startMaintenance());
    return nodes;
  } catch (error) {
    await closeFleet(nodes);
    throw error;
  }
}

function handoverJob(source: RuntimeNode, target: RuntimeNode, handoffId: string): HandoverJob {
  return { handoffId, source: source.endpoint, target: target.endpoint };
}

async function transferPair(nodes: RuntimeNode[]): Promise<void> {
  const a = nodes.find((node) => node.instance === 's1a')!;
  const b = nodes.find((node) => node.instance === 's1b')!;
  const c = nodes.find((node) => node.instance === 's1c')!;
  const d = nodes.find((node) => node.instance === 's1d')!;
  await Promise.all([
    signBegin(c, handoverJob(a, c, 'move-a-c')),
    signBegin(d, handoverJob(b, d, 'move-b-d')),
  ]);
}

describe('real four-instance handover integration', () => {
  let nodes: RuntimeNode[] = [];
  let clients: WireClient[] = [];

  afterEach(async () => {
    clients.forEach((client) => client.terminate());
    clients = [];
    await closeFleet(nodes);
    nodes = [];
  });

  it.each(['tick', 'input', 'tactics deadline'] as const)('fences real rooms on an expired lease before the next %s', async (boundary) => {
    let monotonic = 0;
    let wall = Date.now();
    let sequence = 0;
    const registry = new RoomRegistry({
      shardId: 0, roomNamespace: 'ABC', now: () => wall,
      randomInt: (bound) => sequence++ % bound, token: randomUUID,
      runtimeAllowed: () => coordinator?.runtimeAllowed ?? false,
    });
    const coordinator: HandoverCoordinator = new HandoverCoordinator({
      endpoint: { shard: 0, instance: 'source', partition: 'lease-runtime', generation: 'source-generation' },
      roomNamespace: 'ABC', peers: [], key: TEST_KEY, store: new MemoryHandoverStore(), registry,
      bootstrapActive: true, monotonicNow: () => monotonic,
    });
    await coordinator.initialize();
    const room = registry.create();
    const clock = new ManualClock();
    const messages: ServerMessage[] = [];
    const closeSocket = vi.fn();
    const host = new Connection({ registry, now: () => wall, createClock: () => clock, closeSocket },
      (message) => messages.push(message));
    const guest = new Connection({ registry, now: () => wall, closeSocket }, () => {});
    try {
      for (const [connection, nickname] of [[host, 'Anon-50041'], [guest, 'Anon-50042']] as const) {
        connection.handle({ type: 'join', code: room.code, nickname, protocolVersion: NETWORK_PROTOCOL_VERSION });
      }
      if (boundary === 'tactics deadline') {
        expect(room.configure('p1', { matchMode: 'versus', gameMode: 'marathon', extended: false,
          powers: false, tactics: { length: 'quick' } }, room.lobbyRevision)).toBe(true);
      }
      for (const connection of [host, guest]) connection.handle({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
      host.handle({ type: 'start', lobbyRevision: room.lobbyRevision });
      expect(room.phase).toBe('playing');
      const matchId = room.roundId!;
      const before = messages.filter((message) => message.type === 'snapshot' || message.type === 'tacticsState');
      expect(before.length).toBeGreaterThan(0);
      monotonic = PROCESS_LEASE_MS;
      wall += 70_000;
      if (boundary === 'tick') clock.advance(1);
      else if (boundary === 'input') host.handle({ type: 'input', matchId, actions: ['hardDrop'] });
      else room.checkDeadlines();
      expect(registry.size).toBe(0);
      expect(room.retiredAfterHandoff).toBe(true);
      expect(clock.running).toBe(false);
      expect(coordinator.accepting).toBe(false);
      expect(closeSocket).toHaveBeenCalled();
      clock.advance(5);
      expect(messages.filter((message) => message.type === 'snapshot' || message.type === 'tacticsState')).toEqual(before);
      expect(() => registry.create()).toThrow('maintenance');
    } finally {
      coordinator.dispose();
      host.close();
      guest.close();
      room.dispose();
    }
  });

  it('transfers disjoint live rooms over signed HTTP and resumes original players and watcher sockets', async () => {
    nodes = await fleet();
    const a = nodes.find((node) => node.instance === 's1a')!;
    const b = nodes.find((node) => node.instance === 's1b')!;
    const c = nodes.find((node) => node.instance === 's1c')!;
    const d = nodes.find((node) => node.instance === 's1d')!;
    const roomA = await openRoom(a, 'Alpha');
    const roomB = await openRoom(b, 'Bravo');
    clients.push(...roomA.players.map(({ client }) => client), roomA.spectator.client,
      ...roomB.players.map(({ client }) => client), roomB.spectator.client);

    expect(roomA.code[1]).toBe(NAMESPACE_A[0]);
    expect(roomB.code[1]).toBe(NAMESPACE_B[0]);
    expect(roomA.code).not.toBe(roomB.code);
    expect((await fetch(`${c.url}/rooms`, { method: 'POST', headers: { origin: TEST_ORIGIN } })).status).toBe(503);
    expect((await fetch(`${d.url}/rooms`, { method: 'POST', headers: { origin: TEST_ORIGIN } })).status).toBe(503);

    roomA.clock.advance(SNAPSHOT_EVERY_TICKS * 12);
    roomB.clock.advance(SNAPSHOT_EVERY_TICKS * 15);
    const frozenA = await roomA.players[0]!.client.waitFor((message) =>
      message.type === 'snapshot' && message.snapshot.tick >= SNAPSHOT_EVERY_TICKS * 12);
    const frozenB = await roomB.players[0]!.client.waitFor((message) =>
      message.type === 'snapshot' && message.snapshot.tick >= SNAPSHOT_EVERY_TICKS * 15);
    if (frozenA.type !== 'snapshot' || frozenB.type !== 'snapshot') throw new Error('Missing authoritative snapshots.');
    const jobA = handoverJob(a, c, 'move-a-c');
    const jobB = handoverJob(b, d, 'move-b-d');
    await transferPair(nodes);

    const [healthA, healthB, healthC, healthD] = await Promise.all([
      waitForHealth(a, { state: 'drained', handoffId: jobA.handoffId }),
      waitForHealth(b, { state: 'drained', handoffId: jobB.handoffId }),
      waitForHealth(c, { state: 'ready', accepting: true, ready: true, handoffId: jobA.handoffId }),
      waitForHealth(d, { state: 'ready', accepting: true, ready: true, handoffId: jobB.handoffId }),
    ]);
    expect(healthA).toMatchObject({ instance: 's1a', partition: PARTITION_A, generation: 'ga-1', accepting: false });
    expect(healthC).toMatchObject({ instance: 's1c', partition: PARTITION_A, generation: 'gc-1', ready: true });
    expect(healthB).toMatchObject({ instance: 's1b', partition: PARTITION_B, generation: 'gb-1', accepting: false });
    expect(healthD).toMatchObject({ instance: 's1d', partition: PARTITION_B, generation: 'gd-1', ready: true });
    expect(a.registry.size).toBe(0);
    expect(b.registry.size).toBe(0);

    for (const [target, room, frozen] of [[c, roomA, frozenA], [d, roomB, frozenB]] as const) {
      const restored = target.registry.get(room.code)!;
      expect(restored.phase).toBe('playing');
      expect(restored.state().botAssisted).toBeUndefined();
      expect(restored.state().players.every((player) => !player.substituteBot && !player.botAssisted)).toBe(true);
      expect(withoutPresence(restored.matchSnapshot)).toEqual(withoutPresence(frozen.snapshot));
      const destinationClock = target.clocks.at(-1)!;
      expect(destinationClock.running).toBe(false);

      const strangerPlayer = await WireClient.connect(target.url);
      clients.push(strangerPlayer);
      strangerPlayer.send({
        type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code,
        nickname: 'Anon-10001', role: 'player',
      });
      const playerDenied = await strangerPlayer.waitFor((message) => message.type === 'error' || message.type === 'joined');
      expect(playerDenied.type).toBe('error');

      const strangerWatcher = await WireClient.connect(target.url);
      clients.push(strangerWatcher);
      strangerWatcher.send({
        type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code,
        nickname: 'Anon-10002', role: 'spectator',
      });
      const spectatorDenied = await strangerWatcher.waitFor((message) => message.type === 'error' || message.type === 'joined');
      expect(spectatorDenied.type).toBe('error');

      const escalatedWatcher = await WireClient.connect(target.url);
      clients.push(escalatedWatcher);
      escalatedWatcher.send({
        type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code,
        nickname: 'Anon-10003', role: 'player',
        resumeToken: room.spectator.joined.resumeToken,
        resumeMatchId: room.matchId,
        resumeGeneration: room.spectator.joined.resumeGeneration,
      });
      const escalation = await escalatedWatcher.waitFor((message) => message.type === 'error' || message.type === 'joined');
      expect(escalation.type).toBe('error');

      const status = await fetch(`${target.url}/rooms/resume-status`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin: TEST_ORIGIN },
        body: JSON.stringify({
          code: room.code, resumeToken: room.players[0]!.joined.resumeToken,
          resumeMatchId: room.matchId, resumeGeneration: room.players[0]!.joined.resumeGeneration,
        }),
      });
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({ status: 'ready', instance: target.instance, generation: target.generation });
      const strangerStatus = await fetch(`${target.url}/rooms/resume-status`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin: TEST_ORIGIN },
        body: JSON.stringify({ code: room.code, resumeToken: 'unrecognized-stranger-token' }),
      });
      expect(strangerStatus.status).toBe(200);
      expect(await strangerStatus.json()).toEqual({ status: 'unavailable' });

      const resumed = await Promise.all(room.players.map(async ({ joined }) => {
        const client = await WireClient.connect(target.url);
        const next = await client.join(room.code, 'ReturnP', 'player', { ...joined, matchId: room.matchId });
        clients.push(client);
        return { client, joined, next };
      }));
      expect(resumed.map(({ next, joined }) => next.playerId === joined.playerId)).toEqual([true, true]);
      expect(resumed.map(({ next, joined }) => next.resumeToken === joined.resumeToken)).toEqual([true, true]);
      expect(resumed.every(({ next }) => next.room.roundId === room.matchId)).toBe(true);

      const watcher = await WireClient.connect(target.url);
      clients.push(watcher);
      const watcherJoined = await watcher.join(room.code, 'ReturnW', 'spectator', {
        ...room.spectator.joined, matchId: room.matchId,
      });
      expect(watcherJoined.playerId).toBe(room.spectator.joined.playerId);
      expect(watcherJoined.resumeToken).toBe(room.spectator.joined.resumeToken);
      expect(watcherJoined.room.players.find((player) => player.id === watcherJoined.playerId)?.spectator).toBe(true);
      expect(publicRoomCodes(await (await fetch(`${target.url}/rooms/public`)).json())).toEqual([room.code]);

      const snapshot = await resumed[0]!.client.waitFor((message) =>
        message.type === 'snapshot' && message.snapshot.tick === frozen.snapshot.tick);
      if (snapshot.type !== 'snapshot') throw new Error('Restored snapshot was not delivered.');
      expect(withoutPresence(snapshot.snapshot)).toEqual(withoutPresence(frozen.snapshot));

      expect(destinationClock.running).toBe(true);
      const before = snapshot.snapshot.boards[0]!.stats;
      const acceptedInput = vi.spyOn(restored, 'enqueue');
      resumed[0]!.client.send({ type: 'input', matchId: room.matchId, actions: ['hardDrop'] });
      await vi.waitFor(() => expect(acceptedInput).toHaveBeenCalled());
      expect(acceptedInput.mock.results.at(-1)?.value).toBe(true);
      acceptedInput.mockRestore();
      destinationClock.advance(SNAPSHOT_EVERY_TICKS);
      const continued = await resumed[0]!.client.waitFor((message) =>
        message.type === 'snapshot' && message.snapshot.tick >= snapshot.snapshot.tick + SNAPSHOT_EVERY_TICKS);
      if (continued.type !== 'snapshot') throw new Error('Restored match did not advance.');
      const after = continued.snapshot.boards[0]!.stats;
      expect(after.piecesPlaced).toBe(before.piecesPlaced + 1);
      expect(after.score).toBeGreaterThan(before.score);
      expect(restored.state().botAssisted).toBeUndefined();
    }
  }, 30_000);

  it('resumes the active source and accepts input after a pre-claim checkpoint write failure', async () => {
    nodes = await fleet({ failAManifestWrite: true });
    const a = nodes.find((node) => node.instance === 's1a')!;
    const c = nodes.find((node) => node.instance === 's1c')!;
    const room = await openRoom(a, 'Recovery');
    clients.push(...room.players.map(({ client }) => client), room.spectator.client);
    const sourceRoom = a.registry.get(room.code)!;
    const checkpointTick = SNAPSHOT_EVERY_TICKS * 12;
    room.clock.advance(checkpointTick);
    const before = await room.players[0]!.client.waitFor((message) =>
      message.type === 'snapshot' && message.snapshot.tick >= checkpointTick);
    if (before.type !== 'snapshot') throw new Error('Missing initial room snapshot.');

    const job = handoverJob(a, c, 'move-a-c');
    await signBegin(c, job);
    const [sourceHealth, targetHealth] = await Promise.all([
      waitForHealth(a, { state: 'ready', ready: true, accepting: true }),
      waitForHealth(c, { state: 'handoff', handoffId: job.handoffId, accepting: false }),
    ]);
    expect(sourceHealth).not.toHaveProperty('handoffId');
    expect(a.registry.get(room.code)).toBe(sourceRoom);
    expect(sourceRoom.maintenance).toBe(false);
    expect(room.clock.running).toBe(true);
    expect(c.registry.size).toBe(0);
    expect(targetHealth.ready).toBe(false);
    expect(withoutPresence(sourceRoom.matchSnapshot)).toEqual(withoutPresence(before.snapshot));

    const acceptedInput = vi.spyOn(sourceRoom, 'enqueue');
    room.players[0]!.client.send({ type: 'input', matchId: room.matchId, actions: ['hardDrop'] });
    await vi.waitFor(() => expect(acceptedInput).toHaveBeenCalled());
    expect(acceptedInput.mock.results.at(-1)?.value).toBe(true);
    acceptedInput.mockRestore();
    room.clock.advance(SNAPSHOT_EVERY_TICKS);
    const after = await room.players[0]!.client.waitFor((message) =>
      message.type === 'snapshot' && message.snapshot.tick >= before.snapshot.tick + SNAPSHOT_EVERY_TICKS);
    if (after.type !== 'snapshot') throw new Error('Recovered room did not publish its next snapshot.');
    expect(after.snapshot.boards[0]!.stats.piecesPlaced).toBe(before.snapshot.boards[0]!.stats.piecesPlaced + 1);
    expect(after.snapshot.boards[0]!.stats.score).toBeGreaterThan(before.snapshot.boards[0]!.stats.score);
    expect(sourceRoom.state().botAssisted).toBeUndefined();
    expect(sourceRoom.state().players.every((player) => !player.substituteBot && !player.botAssisted)).toBe(true);
  }, 30_000);

  it('keeps A-to-C and B-to-D drained/ready evidence independent when D fails', async () => {
    nodes = await fleet({ failDManifest: true });
    const a = nodes.find((node) => node.instance === 's1a')!;
    const b = nodes.find((node) => node.instance === 's1b')!;
    const c = nodes.find((node) => node.instance === 's1c')!;
    const d = nodes.find((node) => node.instance === 's1d')!;
    const roomA = await openRoom(a, 'Alpha');
    const roomB = await openRoom(b, 'Bravo');
    clients.push(...roomA.players.map(({ client }) => client), roomA.spectator.client,
      ...roomB.players.map(({ client }) => client), roomB.spectator.client);
    const jobA = handoverJob(a, c, 'move-a-c');
    const jobB = handoverJob(b, d, 'move-b-d');
    await transferPair(nodes);

    await waitForHealth(a, { state: 'drained', handoffId: jobA.handoffId });
    await waitForHealth(c, { state: 'ready', accepting: true, ready: true, handoffId: jobA.handoffId });
    await waitForHealth(d, { state: 'handoff', handoffId: jobB.handoffId });
    const sourceB = await (await fetch(`${b.url}/health`)).json() as Record<string, unknown>;
    expect(sourceB).toMatchObject({ state: 'handoff', handoffId: jobB.handoffId, accepting: false });
    expect(sourceB.handoffId).not.toBe(jobA.handoffId);
    expect(a.registry.size).toBe(0);
    expect(b.registry.size).toBe(1);
    expect(b.registry.get(roomB.code)?.maintenance).toBe(true);
    expect(c.registry.get(roomA.code)?.phase).toBe('playing');
    expect(c.registry.get(roomB.code)).toBeUndefined();
    expect(d.registry.size).toBe(0);
    expect(d.registry.get(roomA.code)).toBeUndefined();
  }, 30_000);
});
