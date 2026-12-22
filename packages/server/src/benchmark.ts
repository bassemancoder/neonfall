import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { availableParallelism, cpus, platform } from 'node:os';
import { resolve } from 'node:path';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import { deflateRawSync } from 'node:zlib';
import { BotDirector } from '@neonfall/core/bot';
import type { BotDifficulty } from '@neonfall/core/engine/bots';
import type { Clock } from '@neonfall/core/host/clock';
import { Match, MatchReplayRecorder, localMatchConfig, soloMatchConfig, type BoardEvents, type MatchMode, type MatchSnapshot } from '@neonfall/core/game';
import { decodeSnapshotCells, maxTicksFor, NETWORK_PROTOCOL_VERSION, scoreRulesVersionFor, SNAPSHOT_EVERY_TICKS, type ClientMessage, type ServerMessage, type SoloScoreSubmission } from '@neonfall/core/net';
import { decodeWireText, encodeWireText } from '@neonfall/core/net/wireCodec';
import { applySnapshotDelta, diffSnapshot, SNAPSHOT_KEYFRAME_EVERY, type SnapshotDelta } from '@neonfall/core/net/snapshotDelta';
import { Connection } from './net/Connection';
import { mergeEvents } from './net/startMatch';
import { createSocketSender, encodeServerMessage, serverMessageJson } from './net/transport';
import { Samples, ServerPerformance } from './performance';
import type { Room } from './rooms/Room';
import { RoomRegistry } from './rooms/RoomRegistry';
import { VerificationQueue, verificationBudgetMs, verifierWarmUpRun, verifyRun } from './scores/verify';
import { WorkerVerifier } from './scores/WorkerVerifier';
import { Leaderboard } from './scores/Leaderboard';
import { MemoryScoreStore } from './scores/store/ScoreStore';
import { blocking, measureBlocking } from './blocking';
import type { BotRunnerWorkerRequest } from './benchmark/botRunnerWorker';
import { ShardMetrics } from './shardMetrics';

export interface CapacityScenario {
  name: string;
  rooms: number;
  matchMode: MatchMode;
  humans: number;
  bots: number;
  difficulty?: BotDifficulty;
  spectators: number;
  verificationJobs?: number;
  reconnect?: boolean;
  slowReaders?: boolean;
}

const HUMAN_ROOM = { matchMode: 'versus' as const, humans: 2, bots: 0, spectators: 0 };
export const CAPACITY_SCENARIOS: readonly CapacityScenario[] = [
  ...[1, 4, 8].map((rooms) => ({ ...HUMAN_ROOM, name: `humans-${rooms}`, rooms })),
  { name: 'hard-versus', rooms: 4, matchMode: 'versus', humans: 1, bots: 3, difficulty: 'hard', spectators: 1 },
  { name: 'ace-wide', rooms: 2, matchMode: 'coop', humans: 1, bots: 3, difficulty: 'ace', spectators: 1 },
  { name: 'ace-team', rooms: 2, matchMode: 'teamWar', humans: 0, bots: 4, difficulty: 'ace', spectators: 2 },
  { ...HUMAN_ROOM, name: 'verification', rooms: 4, verificationJobs: 4 },
  { ...HUMAN_ROOM, name: 'reconnect', rooms: 8, spectators: 2, reconnect: true },
  { ...HUMAN_ROOM, name: 'slow-readers', rooms: 2, humans: 4, spectators: 2, slowReaders: true },
];

interface Traffic {
  bytes: number;
  snapshots: number;
  terminated: number;
  errors: number;
  resumed: number;
  maxBufferedBytes: number;
  dispatchLatency: Samples;
  errorCodes: Record<string, number>;
  errorSamples: string[];
}

class SimulatedPeer {
  private readonly registry: RoomRegistry;
  private readonly room: Room;
  private readonly metrics: ServerPerformance;
  private readonly traffic: Traffic;
  private readonly slow: boolean;
  private readonly createClock: (() => Clock) | undefined;
  private readonly clientId = randomUUID();
  private resumeToken: string | undefined;
  private connection!: Connection;
  private socket = { readyState: 1, bufferedAmount: 0 };
  private pending: { at: number; tick: number } | null = null;
  private direction = false;
  readonly spectator: boolean;
  latest: MatchSnapshot | null = null;
  /** Forwards what a browser's bot worker would see; set for every peer of the mixed shard. */
  runner: ((message: BotRunnerWorkerRequest['message']) => void) | null = null;
  private assigned = false;

  constructor(
    registry: RoomRegistry, room: Room, metrics: ServerPerformance, traffic: Traffic, spectator: boolean, slow: boolean,
    createClock?: () => Clock,
  ) {
    this.registry = registry;
    this.room = room;
    this.metrics = metrics;
    this.traffic = traffic;
    this.spectator = spectator;
    this.slow = slow;
    this.createClock = createClock;
    this.connect();
  }

