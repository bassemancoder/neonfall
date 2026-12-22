import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { validateTournamentCatalog } from '@neonfall/contract/validators';
import type { HealthStatus } from '@neonfall/contract/types';
import { Coordination } from './coordination';
import { assertHealth, assertTournamentWindow, jsonRequest, runNetworkBenchmark } from './network';
import { validateNetworkOptions, type NetworkOptions } from './networkOptions';

interface Config {
  runId: string;
  worker: number;
  token: string;
  coordinator: string;
  expectedIps: string[];
  output: string;
  target: string;
  /** The site origin whose shard app `target` is. */
  origin: string;
  shard: number;
}

interface View {
  phase: string;
  stage: number;
  roomsPerWorker: number;
  remainingMs: number;
  failure: string | null;
  created: number;
  ready: number;
  done: number;
}

function options(config: Config, rooms = 6): NetworkOptions {
  return validateNetworkOptions({ target: config.target, shard: config.shard, origin: config.origin,
    rooms, durationSeconds: 120, matchMode: 'versusWar', run: true, confirmTarget: config.target });
}

async function call(config: Config, action: string, extra: Record<string, unknown> = {}, signal?: AbortSignal): Promise<View & { granted?: boolean; stages?: unknown[] }> {
  const response = await fetch(`${config.coordinator}/${action}`, { method: 'POST', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4_000)]) : AbortSignal.timeout(4_000),
    headers: { Authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ runId: config.runId, worker: config.worker, ...extra }) });
  if (!response.ok) throw new Error('Coordinator refused request');
  return await response.json() as View;
}

function summary(results: unknown[]) {
  return results.map((raw) => {
    const stage = raw as { games: number; startedAt: string; endedAt: string; workers: { result: Awaited<ReturnType<typeof runNetworkBenchmark>> }[] };
    const workers = stage.workers.map((entry) => entry.result).filter((entry) => entry?.kind === 'networkBenchmarkResult');
    const peers = workers.flatMap((entry) => entry.peers);
    return { games: stage.games, startedAt: stage.startedAt, endedAt: stage.endedAt,
      success: workers.length === 4 && workers.every((entry) => entry.success),
      cleanupConfirmed: workers.every((entry) => entry.cleanupConfirmed),
      pieces: peers.reduce((sum, peer) => sum + peer.pieces, 0), lines: peers.reduce((sum, peer) => sum + peer.lines, 0),
      receivedMB: peers.reduce((sum, peer) => sum + peer.bytesReceived, 0) / 1e6,
      tickRateMin: Math.min(...peers.map((peer) => peer.effectiveTickRate.average ?? 0)),
      snapshotP95MaxMs: Math.max(...peers.map((peer) => peer.snapshotGapMs.p95Ms)),
      snapshotP99MaxMs: Math.max(...peers.map((peer) => peer.snapshotGapMs.p99Ms)),
      snapshotMaxMs: Math.max(...peers.map((peer) => peer.snapshotGapMs.maxMs)),
      generatorCpuMax: Math.max(...workers.map((entry) => entry.generator.cpuPercentOfOneCore)) };
  });
}

