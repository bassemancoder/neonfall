import { randomInt, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { accountAuthFromEnvironment } from './auth/http';
import { MemoryAccountDirectory } from './accounts/AccountDirectory';
import { CosmosAccountDirectory } from './accounts/CosmosAccountDirectory';
import { CosmosProfileStore } from './profiles/CosmosProfileStore';
import { LimitedProfileStore, MemoryProfileStore } from './profiles/ProfileStore';
import { createRouter } from './http/router';
import { trustProxyFromEnvironment } from './net/clientIp';
import { SocketServer, socketLimitsFromEnvironment } from './net/SocketServer';
import { RoomRegistry } from './rooms/RoomRegistry';
import { CosmosScoreStore, createScoreContainer } from './scores/store/CosmosScoreStore';
import { CosmosDailyScoreStore } from './scores/daily/CosmosDailyScoreStore';
import { DailyChallenges } from './scores/daily/DailyChallenges';
import { LimitedDailyScoreStore, MemoryDailyScoreStore } from './scores/daily/DailyScoreStore';
import { Leaderboard } from './scores/Leaderboard';
import { LimitedScoreStore, ScoreStoreBudget } from './scores/store/LimitedScoreStore';
import { loadCountries, NO_COUNTRIES, type CountryLookup } from './scores/geo';
import { awardOnlineLines, recordOnlineResults } from './scores/online';
import { RateLimiter } from './rateLimit';
import { MemoryScoreStore, type ScoreStore } from './scores/store/ScoreStore';
import { VerificationQueue, verificationBudgetMs, verifierWarmUpRun } from './scores/verify';
import { WorkerVerifier } from './scores/WorkerVerifier';
import { ScoreVerifications } from './scores/ScoreVerifications';
import { ScoreStoreUnavailable } from './scores/store/ScoreStore';
import { ReplayReads } from './scores/replay/ReplayReads';
import { RunTickets } from './scores/RunTickets';
import { ServerPerformance } from './performance';
import { ShardMetrics } from './shardMetrics';
import { blocking, measureBlocking } from './blocking';
import {
  HandoverCoordinator, PendingHandoverWork, handoverEnvironmentFrom,
} from './handover/HandoverCoordinator';
import { CosmosHandoverStore } from './handover/store';
import type { CompletedRoomRound } from './rooms/RoomRound';
import { configureLog, consoleSink, errorFields, log, logLevelFrom } from './log';
import { trackRequest } from './http/accessLog';
import { startTrafficSummary } from './traffic';
import { startAccountsSummary } from './accountsSummary';
import { TournamentService } from './tournaments/TournamentService';
import { LimitedTournamentStore, MemoryTournamentStore } from './tournaments/TournamentStore';
import { CosmosTournamentStore } from './tournaments/CosmosTournamentStore';
import { devTournamentFrom, tournamentHostsFrom } from './tournaments/config';
import { PartyService, type PartyTimings } from './parties/PartyService';
import type { IncomingMessage, ServerResponse } from 'node:http';

/** Installed only by the isolated E2E backend before this module loads; production never sets it. */
type E2ETournamentHook = (service: TournamentService, registry: RoomRegistry) => (request: IncomingMessage, response: ServerResponse) => boolean;

const PORT = Number(process.env.PORT ?? 8787);
const SWEEP_MS = 30_000;

/** Which shard this process is. Every room code it mints starts with this shard. */
const SHARD_ID = Number(process.env.SHARD_ID ?? 0);

/** Replaced with the git SHA at bundle time; stays 'dev' when run straight from source. */
const VERSION = process.env.NEONFALL_VERSION ?? 'dev';

/** Set while draining: existing rooms play on, but no new ones are accepted. */
const ACCEPTING = process.env.ACCEPTING !== 'false';

/** Empty means "allow any origin", which is the right default for local development. */
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const TRUST_PROXY = trustProxyFromEnvironment(process.env);
const SOCKET_LIMITS = socketLimitsFromEnvironment(process.env);
const handoverEnvironment = handoverEnvironmentFrom(process.env, VERSION);
// Without an endpoint the boards live in this process only, which is what dev and CI want.
const container = process.env.COSMOS_ENDPOINT
  ? createScoreContainer({
      endpoint: process.env.COSMOS_ENDPOINT,
      database: process.env.COSMOS_DATABASE ?? 'neonfall',
      container: process.env.COSMOS_CONTAINER ?? 'scores',
    })
  : null;
const accountDirectory = container ? new CosmosAccountDirectory(container) : new MemoryAccountDirectory();
const auth = accountAuthFromEnvironment(process.env, accountDirectory);
const logIdentity = {
  shard: SHARD_ID, version: VERSION,
  ...(handoverEnvironment ? {
    instance: handoverEnvironment.endpoint.instance, generation: handoverEnvironment.endpoint.generation,
  } : {}),
};
configureLog({
  level: logLevelFrom(process.env.NEONFALL_LOG_LEVEL),
  sink: consoleSink,
  context: () => logIdentity,
  ...(auth ? { tagKey: auth.sessions.derivedKey('neonfall-log-tag-v1') } : {}),
});
// A monitor observes crashes, including unhandled rejections, without changing the exit.
process.on('uncaughtExceptionMonitor', (error, origin) => log.error('processCrashed', { origin, ...errorFields(error) }));
/** Work that must finish before the process stops, such as releasing the handover lease. */
const shutdownHooks: Array<() => Promise<void>> = [];
/** Container Apps waits 30 seconds after SIGTERM; a lease release is one 5-second store call. */
const SHUTDOWN_LIMIT_MS = 10_000;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    log.info('processStopping', { signal, uptimeSeconds: Math.floor(process.uptime()) });
    const limit = new Promise<void>((resolve) => { setTimeout(resolve, SHUTDOWN_LIMIT_MS).unref(); });
    void Promise.race([Promise.allSettled(shutdownHooks.map(async (hook) => hook())), limit]).finally(() => {
      process.kill(process.pid, signal);
      // As PID 1 in a container a re-raised signal without a handler is ignored, so exit explicitly.
      setTimeout(() => process.exit(signal === 'SIGTERM' ? 143 : 130), 100).unref();
    });
  });
}
const pendingHostedWork = new PendingHandoverWork();
const trackHandoverWork = <T>(work: Promise<T>): Promise<T> => pendingHostedWork.track(work);
let performanceMetrics: ServerPerformance | null = null;
const shardMetrics = new ShardMetrics();
const createClock = () => shardMetrics.createClock(performanceMetrics ? (observe) => performanceMetrics!.createClock(observe) : undefined);
let onMatchFinished: (round: CompletedRoomRound) => void = () => {};
let tournaments: TournamentService | null = null;
const TOURNAMENT_HOSTS = tournamentHostsFrom(process.env.NEONFALL_TOURNAMENT_SLOTS);