  private connect(): void {
    const socket = {
      OPEN: 1 as const, readyState: 1 as 0 | 1 | 2 | 3, bufferedAmount: 0,
      send: (payload: Buffer) => {
        const bytes = payload.byteLength;
        this.traffic.bytes += bytes;
        if (this.slow) socket.bufferedAmount += bytes;
        this.traffic.maxBufferedBytes = Math.max(this.traffic.maxBufferedBytes, socket.bufferedAmount);
      },
      terminate: () => {
        socket.readyState = 3;
        this.traffic.terminated++;
        this.connection.close();
      },
    };
    this.socket = socket;
    const send = createSocketSender(socket);
    this.connection = new Connection({
      registry: this.registry, now: Date.now, createClock: this.createClock ?? (() => this.metrics.createClock()),
    }, (message, encoded) => {
      send(message, encoded);
      if (socket.readyState === 1) this.receive(message);
    });
    this.command({
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: this.room.code,
      nickname: this.spectator ? 'Anon-60002' : 'Anon-60001', clientId: this.clientId,
      role: this.spectator ? 'spectator' : 'player',
      ...(this.resumeToken ? { resumeToken: this.resumeToken } : {}),
    });
  }

  private receive(message: ServerMessage): void {
    if (this.runner) this.feedRunner(message);
    if (message.type === 'joined') {
      this.resumeToken = message.resumeToken;
      // Every admitted socket offers to run bots, like a visible browser tab.
      if (this.runner) queueMicrotask(() => this.command({ type: 'botRunner', available: true }));
    }
    // Answer heartbeats like a browser, so presence holds beyond the five-second absence window.
    else if (message.type === 'ping') queueMicrotask(() => this.command({ type: 'pong', id: message.id }));
    else if (message.type === 'error') {
      this.traffic.errors++;
      this.traffic.errorCodes[message.code] = (this.traffic.errorCodes[message.code] ?? 0) + 1;
      if (this.traffic.errorSamples.length < 3) this.traffic.errorSamples.push(message.message);
    } else if (message.type === 'snapshot') {
      this.latest = message.snapshot;
      this.traffic.snapshots++;
      if (this.pending && message.snapshot.tick > this.pending.tick) {
        this.traffic.dispatchLatency.add(performance.now() - this.pending.at);
        this.pending = null;
      }
    }
  }

  /** Only the assigned peer streams snapshots to the planner; the rest send the round and Tactics states. */
  private feedRunner(message: ServerMessage): void {
    if (message.type === 'botAssignment') {
      this.assigned = message.seats.length > 0;
      this.runner!(message);
    } else if (message.type === 'started' || message.type === 'tacticsState' || (message.type === 'snapshot' && this.assigned)) {
      this.runner!(message);
    }
  }

  command(message: ClientMessage): void {
    // Mirrors SocketServer, which attributes each inbound message's handling to this section.
    if (this.socket.readyState === 1) measureBlocking('socketMessage', () => this.connection.handle(message));
  }

  /** SocketServer's once-a-second sweep: sends the ping a browser would answer. */
  heartbeat(): void {
    if (this.socket.readyState === 1) this.connection.heartbeat();
  }

  drive(): void {
    const snapshot = this.latest;
    if (this.spectator || !snapshot || snapshot.finished || this.socket.readyState !== 1) return;
    this.pending ??= { at: performance.now(), tick: snapshot.tick };
    this.direction = !this.direction;
    this.command({ type: 'input', matchId: snapshot.matchId, actions: [this.direction ? 'moveLeft' : 'moveRight'] });
  }

  reconnect(): void {
    if (this.socket.readyState !== 1) return;
    this.close();
    this.connect();
    this.traffic.resumed++;
  }

  close(): void {
    this.socket.readyState = 3;
    this.connection.close();
  }
}

export async function createReplayFixture(gameMode: 'ultra' | 'marathon' = 'ultra'): Promise<SoloScoreSubmission> {
  const config = soloMatchConfig({ gameMode, seed: 4242 });
  config.boards[0].players[0].bot = { difficulty: 'hard' };
  const match = new Match(config);
  const recorder = new MatchReplayRecorder(config, maxTicksFor(gameMode));
  match.setRecorder(recorder);
  const bots = new BotDirector(config);
  let snapshot = match.snapshot();
  while (!snapshot.finished && snapshot.tick < maxTicksFor(gameMode)) {
    for (const input of bots.observe(snapshot)) match.enqueue(input.playerId, input.actions);
    snapshot = match.advance().snapshot;
    if (snapshot.tick % 500 === 0) await yieldToLoop();
  }
  const replay = recorder.finish(snapshot.tick);
  const stats = snapshot.boards[0].stats;
  return {
    rulesVersion: scoreRulesVersionFor(gameMode, 'solo'),
    playerId: 'benchmark-fixture', name: 'Benchmark', gameMode, seed: config.seed, softDropMultiplier: 20,
    totalTicks: replay.totalTicks, frames: replay.frames,
    claim: { score: stats.score, lines: stats.lines, elapsedTicks: stats.elapsedTicks },
  };
}

