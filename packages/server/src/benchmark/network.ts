import { monitorEventLoopDelay } from 'node:perf_hooks';
import { basename, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { validateCreatedRoom, validateHealthStatus, validateTournamentCatalog } from '@neonfall/contract/validators';
import type { HealthStatus, TournamentCatalog } from '@neonfall/contract/types';
import { NETWORK_PROTOCOL_VERSION, shardOf } from '@neonfall/core/net';
import { Samples } from '../performance';
import { NetworkPeer } from './networkPeer';
import { readAzureMetrics } from './azureMetrics';
import { isLocalTarget, parseNetworkOptions, validateNetworkOptions, type NetworkOptions } from './networkOptions';

const REQUEST_TIMEOUT_MS = 5_000;
const HEALTH_INTERVAL_MS = 5_000;
const TOURNAMENT_INTERVAL_MS = 30_000;

export function assertHealth(health: unknown, options: NetworkOptions, previous?: HealthStatus): asserts health is HealthStatus {
  if (!validateHealthStatus(health) || health.shard !== options.shard || !health.accepting || health.ready === false
    || (health.state !== undefined && health.state !== 'ready')
    || health.minProtocolVersion > NETWORK_PROTOCOL_VERSION || health.protocolVersion < NETWORK_PROTOCOL_VERSION) {
    throw new Error('Target is not a ready compatible shard');
  }
  if (!isLocalTarget(new URL(options.target))) {
    const instance = new URL(options.target).hostname.split('.')[0].split('-')[1];
    if (health.instance !== instance || !health.generation || health.ready !== true || health.state !== 'ready') {
      throw new Error('Target ownership could not be confirmed');
    }
  }
  if (previous && (health.version !== previous.version || health.generation !== previous.generation || health.instance !== previous.instance
    || (health.uptimeSeconds !== undefined && previous.uptimeSeconds !== undefined && health.uptimeSeconds < previous.uptimeSeconds))) {
    throw new Error('Target restarted or changed ownership/build');
  }
}

export function assertTournamentWindow(catalog: TournamentCatalog, options: NetworkOptions): void {
  if (catalog.tournaments.some((entry) => entry.hostShard === options.shard && (entry.status === 'running'
    || ((entry.status === 'registration' || entry.status === 'scheduled')
      && entry.startsAt <= catalog.serverNow + options.durationSeconds * 1_000 + 20 * 60_000
      && entry.startsAt > catalog.serverNow - 5 * 60_000)))) throw new Error('Target has a running or upcoming tournament');
}

export async function jsonRequest(options: NetworkOptions, path: string, signal: AbortSignal, method = 'GET'): Promise<unknown> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  let response: Response;
  try {
    response = await fetch(new URL(path, options.target), { method, signal: requestSignal, redirect: 'error',
      headers: { Origin: options.origin }, credentials: 'omit', cache: 'no-store' });
  } catch { throw new Error('HTTP request failed or timed out'); }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP request rejected (${response.status})`);
  }
  if (!response.body) throw new Error('Empty HTTP response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 256 * 1024) throw new Error('Oversized HTTP response');
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch { throw new Error('Invalid or incomplete HTTP response'); }
  finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

interface LoadRoom {
  peers: [NetworkPeer, NetworkPeer];
  busy: boolean;
}

export interface NetworkCoordination {
  inventory: (health: HealthStatus, signal: AbortSignal) => Promise<void>;
  beforeCreate: (signal: AbortSignal) => Promise<void>;
  created: (code: string, signal: AbortSignal) => Promise<void>;
  ready: (signal: AbortSignal) => Promise<number>;
  cleanup: (signal: AbortSignal) => Promise<boolean>;
}

async function startRound(room: LoadRoom, options: NetworkOptions, signal: AbortSignal): Promise<void> {
  const [host, guest] = room.peers;
  await host.waitFor(() => host.room?.phase === 'lobby' && host.room.players.filter((player) => !player.spectator).length === 2, signal);
  const revision = host.room!.lobbyRevision;
  await guest.waitFor(() => guest.room?.lobbyRevision === revision && guest.room.phase === 'lobby', signal);
  for (const peer of room.peers) peer.send({ type: 'ready', ready: true, lobbyRevision: revision });
  await host.waitFor(() => host.room!.players.filter((player) => !player.spectator).every((player) => player.ready), signal);
  const rounds = host.rounds;
  host.send({ type: 'start', lobbyRevision: revision });
  await Promise.all(room.peers.map((peer) => peer.waitFor(() => peer.rounds > rounds && peer.snapshot !== null, signal)));
  if (host.snapshot?.matchMode !== options.matchMode) throw new Error('Wrong match workload');
}

export async function runNetworkBenchmark(raw: NetworkOptions, settings: {
  signal?: AbortSignal;
  report?: (value: unknown) => void;
  coordination?: NetworkCoordination;
} = {}) {
  const options = validateNetworkOptions(raw);
  const plan = { kind: 'networkBenchmarkPlan' as const, ...options, playersPerRoom: 2, sockets: options.rooms * 2,
    gameMode: 'marathon', clientPlanner: 'hard, at public snapshot cadence', serverBots: 0,
    maxDurationSeconds: options.durationSeconds, dryRun: !options.run };
  if (!options.run) return plan;
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const cpuStart = process.cpuUsage();
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const stop = new AbortController();
  const deadline = new Error('Duration reached');
  let deadlineTimer = setTimeout(() => stop.abort(deadline), (settings.coordination ? 900 : options.durationSeconds) * 1_000);
  const cancel = () => stop.abort(new Error('Cancelled'));
  settings.signal?.addEventListener('abort', cancel, { once: true });
  if (settings.signal?.aborted) cancel();
  const signal = stop.signal;
  let failure: string | null = null;
  const fail = (error: Error) => {
    if (signal.aborted) return;
    failure = error.message;
    stop.abort(error);
  };
  const peers: NetworkPeer[] = [];
  const rooms: LoadRoom[] = [];
  const jobs = new Set<Promise<void>>();
  const healthRtt = new Samples();
  let initial: HealthStatus | undefined;
  let creations = 0;
  let uncertainCreation = false;
  let cleanupConfirmed = false;
  let allSocketsClosedGracefully = true;
  let afterRooms: number | null = null;
  let preflightPassed = false;
  const readHealth = async (checkSignal: AbortSignal) => {
    const at = performance.now();
    const value = await jsonRequest(options, '/health', checkSignal);
    healthRtt.add(performance.now() - at);
    assertHealth(value, options, initial);
    return value;
  };
  const checkTournaments = async () => {
    const value = await jsonRequest(options, '/tournaments', signal);
    if (!validateTournamentCatalog(value)) throw new Error('Invalid tournament catalog');
    assertTournamentWindow(value, options);
  };
  try {
    signal.throwIfAborted();
    initial = await readHealth(signal);
    if (settings.coordination) await settings.coordination.inventory(initial, signal);
    else if (initial.rooms !== 0) throw new Error('Target already has rooms; use a quiet window');
    await checkTournaments();
    preflightPassed = true;
    settings.report?.({ ...plan, kind: 'networkBenchmarkStart', startedAt, health: initial });
    for (let index = 0; index < options.rooms; index++) {
      signal.throwIfAborted();
      if (index > 0) await delay(1_000, undefined, { signal });
      await settings.coordination?.beforeCreate(signal);
      uncertainCreation = true;
      const created = await jsonRequest(options, '/rooms?visibility=private&playerLimit=2', signal, 'POST');
      if (!validateCreatedRoom(created) || created.shard !== options.shard || shardOf(created.code) !== options.shard || created.maxPlayers !== 2) {
        throw new Error('Invalid room creation response');
      }
      creations++;
      uncertainCreation = false;
      await settings.coordination?.created(created.code, signal);
      signal.throwIfAborted();
      const host = new NetworkPeer(options, created.code, fail);
      peers.push(host);
      await host.waitFor(() => host.joined, signal);
      host.send({ type: 'configure', lobbyRevision: host.room!.lobbyRevision, settings: {
        matchMode: options.matchMode, gameMode: 'marathon', powers: false, extended: false, playerLimit: 2,
      } });
      await host.waitFor(() => host.room?.matchMode === options.matchMode && host.room.gameMode === 'marathon' && host.room.playerLimit === 2, signal);
      signal.throwIfAborted();
      const guest = new NetworkPeer(options, created.code, fail);
      peers.push(guest);
      await guest.waitFor(() => guest.joined, signal);
      const room: LoadRoom = { peers: [host, guest], busy: true };
      rooms.push(room);
      await startRound(room, options, signal);
      room.busy = false;
      settings.report?.({ kind: 'networkBenchmarkRoom', room: index + 1, code: created.code, canaryRole: 'spectator' });
    }
    if (settings.coordination) {
      const remainingMs = await settings.coordination.ready(signal);
      if (!Number.isFinite(remainingMs) || remainingMs <= 0 || remainingMs > options.durationSeconds * 1_000) throw new Error('Invalid measurement barrier');
      clearTimeout(deadlineTimer);
      deadlineTimer = setTimeout(() => stop.abort(deadline), remainingMs);
    }
    let healthAt = performance.now();
    let tournamentsAt = healthAt;
    while (!signal.aborted) {
      for (const peer of peers) peer.checkProgress();
      for (const room of rooms) {
        const host = room.peers[0];
        if (room.busy || host.room?.phase !== 'results') continue;
        if (host.rounds >= 100) throw new Error('Round cap reached');
        room.busy = true;
        const job = (async () => {
          await delay(1_000, undefined, { signal });
          host.send({ type: 'returnToLobby', matchId: host.room!.roundId! });
          await startRound(room, options, signal);
          room.busy = false;
        })().catch((error: unknown) => { fail(error instanceof Error ? error : new Error('Rematch failed')); });
        jobs.add(job);
        void job.finally(() => jobs.delete(job));
      }
      if (performance.now() - healthAt >= HEALTH_INTERVAL_MS) {
        const health = await readHealth(signal);
        if (settings.coordination) await settings.coordination.inventory(health, signal);
        else if (health.rooms !== creations) throw new Error('Room inventory changed outside the benchmark');
        healthAt = performance.now();
        settings.report?.({ kind: 'networkBenchmarkProgress', elapsedSeconds: (healthAt - started) / 1_000,
          playing: rooms.filter((room) => !room.busy && room.peers[0].room?.phase === 'playing').length,
          peers: peers.map((peer) => peer.report()) });
      }
      if (performance.now() - tournamentsAt >= TOURNAMENT_INTERVAL_MS) {
        await checkTournaments();
        tournamentsAt = performance.now();
      }
      await delay(250, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) fail(error instanceof Error ? error : new Error('Benchmark failed'));
  } finally {
    clearTimeout(deadlineTimer);
    settings.signal?.removeEventListener('abort', cancel);
    if (!signal.aborted) stop.abort(new Error('Finished'));
    await Promise.allSettled(jobs);
    const closed = await Promise.allSettled(peers.map((peer) => peer.close()));
    allSocketsClosedGracefully = closed.every((result) => result.status === 'fulfilled' && result.value);
    if (preflightPassed) {
      try {
        if (settings.coordination) cleanupConfirmed = await settings.coordination.cleanup(AbortSignal.timeout(20_000)) && !uncertainCreation;
        else {
          afterRooms = (await readHealth(AbortSignal.timeout(REQUEST_TIMEOUT_MS))).rooms;
          cleanupConfirmed = afterRooms === 0 && !uncertainCreation;
        }
      } catch { cleanupConfirmed = false; }
    }
    loop.disable();
  }
  const elapsedMs = performance.now() - started;
  const cpu = process.cpuUsage(cpuStart);
  const productive = peers.length === options.rooms * 2 && peers.every((peer) => peer.pieces > 0);
  const reason = failure ?? (signal.reason === deadline ? 'Duration reached' : 'Cancelled');
  return {
    kind: 'networkBenchmarkResult' as const, target: options.target, shard: options.shard, startedAt,
    endedAt: new Date().toISOString(), elapsedSeconds: elapsedMs / 1_000, requestedRooms: options.rooms, createdRooms: creations,
    success: reason === 'Duration reached' && productive && cleanupConfirmed,
    reason, productive, cleanupConfirmed, allSocketsClosedGracefully, roomsAfterCleanup: afterRooms, uncertainCreation,
    health: initial, healthRequestMs: healthRtt.snapshot(), peers: peers.map((peer) => peer.report()),
    generator: { cpuPercentOfOneCore: (cpu.user + cpu.system) / (elapsedMs * 10), rssBytes: process.memoryUsage().rss,
      eventLoopP99Ms: loop.count ? loop.percentile(99) / 1e6 : null, eventLoopMaxMs: loop.count ? loop.max / 1e6 : null },
    limitations: 'Generator CPU is not Azure CPU. Snapshot/health timing is not input acknowledgement. Cleanup adds at most two seconds plus one five-second HTTP check; an unclaimed creation may require the server grace/sweep.',
  };
}

async function main() {
  if (process.argv.slice(2).length === 1 && process.argv[2] === '--help') {
    console.log('Network benchmark (dry run by default)\n' +
      '--target=<origin> --origin=<site origin> --shard=0 --rooms=1 --duration=180 --mode=war|versus\n' +
      '--run enables traffic; remote runs also require --confirm-target=<exact origin>.\n' +
      '--azure-plan=<container app resource ID> optionally reads the target app\'s Azure Monitor CPU/memory % through az login.\n' +
      'Limits: 1-6 two-player private guest rooms, 10-900 seconds including setup, no retries/failover.\n' +
      'Target must be empty with no running/upcoming tournament. See docs/performance.md.');
    return;
  }
  const options = parseNetworkOptions(process.argv.slice(2));
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (options.run && options.azurePlan) {
      const now = Date.now();
      const baseline = await readAzureMetrics(options.azurePlan, new Date(now - 120_000).toISOString(), new Date(now).toISOString(), abort.signal);
      console.log(JSON.stringify({ ...baseline, phase: 'baseline' }));
    }
    const result = await runNetworkBenchmark(options, { signal: abort.signal, report: (value) => console.log(JSON.stringify(value)) });
    console.log(JSON.stringify(result));
    if (result.kind === 'networkBenchmarkResult' && !result.success) process.exitCode = 1;
    if (result.kind === 'networkBenchmarkResult' && options.azurePlan && !abort.signal.aborted) {
      try {
        const metrics = await readAzureMetrics(options.azurePlan, result.startedAt, result.endedAt, abort.signal);
        console.log(JSON.stringify({ ...metrics, phase: 'load' }));
      } catch {
        console.log(JSON.stringify({ kind: 'azurePlanMetrics', phase: 'load', available: false,
          note: 'Azure metrics read failed. Do not rerun the workload to recover metrics; query this result timestamp window later.' }));
        process.exitCode = 1;
      }
    }
  } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}

if (process.argv[1] && basename(process.argv[1]) === 'network.ts' && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(() => { console.error('Invalid benchmark options or execution failure. See docs/performance.md for usage.'); process.exitCode = 1; });
}