async function coordinator(config: Config) {
  const pool = new Coordination();
  let initial: HealthStatus | undefined;
  let busy = false;
  let lastHealth = 0;
  let lastTournament = 0;
  const opts = { ...options(config), durationSeconds: 900 };
  const checkHealth = async () => {
    const phase = pool.phase;
    const health = await jsonRequest(opts, '/health', AbortSignal.timeout(5_000));
    assertHealth(health, opts, initial);
    initial ??= health;
    if (phase === pool.phase) pool.inventory(health.rooms);
    return health.rooms;
  };
  const checkTournament = async () => {
    const catalog = await jsonRequest(opts, '/tournaments', AbortSignal.timeout(5_000));
    if (!validateTournamentCatalog(catalog)) throw new Error('Invalid tournament catalog');
    assertTournamentWindow(catalog, opts);
  };
  const save = () => writeFileSync(config.output.replace('worker-0-results', 'coordinator-results'), JSON.stringify({ runId: config.runId, ...pool.view(), stages: pool.results }, null, 2), { mode: 0o600 });
  const server = createServer((request, response) => {
    const send = (status: number, body: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    const secret = Buffer.from(request.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${config.token}`);
    if (request.method !== 'POST' || secret.length !== expected.length || !timingSafeEqual(secret, expected)) return send(403, {});
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 512 * 1024) request.destroy(); else chunks.push(chunk); });
    request.on('error', () => undefined);
    request.on('end', () => {
      void (async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        if (body.runId !== config.runId || !Number.isInteger(body.worker) || Number(body.worker) < 0 || Number(body.worker) > 3) throw new Error('Invalid job');
        const worker = Number(body.worker);
        const action = request.url;
        if (action === '/hello') {
          if (body.ip !== config.expectedIps[worker]) throw new Error('Worker egress did not match provisioned IP');
          pool.hello(worker, String(body.ip));
        } else if (action === '/heartbeat') pool.heartbeat(worker);
        else if (action === '/permit') return send(200, { ...pool.heartbeat(worker), granted: !busy && pool.acquire(worker) });
        else if (action === '/created') pool.created(worker, String(body.code));
        else if (action === '/ready') pool.ready(worker);
        else if (action === '/done') {
          if (body.stage !== pool.stage) throw new Error('Stale stage completion');
          pool.done(worker, null);
        }
        else if (action === '/result') {
          const result = body.result as { success?: boolean; generator?: { cpuPercentOfOneCore: number }; peers?: { snapshotGapMs: { p95Ms: number } }[] };
          if (!result || !Number.isInteger(body.stage)) throw new Error('Invalid result');
          pool.recordResult(worker, Number(body.stage), result);
          if (!result.success || (result.generator?.cpuPercentOfOneCore ?? 100) > 80 || result.peers?.some((peer) => peer.snapshotGapMs.p95Ms > 150)) {
            pool.stop('Stage failed gameplay or generator headroom checks');
          }
        } else if (action === '/advance') {
          if (busy) return send(200, { ...pool.view(), busy: true });
          if (pool.stage >= 0 && [...pool.workers.values()].some((entry) => !entry.result)) throw new Error('Missing worker results');
          busy = true;
          try { await checkHealth(); await checkTournament(); pool.advance(); } finally { busy = false; }
        } else if (action === '/stop') pool.stop('Stopped by operator');
        else if (action !== '/status') throw new Error('Unknown action');
        save();
        return send(200, { ...pool.view(), stages: summary(pool.results) });
      })().catch(() => { pool.stop('Coordinator request or health validation failed'); save(); send(409, { ...pool.view() }); });
    });
  });
  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  const started = Date.now();
  const timer = setInterval(() => {
    pool.check();
    if (Date.now() - started > 30 * 60_000) pool.stop('Job lifetime exceeded');
    if (busy || pool.creationPending || pool.phase === 'idle' || pool.phase === 'stopped' || pool.phase === 'finished') return;
    busy = true;
    void (async () => {
      if (Date.now() - lastHealth >= 5_000) { await checkHealth(); lastHealth = Date.now(); }
      if (Date.now() - lastTournament >= 30_000) { await checkTournament(); lastTournament = Date.now(); }
    })().catch(() => pool.stop('Target monitoring failed')).finally(() => { busy = false; save(); });
  }, 1_000);
  const stop = () => { pool.stop('Coordinator stopping'); save(); clearInterval(timer); server.close(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  server.listen(Number(new URL(config.coordinator).port), '0.0.0.0');
  console.log(JSON.stringify({ kind: 'coordinatorReady', runId: config.runId }));
}

async function worker(config: Config) {
  const ipResponse = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(5_000) });
  if (!ipResponse.ok) throw new Error('Egress verification failed');
  const ip = (await ipResponse.json() as { ip: string }).ip;
  let opening: View | undefined;
  const helloDeadline = Date.now() + 60_000;
  while (!opening && Date.now() < helloDeadline) {
    try { opening = await call(config, 'hello', { ip }); } catch { await delay(1_000); }
  }
  if (!opening) throw new Error('Coordinator did not become ready');
  let view: View = opening;
  let active: AbortController | null = null;
  let heartbeatBusy = false;
  let stopped = false;
  const stop = () => { stopped = true; active?.abort(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  const heartbeat = setInterval(() => {
    if (heartbeatBusy) return;
    heartbeatBusy = true;
    void call(config, 'heartbeat').then((next) => { view = next; if (view.phase === 'stopped' || view.phase === 'finished') stop(); }, stop)
      .finally(() => { heartbeatBusy = false; });
  }, 2_000);
  const results: unknown[] = [];
  let lastStage = -1;
  const until = async (signal: AbortSignal, predicate: (state: View) => boolean) => {
    for (;;) {
      signal.throwIfAborted();
      view = await call(config, 'heartbeat', {}, signal);
      if (view.phase === 'stopped') throw new Error('Pool stopped');
      if (predicate(view)) return;
      await delay(250, undefined, { signal });
    }
  };
  try {
    const lifetime = Date.now() + 30 * 60_000;
    while (!stopped && Date.now() < lifetime) {
      if (view.phase !== 'creating' || view.stage === lastStage) { await delay(250); continue; }
      lastStage = view.stage;
      active = new AbortController();
      const result = await runNetworkBenchmark(options(config, view.roomsPerWorker), { signal: active.signal, coordination: {
        inventory: async (_health, signal) => { await call(config, 'heartbeat', {}, signal); },
        beforeCreate: async (signal) => {
          for (;;) {
            const state = await call(config, 'permit', {}, signal);
            if (state.phase === 'stopped') throw new Error('Pool stopped');
            if (state.granted) return;
            await delay(250, undefined, { signal });
          }
        },
        created: async (code, signal) => { await call(config, 'created', { code }, signal); },
        ready: async (signal) => {
          await call(config, 'ready', {}, signal);
          await until(signal, (state) => state.phase === 'measuring');
          return view.remainingMs;
        },
        cleanup: async (signal) => {
          await call(config, 'done', { stage: lastStage }, signal);
          await until(signal, (state) => state.phase === 'between');
          const health = await jsonRequest(options(config), '/health', signal);
          assertHealth(health, options(config));
          return health.rooms === 0;
        },
      } });
      active = null;
      results.push(result);
      writeFileSync(config.output, JSON.stringify(results, null, 2), { mode: 0o600 });
      view = await call(config, 'result', { stage: lastStage, result });
      if (result.kind !== 'networkBenchmarkResult' || !result.success) { await call(config, 'stop'); break; }
    }
  } finally { clearInterval(heartbeat); stop(); }
  console.log(JSON.stringify({ kind: 'workerFinished', worker: config.worker, stages: results.length }));
}

async function main() {
  const [role, path, action = 'status'] = process.argv.slice(2);
  const config = JSON.parse(readFileSync(path, 'utf8')) as Config;
  if (!/^[0-9a-f-]{36}$/.test(config.runId) || !/^[0-9a-f]{64}$/.test(config.token)
    || config.expectedIps.length !== 4 || !/^http:\/\/10\.77\.0\.4:9010$/.test(config.coordinator)) throw new Error('Invalid worker config');
  options(config);
  if (role === 'server') await coordinator(config);
  else if (role === 'worker') await worker(config);
  else if (role === 'control' && ['status', 'advance', 'stop'].includes(action)) console.log(JSON.stringify(await call(config, action)));
  else throw new Error('Invalid role');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(() => { console.error('Distributed benchmark failed; see private job results.'); process.exitCode = 1; });
}