const registry = new RoomRegistry({
  shardId: SHARD_ID,
  ...(handoverEnvironment ? {
    roomNamespace: handoverEnvironment.roomNamespace,
    runtimeAllowed: () => handover?.runtimeAllowed ?? false,
  } : {}),
  randomInt: (bound) => randomInt(bound),
  token: () => randomUUID(),
  now: () => Date.now(),
  createClock,
  onMatchFinished: (round) => onMatchFinished(round),
});

performanceMetrics = process.env.NEONFALL_PERF === '1'
  ? new ServerPerformance(() => registry.load()) : null;

const store: ScoreStore = container ? new CosmosScoreStore(container) : new MemoryScoreStore();
const storeBudget = new ScoreStoreBudget({
  maxConcurrent: 4,
  reads: { capacity: 12, refillMs: 1_000 },
  writes: { capacity: 4, refillMs: 5_000 },
  now: () => Date.now(),
  ...(performanceMetrics ? { observe: performanceMetrics.observeStore } : {}),
});
const queue = new VerificationQueue(4, performanceMetrics?.observeVerification);
/** The bundle ships the worker beside itself; source runs (dev, E2E) load its TypeScript through tsx. */
const VERIFY_WORKER = process.env.NEONFALL_VERIFY_WORKER;
const verifier = new WorkerVerifier({
  entry: VERIFY_WORKER ? join(__dirname, VERIFY_WORKER) : new URL('./scores/verifyWorker.ts', import.meta.url),
  budgetMs: verificationBudgetMs,
  // The budget is worker CPU time; on a swapping B1 the wall clock measured up to 5x ahead of it.
  wallFactor: 6,
  warmUp: () => verifierWarmUpRun(),
  keepWarmMs: 60_000,
  workerOptions: {
    resourceLimits: { maxOldGenerationSizeMb: 256 },
    ...(VERIFY_WORKER ? {} : { execArgv: ['--import', 'tsx'] }),
  },
});
verifier.start();
const verifications = new ScoreVerifications({
  now: () => Date.now(),
  replyAfterMs: 500,
  pollAfterMs: 1_500,
  keepMs: 5 * 60_000,
  maxJobs: 64,
  failure: (error) => {
    log.error('scoreVerificationJobFailed', errorFields(error));
    const code = error instanceof ScoreStoreUnavailable ? 'SCORE_STORE_UNAVAILABLE' : 'SCORE_SERVICE_UNAVAILABLE';
    return { accepted: false, rank: null, reason: 'busy', code, retryAfterMs: 5_000 };
  },
});
const profileStore = container ? new CosmosProfileStore(container) : new MemoryProfileStore();
const profiles = new LimitedProfileStore(profileStore, storeBudget);
// Best-effort line counts have their own allowance so they never starve score writes.
const lineProfiles = new LimitedProfileStore(profileStore, new ScoreStoreBudget({
  maxConcurrent: 2,
  reads: { capacity: 12, refillMs: 1_000 },
  writes: { capacity: 12, refillMs: 1_000 },
  now: () => Date.now(),
}));
const replayReads = new ReplayReads();
if (handoverEnvironment && (!container || !auth)) {
  throw new Error('Configured handover requires the existing Cosmos container and account session secret.');
}
const handover: HandoverCoordinator | undefined = handoverEnvironment ? new HandoverCoordinator({
  endpoint: handoverEnvironment.endpoint,
  roomNamespace: handoverEnvironment.roomNamespace,
  peers: handoverEnvironment.peers,
  key: auth!.sessions.derivedKey('neonfall-handover-v1'),
  store: new CosmosHandoverStore(container!),
  registry,
  bootstrapActive: handoverEnvironment.bootstrapActive,
  standby: handoverEnvironment.standby,
  ...(handoverEnvironment.resetNonce ? { resetNonce: handoverEnvironment.resetNonce } : {}),
  legacyAccepting: ACCEPTING,
  drainPendingWork: () => pendingHostedWork.drain(),
  busy: () => tournaments?.busyReason() ?? null,
  // The platform restarts the exited container; the pause lets the log line reach stdout first.
  exit: () => { setTimeout(() => process.exit(1), 1000); },
}) : undefined;
handover?.startMaintenance();
if (handover) shutdownHooks.push(() => handover.shutdown());
// Flip to required once the ticket-aware browser build is live.
const tickets = auth ? new RunTickets({
  key: auth.sessions.derivedKey('neonfall-run-ticket-v1'), now: () => Date.now(), randomInt, required: false,
}) : undefined;