export function benchmarkReplay(fixture: SoloScoreSubmission, iterations = 5) {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 20) throw new Error('Invalid benchmark iteration count');
  const config = soloMatchConfig({ gameMode: fixture.gameMode, seed: fixture.seed, gameConfig: {
    softDropMultiplier: fixture.softDropMultiplier, rotationMode: fixture.rotationMode ?? 'srs',
  } });
  const frames = new Map<number, typeof fixture.frames>();
  for (const frame of fixture.frames) {
    const queued = frames.get(frame.tick) ?? [];
    queued.push(frame);
    frames.set(frame.tick, queued);
  }
  const snapshots = new Samples();
  const headless = new Samples();
  const run = (withoutSnapshots: boolean, measure: boolean) => {
    const startedAt = performance.now();
    const match = new Match(config);
    for (let tick = 1; tick <= fixture.totalTicks; tick++) {
      for (const frame of frames.get(tick) ?? []) match.enqueue('p1', frame.actions);
      if (withoutSnapshots) match.step();
      else match.advance();
      if (match.finished) break;
    }
    const snapshot = match.snapshot();
    if (measure) (withoutSnapshots ? headless : snapshots).add(performance.now() - startedAt);
    return snapshot;
  };
  const expected = run(false, false);
  assert.deepEqual(run(true, false), expected);
  for (let iteration = 0; iteration < iterations; iteration++) {
    for (const withoutSnapshots of iteration % 2 === 0 ? [false, true] : [true, false]) {
      assert.deepEqual(run(withoutSnapshots, true), expected);
    }
  }
  return {
    kind: 'replayBenchmark', gameMode: fixture.gameMode, ticks: expected.tick, frames: fixture.frames.length,
    snapshots: snapshots.snapshot(), headless: headless.snapshot(),
  };
}

function isBoundedInteger(value: number, minimum: number, maximum: number): boolean {
  return Number.isInteger(value) && value >= minimum && value <= maximum;
}

function assertCapacityScenario(scenario: CapacityScenario, durationMs: number, fixture?: SoloScoreSubmission): void {
  if (!isBoundedInteger(durationMs, 100, 30_000) ||
    !isBoundedInteger(scenario.rooms, 1, 16) ||
    !isBoundedInteger(scenario.humans, 0, 4) ||
    !isBoundedInteger(scenario.bots, 0, 4) ||
    !isBoundedInteger(scenario.humans + scenario.bots, 2, 4) ||
    !isBoundedInteger(scenario.spectators, 0, 5) ||
    (scenario.humans === 0 && scenario.spectators === 0) ||
    !isBoundedInteger(scenario.verificationJobs ?? 0, 0, 4) ||
    (scenario.verificationJobs && !fixture)) throw new Error('Invalid bounded capacity scenario');
}

interface CapacityClients {
  peers: SimulatedPeer[];
  rooms: Room[];
  hosts: SimulatedPeer[];
}