const leaderboard = new Leaderboard({
  store: new LimitedScoreStore(store, storeBudget),
  queue,
  replayReads,
  now: () => Date.now(),
  cacheMs: 10_000,
  budgetMs: 2_000,
  verifier,
  profiles: lineProfiles,
  ...(tickets ? { tickets } : {}),
});
onMatchFinished = (round) => {
  void pendingHostedWork.track(awardOnlineLines(lineProfiles, round, () => Date.now()));
  const work = pendingHostedWork.track(recordOnlineResults(leaderboard, round, () => Date.now()));
  void work.catch((error: unknown) => {
    // A board that cannot be written is never worth ending a match over.
    log.error('hostedResultsFailed', errorFields(error));
  });
};

const daily = new DailyChallenges({
  profiles: profileStore,
  store: new LimitedDailyScoreStore(container
    ? new CosmosDailyScoreStore(container, () => Date.now())
    : new MemoryDailyScoreStore(() => Date.now()), storeBudget),
  queue, replayReads, now: () => Date.now(), randomInt, budgetMs: 2_000, verifier, cacheMs: 10_000,
  ...(tickets ? { tickets } : {}),
});

// Tournament traffic has its own small allowance so a registration rush cannot starve score reads.
const tournamentBudget = new ScoreStoreBudget({
  maxConcurrent: 4,
  reads: { capacity: 30, refillMs: 500 },
  writes: { capacity: 20, refillMs: 500 },
  now: () => Date.now(),
});
tournaments = new TournamentService({
  profiles,
  store: new LimitedTournamentStore(container
    ? new CosmosTournamentStore(container, () => Date.now())
    : new MemoryTournamentStore(), tournamentBudget),
  registry,
  hostShards: TOURNAMENT_HOSTS,
  shardId: SHARD_ID,
  now: () => Date.now(),
  replayReads,
  createClock,
});
const tournamentService = tournaments;
const devTournament = devTournamentFrom(process.env.NEONFALL_DEV_TOURNAMENT, Date.now(), container !== null);
if (devTournament) {
  tournamentService.addTestTournament(devTournament);
  log.warn('devTournamentScheduled', { tournament: devTournament.id, startsAt: new Date(devTournament.startsAt).toISOString() });
}
tournamentService.start();
const e2eTournamentRoutes = (globalThis as { __neonfallE2ETournaments?: E2ETournamentHook }).__neonfallE2ETournaments?.(tournamentService, registry);
// Party Mode (prototype): in-memory parties whose games run in managed rooms on this shard.
// The isolated E2E backend shortens the waits; production never installs that hook.
const e2ePartyTimings = (globalThis as { __neonfallE2EPartyTimings?: Partial<PartyTimings> }).__neonfallE2EPartyTimings;
const parties = new PartyService({
  registry, now: () => Date.now(), random: () => randomInt(0x7fffffff) / 0x7fffffff, token: () => randomUUID(), createClock,
  ...(e2ePartyTimings ? { timings: e2ePartyTimings } : {}),
});
parties.start();