function startCapacityRooms(
  scenario: CapacityScenario,
  registry: RoomRegistry,
  metrics: ServerPerformance,
  traffic: Traffic,
  { peers, rooms, hosts }: CapacityClients,
): void {
  for (let index = 0; index < scenario.rooms; index++) {
    const room = registry.create();
    rooms.push(room);
    const open = (spectator: boolean, slow = false) => {
      const peer = new SimulatedPeer(registry, room, metrics, traffic, spectator, slow);
      peers.push(peer);
      return peer;
    };
    const host = open(scenario.humans === 0);
    hosts.push(host);
    host.command({ type: 'configure', settings: {
      matchMode: scenario.matchMode, gameMode: 'marathon', extended: scenario.matchMode === 'coop', powers: false,
    }, lobbyRevision: room.lobbyRevision });
    const humans = scenario.humans > 0 ? [host] : [];
    for (let human = 1; human < scenario.humans; human++) humans.push(open(false));
    for (let bot = 0; bot < scenario.bots; bot++) {
      host.command({ type: 'addBot', difficulty: scenario.difficulty ?? 'hard', lobbyRevision: room.lobbyRevision });
    }
    for (let spectator = scenario.humans === 0 ? 1 : 0; spectator < scenario.spectators; spectator++) {
      open(true, scenario.slowReaders ?? false);
    }
    for (const human of humans) human.command({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    host.command({ type: 'start', lobbyRevision: room.lobbyRevision });
    assert.equal(room.phase, 'playing', 'Benchmark room did not start');
  }
}

export async function runCapacityScenario(scenario: CapacityScenario, durationMs: number, fixture?: SoloScoreSubmission) {
  assertCapacityScenario(scenario, durationMs, fixture);
  const registry = new RoomRegistry({
    shardId: 0, randomInt: (bound) => bound === 0x7fffffff ? 4242 : randomInt(bound), token: randomUUID, now: Date.now,
  });
  const metrics = new ServerPerformance(() => registry.load());
  const queue = new VerificationQueue(4, metrics.observeVerification);
  const traffic: Traffic = { bytes: 0, snapshots: 0, terminated: 0, errors: 0, resumed: 0, maxBufferedBytes: 0, dispatchLatency: new Samples(), errorCodes: {}, errorSamples: [] };
  const peers: SimulatedPeer[] = [];
  const rooms: Room[] = [];
  const hosts: SimulatedPeer[] = [];
  let driving: ReturnType<typeof setInterval> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  const jobs: Array<Promise<unknown>> = [];
  const beforeCpu = process.cpuUsage();
  try {
    startCapacityRooms(scenario, registry, metrics, traffic, { peers, rooms, hosts });
    driving = setInterval(() => { for (const peer of peers) peer.drive(); }, 100);
    if (scenario.reconnect) reconnect = setTimeout(() => { for (const peer of peers) peer.reconnect(); }, durationMs / 2);
    for (let index = 0; index < (scenario.verificationJobs ?? 0); index++) {
      const job = queue.run(() => verifyRun(fixture!, { budgetMs: 2_000, now: performance.now.bind(performance) }));
      assert.ok(job);
      jobs.push(job);
    }
    const results = Promise.allSettled(jobs);
    await new Promise<void>((done) => setTimeout(done, durationMs));
    const verification = await results;
    const cpu = process.cpuUsage(beforeCpu);
    const measured = metrics.snapshot();
    return {
      ...measured,
      kind: 'capacityBenchmark', name: scenario.name, requestedDurationMs: durationMs,
      measurement: 'in-process server, simulated clients and unsent-byte buffers; no TCP/TLS or browser rendering',
      traffic: { ...traffic, dispatchLatency: traffic.dispatchLatency.snapshot() },
      cpuMs: (cpu.user + cpu.system) / 1_000,
      matchTicks: hosts.map((host) => host.latest?.tick ?? 0),
      verification: { metrics: measured.verification, results: verification },
    };
  } finally {
    if (driving) clearInterval(driving);
    if (reconnect) clearTimeout(reconnect);
    await Promise.allSettled(jobs);
    for (const room of rooms) registry.delete(room.code);
    for (const peer of peers) peer.close();
    metrics.dispose();
  }
}

/** One room of the mixed shard: who plays it, and how. */
interface MixedRoom {
  name: string;
  settings: Record<string, unknown>;
  humans: number;
  bots: number;
  difficulty: BotDifficulty;
  /** Human spectators; a room with no playing human needs two to start. */
  spectators: number;
  /** Players disconnect once started, so a CPU substitute takes every turn of their seat too. */
  humansLeave?: boolean;
}

/** Every kind of main-thread work a busy shard does, at once, in one in-process shard. */
const MIXED_ROOMS: readonly MixedRoom[] = [
  { name: 'hard-versus', settings: { matchMode: 'versus', gameMode: 'marathon', extended: false, powers: false }, humans: 1, bots: 3, difficulty: 'hard', spectators: 1 },
  { name: 'hard-versus-2', settings: { matchMode: 'versus', gameMode: 'marathon', extended: false, powers: false }, humans: 1, bots: 3, difficulty: 'hard', spectators: 1 },
  { name: 'ace-wide-coop', settings: { matchMode: 'coop', gameMode: 'marathon', extended: true, powers: false }, humans: 1, bots: 3, difficulty: 'ace', spectators: 1 },
  { name: 'ace-team-war', settings: { matchMode: 'teamWar', gameMode: 'marathon', extended: false, powers: false }, humans: 0, bots: 4, difficulty: 'ace', spectators: 2 },
  { name: 'six-player-war', settings: { matchMode: 'versusWar', gameMode: 'cosmic', extended: false, powers: true }, humans: 1, bots: 5, difficulty: 'hard', spectators: 1 },
  { name: 'tactics-cpus', settings: { matchMode: 'versus', gameMode: 'marathon', extended: false, powers: false, tactics: { length: 'quick' } }, humans: 1, bots: 3, difficulty: 'ace', spectators: 2, humansLeave: true },
];

export interface MixedShardOptions {
  durationMs: number;
  /** Uploads replayed through the real Leaderboard, its hashing and the worker verifier. */
  uploads: readonly SoloScoreSubmission[];
  uploadEveryMs?: number;
  worker: { entry: string | URL; execArgv?: string[] };
  /** Plans every room's CPU seats, standing in for the players' browsers that do it in production. */
  botWorker: { entry: string | URL; execArgv?: string[] };
}

/**
 * Runs the mixed shard and reports where main-thread time went: per-section counts, totals, maxima
 * and stalls from the same attribution production logs, with event-loop delay and room clock health.
 */
export async function runMixedShard(options: MixedShardOptions) {
  const { durationMs } = options;
  if (!isBoundedInteger(durationMs, 1_000, 120_000)) throw new Error('Mixed shard duration must be 1-120 seconds');
  const registry = new RoomRegistry({
    shardId: 0, randomInt: (bound) => bound === 0x7fffffff ? 4242 : randomInt(bound), token: randomUUID, now: Date.now,
  });
  const metrics = new ServerPerformance(() => registry.load());
  const shard = new ShardMetrics();
  const createClock = () => shard.createClock((observe) => metrics.createClock(observe));
  const traffic: Traffic = { bytes: 0, snapshots: 0, terminated: 0, errors: 0, resumed: 0, maxBufferedBytes: 0, dispatchLatency: new Samples(), errorCodes: {}, errorSamples: [] };
  const verifier = new WorkerVerifier({
    entry: options.worker.entry, budgetMs: verificationBudgetMs, wallFactor: 6,
    warmUp: () => verifierWarmUpRun(), keepWarmMs: 60_000,
    ...(options.worker.execArgv ? { workerOptions: { execArgv: options.worker.execArgv } } : {}),
  });
  const leaderboard = new Leaderboard({
    store: new MemoryScoreStore(), queue: new VerificationQueue(4), now: Date.now, cacheMs: 10_000, budgetMs: 2_000, verifier,
  });
  const peers: SimulatedPeer[] = [];
  // The players' browsers: one worker thread plans every room's CPU seats, off the measured event loop.
  const planner = new Worker(options.botWorker.entry, options.botWorker.execArgv ? { execArgv: options.botWorker.execArgv } : {});
  const runnerPeers = new Map<string, SimulatedPeer>();
  planner.on('message', ({ key, replies }: { key: string; replies: ClientMessage[] }) => {
    const peer = runnerPeers.get(key);
    for (const reply of replies) peer?.command(reply);
  });
  const rooms: Room[] = [];
  const uploads: Array<Promise<unknown>> = [];
  const outcomes = new Map<string, number>();
  const rematches: Array<() => void> = [];
  let rounds = 0;
  let driving: ReturnType<typeof setInterval> | undefined;
  let uploading: ReturnType<typeof setInterval> | undefined;
  verifier.start();
  // Same monitor and probe as a shard; logs stay silent here because the benchmark never configures logging.
  blocking.drain();
  blocking.start();
  try {
    for (const spec of MIXED_ROOMS) {
      const room = registry.create();
      rooms.push(room);
      const open = (spectator: boolean) => {
        const peer = new SimulatedPeer(registry, room, metrics, traffic, spectator, false, createClock);
        const key = `peer-${peers.length}`;
        runnerPeers.set(key, peer);
        peer.runner = (message) => planner.postMessage({ key, message } satisfies BotRunnerWorkerRequest);
        // The constructor's join ran before the hook existed; offer now, as a browser does once admitted.
        peer.command({ type: 'botRunner', available: true });
        peers.push(peer);
        return peer;
      };
      const host = open(spec.humans === 0);
      host.command({ type: 'configure', settings: spec.settings as never, lobbyRevision: room.lobbyRevision });
      const humans = spec.humans > 0 ? [host] : [];
      for (let human = 1; human < spec.humans; human++) humans.push(open(false));
      for (let bot = 0; bot < spec.bots; bot++) host.command({ type: 'addBot', difficulty: spec.difficulty, lobbyRevision: room.lobbyRevision });
      for (let spectator = spec.humans === 0 ? 1 : 0; spectator < spec.spectators; spectator++) open(true);
      for (const human of humans) human.command({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
      host.command({ type: 'start', lobbyRevision: room.lobbyRevision });
      assert.equal(room.phase, 'playing', `Mixed shard room ${spec.name} did not start`);
      rounds++;
      if (spec.humansLeave) for (const human of humans) human.close();
      // A busy shard keeps playing: a finished real-time round goes straight into the next one.
      else rematches.push(() => {
        const finished = room.phase === 'results' ? room.roundId : null;
        if (!finished) return;
        host.command({ type: 'returnToLobby', matchId: finished });
        for (const human of humans) human.command({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
        host.command({ type: 'start', lobbyRevision: room.lobbyRevision });
        if (room.phase === 'playing') rounds++;
      });
    }
    let sweeps = 0;
    driving = setInterval(() => {
      for (const rematch of rematches) rematch();
      for (const peer of peers) peer.drive();
      if (++sweeps % 10 === 0) for (const peer of peers) peer.heartbeat();
    }, 100);
    let next = 0;
    const submit = () => {
      const fixture = options.uploads[next++ % options.uploads.length]!;
      // A fresh owner per upload, so each one is hashed, verified and stored rather than reconciled.
      const owner = `acct:${randomUUID().replaceAll('-', '').padEnd(43, 'x').slice(0, 43)}`;
      const body = JSON.stringify({ ...fixture, playerId: owner, name: 'BenchTag' });
      const submission = measureBlocking('requestJson', () => JSON.parse(body) as SoloScoreSubmission);
      const work = leaderboard.submit(submission, 'XX').then((result) => {
        const key = result.accepted ? 'accepted' : (result.code ?? result.reason ?? 'rejected');
        outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
      });
      uploads.push(work);
    };
    submit();
    uploading = setInterval(submit, options.uploadEveryMs ?? 3_000);
    await new Promise<void>((done) => setTimeout(done, durationMs));
    clearInterval(uploading);
    uploading = undefined;
    await Promise.allSettled(uploads);
    const sections = blocking.drain();
    const measured = metrics.snapshot();
    return {
      kind: 'mixedShardBenchmark', requestedDurationMs: durationMs,
      measurement: 'in-process server, simulated clients; main-thread attribution identical to production',
      rooms: MIXED_ROOMS.map((spec, index) => ({ name: spec.name, phase: rooms[index]!.phase })),
      rounds,
      eventLoop: measured.eventLoop,
      shard: shard.drain(),
      blocking: sections,
      uploads: Object.fromEntries(outcomes),
      traffic: { snapshots: traffic.snapshots, errors: traffic.errorCodes, errorSamples: traffic.errorSamples, dispatchLatency: traffic.dispatchLatency.snapshot() },
    };
  } finally {
    if (driving) clearInterval(driving);
    if (uploading) clearInterval(uploading);
    blocking.stop();
    await Promise.allSettled(uploads);
    for (const room of rooms) registry.delete(room.code);
    for (const peer of peers) peer.close();
    await planner.terminate();
    await verifier.dispose();
    shard.dispose();
    metrics.dispose();
  }
}

const WIRE_CASES = [
  { name: 'war-2', matchMode: 'versusWar', playerCount: 2, extended: false },
  { name: 'war-6', matchMode: 'versusWar', playerCount: 6, extended: false },
  { name: 'coop-wide-6', matchMode: 'coop', playerCount: 6, extended: true },
] as const;

/**
 * Sizes and costs of the room wire format on real Hard-bot snapshots: plain JSON against raw deflate at
 * levels 1 and 6, Node zlib against fflate for encoding, and fflate inflate for the browser's decode.
 */
export async function runWireBenchmark(samplesPerCase = 60, repeats = 40) {
  if (!isBoundedInteger(samplesPerCase, 1, 200) || !isBoundedInteger(repeats, 1, 200)) throw new Error('Invalid wire benchmark bounds');
  const mean = (values: readonly number[]) => values.reduce((total, value) => total + value, 0) / values.length;
  const time = (run: () => unknown) => {
    const startedAt = performance.now();
    for (let index = 0; index < repeats; index++) run();
    return (performance.now() - startedAt) * 1000 / repeats;
  };
  const results = [];
  for (const wireCase of WIRE_CASES) {
    const config = localMatchConfig({ ...wireCase, powers: false, seed: 4242, gameMode: 'marathon' });
    for (const board of config.boards) for (const player of board.players) player.bot = { difficulty: 'hard' };
    const match = new Match(config);
    const bots = new BotDirector(config);
    const messages: ServerMessage[] = [];
    let snapshot = match.snapshot();
    while (messages.length < samplesPerCase && !snapshot.finished) {
      for (const input of bots.observe(snapshot)) match.enqueue(input.playerId, input.actions);
      const step = match.advance();
      snapshot = step.snapshot;
      if (snapshot.tick >= 1800 && snapshot.tick % (10 * SNAPSHOT_EVERY_TICKS) === 0) {
        messages.push({ type: 'snapshot', snapshot, events: step.events });
      }
      if (snapshot.tick % 500 === 0) await yieldToLoop();
    }
    const json = messages.map(serverMessageJson);
    const level1 = json.map((text) => deflateRawSync(Buffer.from(text), { level: 1 }));
    const level6 = json.map((text) => deflateRawSync(Buffer.from(text), { level: 6 }));
    for (const [index, frame] of level1.entries()) assert.equal(decodeWireText(frame), json[index]);
    results.push({
      name: wireCase.name, samples: messages.length, lastTick: snapshot.tick,
      bytes: { json: mean(json.map((text) => Buffer.byteLength(text))), level1: mean(level1.map((frame) => frame.byteLength)),
        level6: mean(level6.map((frame) => frame.byteLength)) },
      encodeUs: {
        json: mean(messages.map((message) => time(() => Buffer.from(serverMessageJson(message))))),
        zlibLevel1: mean(json.map((text) => time(() => deflateRawSync(Buffer.from(text), { level: 1 })))),
        zlibLevel6: mean(json.map((text) => time(() => deflateRawSync(Buffer.from(text), { level: 6 })))),
        fflateLevel1: mean(json.map((text) => time(() => encodeWireText(text)))),
      },
      decodeUs: {
        jsonParse: mean(json.map((text) => time(() => JSON.parse(text)))),
        fflateInflate: mean(level1.map((frame) => time(() => decodeWireText(frame)))),
      },
    });
  }
  const input: ClientMessage = { type: 'input', matchId: randomUUID(), actions: ['moveLeft', 'moveLeft', 'rotateCw', 'hardDrop'] };
  const inputJson = JSON.stringify(input);
  const inputFrame = encodeWireText(inputJson);
  return {
    kind: 'wireBenchmark', repeats, cases: results,
    input: { json: Buffer.byteLength(inputJson), level1: inputFrame.byteLength,
      fflateEncodeUs: time(() => encodeWireText(inputJson)), fflateDecodeUs: time(() => decodeWireText(inputFrame)) },
  };
}

const DELTA_CASES = [
  { name: 'war-2', matchMode: 'versusWar', playerCount: 2, extended: false, powers: false, gameMode: 'marathon' },
  { name: 'powers-6', matchMode: 'versusWar', playerCount: 6, extended: false, powers: true, gameMode: 'marathon' },
  { name: 'coop-wide-6', matchMode: 'coop', playerCount: 6, extended: true, powers: false, gameMode: 'marathon' },
  { name: 'team-war', matchMode: 'teamWar', playerCount: 4, extended: false, powers: false, gameMode: 'marathon' },
  { name: 'cosmic-versus-2', matchMode: 'versus', playerCount: 2, extended: false, powers: false, gameMode: 'cosmic' },
  { name: 'architect-coop-3', matchMode: 'coop', playerCount: 3, extended: false, powers: false, gameMode: 'architect' },
] as const;

/**
 * Consecutive real Hard-bot broadcasts sent as full snapshots against deltas with a full snapshot
 * every SNAPSHOT_KEYFRAME_EVERY: compressed bytes, the shard's encode work and the page's decode work.
 */
export async function runDeltaBenchmark(broadcasts = 400, repeats = 20) {
  const mean = (values: readonly number[]) => values.reduce((total, value) => total + value, 0) / values.length;
  const time = (run: () => unknown) => {
    const startedAt = performance.now();
    for (let index = 0; index < repeats; index++) run();
    return (performance.now() - startedAt) * 1000 / repeats;
  };
  const results = [];
  for (const { name, ...options } of DELTA_CASES) {
    const config = localMatchConfig({ ...options, seed: 4242 });
    for (const board of config.boards) for (const player of board.players) player.bot = { difficulty: 'hard' };
    const match = new Match(config);
    const bots = new BotDirector(config);
    const messages: Array<{ snapshot: MatchSnapshot; events: BoardEvents[] }> = [];
    let pending: BoardEvents[][] = [];
    let snapshot = match.snapshot();
    while (messages.length < broadcasts && !snapshot.finished) {
      for (const input of bots.observe(snapshot)) match.enqueue(input.playerId, input.actions);
      const step = match.advance();
      snapshot = step.snapshot;
      pending.push(step.events);
      if (snapshot.tick % SNAPSHOT_EVERY_TICKS !== 0) continue;
      if (snapshot.tick >= 1800) messages.push({ snapshot, events: mergeEvents(pending) });
      pending = [];
      if (snapshot.tick % 500 === 0) await yieldToLoop();
    }
    const fullBytes: number[] = [];
    const sentBytes: number[] = [];
    const serverFull: number[] = [];
    const serverSent: number[] = [];
    const clientFull: number[] = [];
    const clientSent: number[] = [];
    for (const [index, message] of messages.entries()) {
      const full: ServerMessage = { type: 'snapshot', snapshot: message.snapshot, events: message.events };
      const fullFrame = encodeServerMessage(full);
      const fullServer = time(() => encodeServerMessage(full));
      const fullClient = time(() => {
        const parsed = JSON.parse(decodeWireText(fullFrame)) as { snapshot: { boards: Array<{ cells: string; dimensions: { width: number; height: number } }> } };
        for (const board of parsed.snapshot.boards) decodeSnapshotCells(board.cells, board.dimensions);
      });
      fullBytes.push(fullFrame.byteLength);
      serverFull.push(fullServer);
      clientFull.push(fullClient);
      const base = index % SNAPSHOT_KEYFRAME_EVERY === 0 ? null : messages[index - 1]!.snapshot;
      const encodeDelta = () => {
        const delta = base && diffSnapshot(base, message.snapshot);
        return delta ? encodeServerMessage({ type: 'snapshotDelta', delta, events: message.events }) : null;
      };
      const deltaFrame = encodeDelta();
      if (!base || !deltaFrame) {
        sentBytes.push(fullFrame.byteLength);
        serverSent.push(fullServer);
        clientSent.push(fullClient);
        continue;
      }
      const decodeDelta = () => applySnapshotDelta(base, (JSON.parse(decodeWireText(deltaFrame)) as { delta: SnapshotDelta }).delta);
      assert.deepEqual(decodeDelta(), message.snapshot);
      sentBytes.push(deltaFrame.byteLength);
      serverSent.push(time(encodeDelta));
      clientSent.push(time(decodeDelta));
    }
    const kbPerSecond = (bytes: number[]) => Math.round(mean(bytes) * 20 / 102.4) / 10;
    results.push({
      kind: 'deltaBenchmark', name, broadcasts: messages.length,
      bytes: { full: Math.round(mean(fullBytes)), withDeltas: Math.round(mean(sentBytes)) },
      kbPerSecond: { full: kbPerSecond(fullBytes), withDeltas: kbPerSecond(sentBytes) },
      serverUs: { full: Math.round(mean(serverFull)), withDeltas: Math.round(mean(serverSent)) },
      clientUs: { full: Math.round(mean(clientFull)), withDeltas: Math.round(mean(clientSent)) },
    });
  }
  return results;
}

/** The committed real human touch Daily Marathon, offered as an ordinary solo Marathon upload. */
export function humanMarathonUpload(): SoloScoreSubmission {
  const recording = JSON.parse(readFileSync(new URL('./scores/__fixtures__/human-daily-marathon.json', import.meta.url), 'utf8')) as {
    challenge: { seed: number }; softDropMultiplier: number; rotationMode: 'srs' | 'stable'; totalTicks: number;
    frames: SoloScoreSubmission['frames']; expected: { score: number; lines: number; elapsedTicks: number };
  };
  return {
    rulesVersion: scoreRulesVersionFor('marathon', 'solo'), playerId: 'benchmark-human', name: 'Benchmark',
    gameMode: 'marathon', seed: recording.challenge.seed, softDropMultiplier: recording.softDropMultiplier,
    rotationMode: recording.rotationMode, totalTicks: recording.totalTicks, frames: recording.frames,
    claim: { score: recording.expected.score, lines: recording.expected.lines, elapsedTicks: recording.expected.elapsedTicks },
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    scenario: { type: 'string', default: 'all' },
    duration: { type: 'string', default: '5000' },
    long: { type: 'boolean', default: false },
    // A bundled verifier for runs outside the source tree, such as on a shard over SSH.
    worker: { type: 'string' },
    // The CPU planner standing in for players' browsers, bundled for the same kind of run.
    'bot-worker': { type: 'string' },
  } });
  const durationMs = Number(values.duration);
  console.log(JSON.stringify({ kind: 'benchmarkEnvironment', node: process.version, platform: platform(), cpu: cpus()[0]?.model, parallelism: availableParallelism() }));
  if (values.scenario === 'wire') {
    console.log(JSON.stringify(await runWireBenchmark()));
    return;
  }
  if (values.scenario === 'delta') {
    for (const result of await runDeltaBenchmark()) console.log(JSON.stringify(result));
    return;
  }
  if (values.scenario === 'mixed') {
    const uploads = [humanMarathonUpload(), await createReplayFixture('marathon'), await createReplayFixture('ultra')];
    const worker = values.worker
      ? { entry: resolve(values.worker) }
      : { entry: new URL('./scores/verifyWorker.ts', import.meta.url), execArgv: ['--import', 'tsx'] };
    const botWorker = values['bot-worker']
      ? { entry: resolve(values['bot-worker']) }
      : { entry: new URL('./benchmark/botRunnerWorker.ts', import.meta.url), execArgv: ['--import', 'tsx'] };
    console.log(JSON.stringify(await runMixedShard({ durationMs, uploads, worker, botWorker })));
    return;
  }
  if (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 30_000) throw new Error('Duration must be 100-30000 milliseconds');
  const scenarios = CAPACITY_SCENARIOS.filter((scenario) => values.scenario === 'all' || values.scenario === scenario.name);
  if (scenarios.length === 0 && values.scenario !== 'replay') throw new Error('Unknown capacity scenario');
  const fixture = await createReplayFixture(values.long ? 'marathon' : 'ultra');
  console.log(JSON.stringify(benchmarkReplay(fixture)));
  for (const scenario of scenarios) console.log(JSON.stringify(await runCapacityScenario(scenario, durationMs, fixture)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}