const submissions = new RateLimiter({ capacity: 5, refillMs: 20_000, now: () => Date.now() });
const reads = new RateLimiter({ capacity: 30, refillMs: 1_000, now: () => Date.now() });
// Each open lobby polls about 0.7 times a second; this lets several share one address (a household or NAT).
const tournamentReads = new RateLimiter({ capacity: 60, refillMs: 250, now: () => Date.now() });
const roomCreations = new RateLimiter({ capacity: 20, refillMs: 1_000, now: () => Date.now() });
// Every party member polls about once a second, and a party often shares one address.
const partyRequests = new RateLimiter({ capacity: 200, refillMs: 20, now: () => Date.now() });
// One retry after a failed sweep, then a pause: each deletion touches up to 172 documents.
const scoreDeletions = new RateLimiter({ capacity: 2, refillMs: 30_000, now: () => Date.now() });

// Loaded in the background: the shard serves matches from the first moment either way.
let loaded: CountryLookup = NO_COUNTRIES;
void loadCountries(process.env.COUNTRY_DB).then((lookup) => {
  loaded = lookup;
});
const countries: CountryLookup = { of: (ip) => loaded.of(ip) };

const router = createRouter({
  registry,
  profiles,
  leaderboard,
  daily,
  tournaments: tournamentService,
  parties,
  partyRequests,
  countries,
  submissions,
  reads,
  tournamentReads,
  roomCreations,
  scoreDeletions,
  shardId: SHARD_ID,
  version: VERSION,
  accepting: ACCEPTING,
  allowedOrigins: ALLOWED_ORIGINS,
  trustProxy: TRUST_PROXY,
  ...(handover ? { handover, trackWork: trackHandoverWork } : {}),
  ...(auth ? { auth } : {}),
  ...(tickets ? { tickets } : {}),
  verifications,
});
const server = createServer((request, response) => {
  trackRequest(request, response);
  if (e2eTournamentRoutes?.(request, response)) return;
  // Only the synchronous part of a handler is measured; its awaits release the thread.
  measureBlocking('httpRoute', () => router(request, response));
});
// Node's default is 5 minutes; no real request takes more than a minute to arrive.
server.requestTimeout = 60_000;

new SocketServer(server, {
  allowedOrigins: ALLOWED_ORIGINS,
  trustProxy: TRUST_PROXY,
  now: () => Date.now(),
  limits: SOCKET_LIMITS,
  ...(handover ? { admission: () => handover.accepting } : {}),
  connection: (request, ip) => ({
    registry,
    createClock,
    ...(auth ? { verifyAccount: (sessionId: string) => auth.verifySocket(request.headers.cookie, request.headers.origin, sessionId) } : {}),
    country: countries.of(ip),
    onMatchFinished,
    onTournamentPresence: (room) => tournamentService.onPresence(room),
    onPartyPresence: (room) => parties.onPresence(room),
  }),
});

const sweeper = setInterval(() => measureBlocking('sweep', () => {
  registry.sweep();
  auth?.sweep();
  tickets?.sweep();
  submissions.sweep();
  reads.sweep();
  roomCreations.sweep();
  partyRequests.sweep();
  scoreDeletions.sweep();
}), SWEEP_MS);
sweeper.unref();
performanceMetrics?.start();
// Reports event-loop delays that no measured section explains, with the shard's load for context.
blocking.start(() => {
  const load = registry.load();
  return { rooms: load.rooms, playing: load.playing, humans: load.humans };
});
const stopTrafficSummary = startTrafficSummary({
  intervalMs: 60_000,
  gauges: () => ({
    ...registry.load(),
    ...(handover ? { state: handover.health.state } : {}),
    uptimeSeconds: Math.floor(process.uptime()),
    ...shardMetrics.drain(),
    blocking: blocking.drain(),
  }),
});
// Every shard reads the same accounts, so only shard 0's serving process counts them.
const stopAccountsSummary = startAccountsSummary({
  intervalMs: 3_600_000,
  count: () => storeBudget.run('read', () => accountDirectory.count(), 'accounts.count'),
  active: () => auth !== null && SHARD_ID === 0 && (!handover || handover.health.state === 'ready'),
});
server.once('close', () => performanceMetrics?.dispose());
server.once('close', () => {
  clearInterval(sweeper);
  stopTrafficSummary();
  stopAccountsSummary();
  shardMetrics.dispose();
  tournamentService.dispose();
  handover?.dispose();
  void verifier.dispose();
  blocking.stop();
});

server.listen(PORT, () => {
  log.info('serverListening', {
    port: PORT, node: process.version, accepting: ACCEPTING, cosmos: container !== null, accounts: auth !== null,
    perf: performanceMetrics !== null, logLevel: logLevelFrom(process.env.NEONFALL_LOG_LEVEL),
    ...(handover ? { partition: handover.health.partition, state: handover.health.state } : {}),
  });
});
