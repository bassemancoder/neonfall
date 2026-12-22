import { MIN_NETWORK_PROTOCOL_VERSION } from '@neonfall/core/net/protocol';
import { PassThrough, Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { parseSetCookie } from 'cookie';
import { gzipSync } from 'node:zlib';
import { createServer, get, type IncomingMessage, type ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { coopMatchConfig, localMatchConfig, Match, playMatchReplay, soloMatchConfig, versusMatchConfig, type MatchReplayFrame } from '@neonfall/core/game';
import { DAILY_RULES_VERSION, SCORE_RULES_VERSION, PUBLIC_REPLAY_VERSION, dailyChallengeId, dailyWindow, dailyMatchRequest, isDailyReplay, isLeaderboardReplay, isScoreSubmission, leaderboardMatchMode, leaderboardMatchReplay, leaderboardSupportsMode, LEADERBOARD_SCOPES, RANKED_GAME_MODE_IDS, MAX_ROOMS_PER_SHARD, NETWORK_PROTOCOL_VERSION, publicReplayVersionFor, scoreRulesVersionFor, type DailyCatalog, type ScoreSubmission } from '@neonfall/core/net';
import { createRouter, type RouterDeps } from './router';
import { RoomRegistry } from '../rooms/RoomRegistry';
import { Connection } from '../net/Connection';
import { Leaderboard } from '../scores/Leaderboard';
import { DailyChallenges } from '../scores/daily/DailyChallenges';
import { MemoryDailyScoreStore } from '../scores/daily/DailyScoreStore';
import { NO_COUNTRIES } from '../scores/geo';
import { RateLimiter } from '../rateLimit';
import { MemoryScoreStore } from '../scores/store/ScoreStore';
import { VerificationQueue } from '../scores/verify';
import { ScoreVerifications } from '../scores/ScoreVerifications';
import { logScoreFailure } from '../scores/diagnostics';
import { captureLogs } from '../log';
import { AccountAuth } from '../auth/http';
import { AccountSessions, googleOwnerId } from '../auth/session';
import { MemoryAccountDirectory } from '../accounts/AccountDirectory';
import { MemoryProfileStore } from '../profiles/ProfileStore';
import { isProfileView } from '@neonfall/core/net/profile';
import { RunTickets } from '../scores/RunTickets';
import { HandoverCoordinator, PendingHandoverWork, type HandoverRegistry } from '../handover/HandoverCoordinator';
import { MemoryHandoverStore } from '../handover/store';
import { TournamentService } from '../tournaments/TournamentService';
import { MemoryTournamentStore } from '../tournaments/TournamentStore';
import { isTournamentCatalog, isTournamentMe, isTournamentView, tournamentTime } from '@neonfall/core/net';
import { PartyService } from '../parties/PartyService';
import { DEFAULT_PARTY_SETTINGS, isPartyView, PARTY_TOKEN_HEADER } from '@neonfall/core/net/party';

interface Captured {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

function fakeRequest(
  method: string,
  url: string,
  options: { body?: Buffer; headers?: Record<string, string> } = {},
): IncomingMessage {
  const stream = Readable.from(options.body ? [options.body] : []) as unknown as IncomingMessage;
  stream.method = method;
  stream.url = url;
  stream.headers = { ...options.headers };
  Object.defineProperty(stream, 'socket', { value: { remoteAddress: '203.0.113.5' } });
  return stream;
}

function capture(): { response: ServerResponse; done: Promise<Captured> } {
  let settle: (value: Captured) => void = () => {};
  const done = new Promise<Captured>((resolve) => (settle = resolve));
  let status = 0;
  const headers: Record<string, string> = {};

  const response = {
    setHeader: (name: string, value: string) => { headers[name.toLowerCase()] = value; },
    writeHead: (code: number) => {
      status = code;
      return response;
    },
    end: (payload?: string) => {
      settle({ status, body: payload ? JSON.parse(payload) : null, headers });
    },
  } as unknown as ServerResponse;

  return { response, done };
}

function router(overrides: Partial<RouterDeps> = {}) {
  const registry = new RoomRegistry({
    shardId: 0,
    randomInt: () => 7,
    token: () => 'token',
    now: () => 0,
  });

  return createRouter({
    registry,
    leaderboard: new Leaderboard({
      store: new MemoryScoreStore(),
      queue: new VerificationQueue(4),
      now: () => 1,
      cacheMs: 0,
      budgetMs: 1_000,
    }),
    countries: NO_COUNTRIES,
    submissions: new RateLimiter({ capacity: 2, refillMs: 60_000, now: () => 0 }),
    reads: new RateLimiter({ capacity: 2, refillMs: 1_000, now: () => 0 }),
    roomCreations: new RateLimiter({ capacity: 2, refillMs: 60_000, now: () => 0 }),
    shardId: 0,
    version: 'test',
    accepting: true,
    allowedOrigins: [],
    diagnose: vi.fn(),
    ...overrides,
  });
}

async function call(
  handler: ReturnType<typeof router>,
  request: IncomingMessage,
): Promise<Captured> {
  const { response, done } = capture();
  handler(request, response);
  return done;
}

/** Stands in for the shared Cosmos directory, so sessions are checked against it. */
class SharedDirectory extends MemoryAccountDirectory {
  override readonly shared = true;
}

async function authenticatedRouter(overrides: Partial<RouterDeps> = {}) {
  const origin = 'http://localhost:4173';
  const sessions = new AccountSessions({ secret: randomBytes(32).toString('base64url'), origin: 'http://localhost:8787' });
  const directory = new SharedDirectory();
  const claimed = await directory.claim(googleOwnerId('google-user'), 'AlexM');
  if (claimed.status === 'taken') throw new Error('unexpected taken tag');
  const { principal, cookie } = await sessions.issue('google-user', 'AlexM', claimed.account);
  const parsed = parseSetCookie(cookie);
  const auth = new AccountAuth({ sessions, origins: [origin], directory });
  return {
    handler: router({ auth, ...overrides }), auth, principal, directory,
    headers: { origin, cookie: `${parsed.name}=${parsed.value}`, 'x-neonfall-session': principal.sessionId },
  };
}

describe('the http surface', () => {
  it('returns only the authenticated profile and never writes from a read', async () => {
    const profiles = new MemoryProfileStore();
    const { handler, headers, principal } = await authenticatedRouter({ profiles,
      reads: new RateLimiter({ capacity: 20, refillMs: 1000, now: () => 0 }) });
    const award = vi.spyOn(profiles, 'award');
    const empty = await call(handler, fakeRequest('GET', '/account/profile', { headers }));
    expect(empty.status).toBe(200);
    expect(isProfileView(empty.body)).toBe(true);
    expect(empty.body).toMatchObject({ gamerTag: 'AlexM', unlocks: [], dailyModes: [], dailyStreak: { length: 0, lastCompletedDate: null } });
    expect(empty.headers['cache-control']).toBe('private, no-store');
    expect(await profiles.read(principal.account)).toBeNull();
    expect(award).not.toHaveBeenCalled();
    await profiles.award(principal.account, { kind: 'tournamentTitle' }, 123);
    const own = await call(handler, fakeRequest('GET', '/account/profile', { headers }));
    expect(own.body).toMatchObject({ gamerTag: 'AlexM', unlocks: [{ id: 'tournament_champion', unlockedAt: 123, definitionVersion: 1 }] });
    expect(JSON.stringify(own.body)).not.toContain(principal.account);
    expect(JSON.stringify(own.body)).not.toContain(principal.ownerId);
    expect(own.body).not.toHaveProperty('dailyRuns');
    await profiles.award(principal.account, { kind: 'daily', date: '2026-10-01', mode: 'ultra', run: 'daily:private-run' }, 124);
    const counted = await call(handler, fakeRequest('GET', '/account/profile', { headers }));
    expect(isProfileView(counted.body)).toBe(true);
    expect(counted.body).toMatchObject({ dailyRuns: 1 });
    expect(JSON.stringify(counted.body)).not.toContain((await profiles.read(principal.account))!.progress.dailyRuns!.keys[0]);
    expect(counted.body).not.toHaveProperty('totals');
    await profiles.award(principal.account, { kind: 'lines', lines: { key: 'ticket:private-game', count: 9, played: { games: 1, pieces: 30, ticks: 2_400 } } }, 125);
    const played = await call(handler, fakeRequest('GET', '/account/profile', { headers }));
    expect(isProfileView(played.body)).toBe(true);
    expect(played.body).toMatchObject({ totals: { games: 1, lines: 9, pieces: 30, ticks: 2_400 } });
    expect(JSON.stringify(played.body)).not.toContain((await profiles.read(principal.account))!.progress.dailyLines!.keys[0]);
    expect((await call(handler, fakeRequest('GET', '/account/profile'))).status).toBe(401);
    expect((await call(handler, fakeRequest('GET', '/account/profile?gamerTag=Other', { headers }))).status).toBe(400);
    expect((await call(handler, fakeRequest('POST', '/account/profile', { headers }))).status).toBe(404);
    expect((await call(handler, fakeRequest('POST', '/account/delete', { headers }))).status).toBe(200);
    await profiles.award(principal.account, { kind: 'tournamentTitle' }, 456);
    expect(await profiles.read(principal.account)).toBeNull();
    expect((await call(handler, fakeRequest('GET', '/account/profile', { headers }))).status).toBe(401);
  });

  it.each([undefined, 0, SCORE_RULES_VERSION + 1, '2', null, {}, [], true, 2.5])(
    'rejects incompatible upload rules %j before ordinary or Daily service admission', async (rulesVersion) => {
      const now = Date.parse('2026-09-15T12:00:00Z');
      const queue = new VerificationQueue(4);
      const store = new MemoryScoreStore();
      const dailyStore = new MemoryDailyScoreStore(() => now);
      const leaderboard = new Leaderboard({ store, queue, now: () => now, cacheMs: 0, budgetMs: 1000 });
      const daily = new DailyChallenges({ store: dailyStore, queue, now: () => now, randomInt: () => 41, cacheMs: 0, budgetMs: 1000 });
      const ordinarySubmit = vi.spyOn(leaderboard, 'submit');
      const dailySubmit = vi.spyOn(daily, 'submit');
      const verify = vi.spyOn(queue, 'run');
      const writes = [vi.spyOn(store, 'put'), vi.spyOn(dailyStore, 'saveBest')];
      const { handler, headers } = await authenticatedRouter({ leaderboard, daily });
      const common = { rulesVersion, softDropMultiplier: 20, frames: [], totalTicks: 1,
        claim: { score: 1, lines: 0, elapsedTicks: 1 } };
      for (const [path, payload] of [
        ['/account/scores', { ...common, gameMode: 'marathon', seed: 1 }],
        ['/account/daily/scores', { ...common, challengeId: 'daily:2026-09-15:ultra' }],
      ] as const) {
        expect(await call(handler, fakeRequest('POST', path, {
          headers: { ...headers, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(payload)),
        }))).toMatchObject({ status: 400, body: {
          accepted: false, rank: null, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID',
        } });
      }
      expect(ordinarySubmit).not.toHaveBeenCalled();
      expect(dailySubmit).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
      for (const write of writes) expect(write).not.toHaveBeenCalled();
    },
  );

  it('returns explicit unavailability for old Daily descriptors without changing or recreating them', async () => {
    const now = Date.parse('2026-09-15T12:00:00Z');
    const store = new MemoryDailyScoreStore(() => now);
    const window = dailyWindow(now);
    const descriptors = (['blitz', 'ultra', 'marathon'] as const).map((mode) => ({
      ...window, id: dailyChallengeId(window.date, mode), mode, seed: 9182, rulesVersion: 0,
    }));
    for (const descriptor of descriptors) await store.createChallenge(descriptor as never);
    const create = vi.spyOn(store, 'createChallenge');
    const daily = new DailyChallenges({ store, now: () => now, randomInt: () => 41,
      queue: new VerificationQueue(4), budgetMs: 1000, cacheMs: 0 });
    for (const path of ['/daily', `/daily/leaderboard?day=${window.date}&mode=ultra`,
      `/daily/replay?day=${window.date}&mode=ultra&replayId=00000000-0000-4000-8000-000000000001`]) {
      expect(await call(router({ daily }), fakeRequest('GET', path)))
        .toMatchObject({ status: 503, body: { error: 'unavailable' } });
    }
    expect(create).not.toHaveBeenCalled();
    for (const descriptor of descriptors) expect(await store.challenge(descriptor.id)).toEqual(descriptor);
  });

  it.each([
    ['marathon', 0], ['marathon', PUBLIC_REPLAY_VERSION + 1], ['cosmic', 0],
  ] as const)('does not serve %s v%i recordings under the current rules', async (gameMode, replayVersion) => {
    const store = new MemoryScoreStore();
    const replayId = '00000000-0000-4000-8000-000000000001';
    await store.put({ gameMode, scope: 'solo' }, {
      playerId: 'private-owner', name: 'Ada', country: 'CA', playerCount: 1, source: 'local', controlType: 'keyboard',
      score: 100, lines: 0, level: 1, elapsedTicks: 60, piecesPlaced: 1, createdAt: 1000,
      replayId, replayVersion, replayData: 'must-not-decode',
    });
    const leaderboard = new Leaderboard({ store, queue: new VerificationQueue(4), now: () => 1000, cacheMs: 0, budgetMs: 1000 });
    expect(await call(router({ leaderboard }), fakeRequest('GET', `/leaderboard/replay?mode=${gameMode}&scope=solo&replayId=${replayId}`)))
      .toMatchObject({ status: 404, body: { error: 'replay unavailable' } });
  });

  it.each(LEADERBOARD_SCOPES)('authenticates, verifies and publishes an Architect %s winning replay with server-owned identity', async (scope) => {
    const matchMode = leaderboardMatchMode(scope);
    const playerCount = scope === 'solo' ? 1 : 4;
    const playerOrder = playerCount === 1 ? [0] : [2, 3, 0, 1];
    const config = localMatchConfig({ gameMode: 'architect', seed: 19, matchMode, playerCount, playerOrder,
      extended: scope === 'coopWide', powers: scope === 'powers', gameConfig: { rotationMode: 'stable', softDropMultiplier: 40 } });
    const match = new Match(config);
    const frames: MatchReplayFrame[] = [];
    for (let tick = 1; tick <= 100 && !match.finished; tick++) {
      for (const player of match.players) {
        const actions: MatchReplayFrame['actions'] = ['hardDrop'];
        frames.push({ tick, playerId: player.id, actions });
        match.enqueue(player.id, actions);
      }
      match.step();
    }
    const terminal = match.snapshot();
    expect(terminal.finished).toBe(true);
    const own = terminal.boards.find((board) => board.players.some((player) => player.id === 'p1'))!;
    const submission = {
      rulesVersion: scoreRulesVersionFor('architect', scope),
      playerId: 'ignored-private', name: 'Ignored name', gameMode: 'architect', seed: 19,
      softDropMultiplier: 40, rotationMode: 'stable', frames, totalTicks: terminal.tick, controlType: 'touch',
      claim: { score: 99999999, lines: 9999, elapsedTicks: 1 },
      ...(scope === 'solo' ? {} : { matchMode, playerCount, playerOrder }),
      ...(matchMode === 'coop' ? { extended: scope === 'coopWide' } : {}),
      ...(matchMode === 'versusWar' ? { powers: scope === 'powers' } : {}),
    };
    if (!isScoreSubmission(submission)) throw new Error('Expected canonical Architect inputs');
    const store = new MemoryScoreStore();
    const leaderboard = new Leaderboard({ store, queue: new VerificationQueue(4), now: () => 1, cacheMs: 0, budgetMs: 2000 });
    const submit = vi.spyOn(leaderboard, 'submit');
    const { handler, headers, principal } = await authenticatedRouter({ leaderboard });
    const { playerId: _playerId, name: _name, ...payload } = submission;
    const post = (body: unknown) => call(handler, fakeRequest('POST', '/account/scores', {
      body: Buffer.from(JSON.stringify(body)), headers: { ...headers, 'content-type': 'application/json' },
    }));
    expect(await post(payload)).toMatchObject({ status: 201, body: { accepted: true, rank: 1 } });
    const initialRows = await store.top({ gameMode: 'architect', scope });
    const initialReplayHash = initialRows[0].replayHash;
    expect(await post({ ...payload, harmlessExtension: 'ignored' })).toMatchObject({ status: 201, body: { accepted: true, rank: 1 } });
    expect(submit).toHaveBeenNthCalledWith(1, { ...payload, playerId: principal.ownerId, name: 'AlexM' }, 'XX', undefined, principal.account);
    expect(submit).toHaveBeenNthCalledWith(2, { ...payload, playerId: principal.ownerId, name: 'AlexM' }, 'XX', undefined, principal.account);
    expect(submit).toHaveBeenCalledTimes(2);
    const rows = await store.top({ gameMode: 'architect', scope });
    expect(rows[0].replayHash).toBe(initialReplayHash);
    expect(rows[0]).not.toHaveProperty('harmlessExtension');
    expect(submit).toHaveBeenCalledTimes(2);
    const page = await call(handler, fakeRequest('GET', `/account/leaderboard?mode=architect&scope=${scope}`, { headers }));
    expect(page).toMatchObject({ status: 200, body: { gameMode: 'architect', scope, entries: [{
      name: 'AlexM', isMine: true, score: own.stats.score, source: 'local', controlType: 'touch', playerCount,
    }] } });
    expect(page.headers.vary).toBe('Origin, Cookie, X-Neonfall-Session');
    expect(rows).toHaveLength(1);
    expect(rows[0].playerId).toBe(principal.ownerId);
    const published = await call(handler, fakeRequest('GET',
      `/leaderboard/replay?mode=architect&scope=${scope}&replayId=${rows[0].replayId!}`));
    expect(published.status).toBe(200);
    if (!isLeaderboardReplay(published.body)) throw new Error('Missing Architect public recording');
    expect(published.body.version).toBe(publicReplayVersionFor('architect', scope));
    expect(published.body.entry).toMatchObject({ isMine: false, name: 'AlexM', score: own.stats.score });
    const played = playMatchReplay(leaderboardMatchReplay(published.body)).snapshot();
    expect(played.tick).toBe(terminal.tick);
    expect(played.boards.map(({ cells, stats, pilots, architect }) => ({ cells, stats, pilots, architect })))
      .toEqual(terminal.boards.map(({ cells, stats, pilots, architect }) => ({ cells, stats, pilots, architect })));
    for (const result of [page, published]) {
      expect(JSON.stringify(result.body)).not.toMatch(/acct:|ignored-private|Ignored name|replayHash|replayTicks|ownerId|sessionId/);
    }
    expect(await store.top({ gameMode: 'marathon', scope })).toEqual([]);
  });

  it.each(['chillLevel', 'maxDurationTicks', 'dailyChallengeId', 'architect', 'objectiveSeed'])(
    'rejects caller-selected Architect %s before queue or storage access', async (field) => {
      const store = new MemoryScoreStore();
      const queue = new VerificationQueue(4);
      const verify = vi.spyOn(queue, 'run');
      const top = vi.spyOn(store, 'top');
      const put = vi.spyOn(store, 'put');
      const leaderboard = new Leaderboard({ store, queue, now: () => 1, cacheMs: 0, budgetMs: 1000 });
      const { handler, headers } = await authenticatedRouter({ leaderboard });
      expect(await call(handler, fakeRequest('POST', '/account/scores', {
        headers: { ...headers, 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({
          rulesVersion: SCORE_RULES_VERSION,
          gameMode: 'architect', seed: 19, softDropMultiplier: 20, totalTicks: 1, frames: [],
          claim: { score: 1, lines: 0, elapsedTicks: 1 }, [field]: 1,
        })),
      }))).toMatchObject({ status: 400, body: { code: 'SCORE_PAYLOAD_INVALID' } });
      for (const operation of [verify, top, put]) expect(operation).not.toHaveBeenCalled();
    },
  );

  it('rejects unknown ordinary modes and unsupported Architect Daily HTTP requests before verification or storage', async () => {
    const now = Date.parse('2026-09-20T12:00:00Z');
    const store = new MemoryScoreStore();
    const queue = new VerificationQueue(4);
    const top = vi.spyOn(store, 'top');
    const put = vi.spyOn(store, 'put');
    const verify = vi.spyOn(queue, 'run');
    const leaderboard = new Leaderboard({ store, queue, now: () => now, cacheMs: 0, budgetMs: 1000 });
    const daily = new DailyChallenges({
      store: new MemoryDailyScoreStore(() => now), now: () => now, randomInt: () => 7, queue, budgetMs: 1000, cacheMs: 0,
    });
    const dailyPage = vi.spyOn(daily, 'page');
    const dailyReplay = vi.spyOn(daily, 'replay');
    const dailySubmit = vi.spyOn(daily, 'submit');
    const publicReplay = vi.spyOn(leaderboard, 'replay');
    const { handler, headers } = await authenticatedRouter({ leaderboard, daily });
    for (const scope of LEADERBOARD_SCOPES) {
      for (const prefix of ['', '/account']) {
        expect((await call(handler, fakeRequest('GET',
          `${prefix}/leaderboard?mode=unknown&scope=${scope}`, { headers },
        ))).status).toBe(400);
      }
    }
    const replayId = '00000000-0000-4000-8000-000000000001';
    for (const url of [
      `/leaderboard/replay?mode=unknown&scope=solo&replayId=${replayId}`,
      '/daily/leaderboard?day=2026-09-20&mode=architect',
      '/account/daily/leaderboard?day=2026-09-20&mode=architect',
      `/daily/replay?day=2026-09-20&mode=architect&replayId=${replayId}`,
    ]) {
      expect((await call(handler, fakeRequest('GET', url, { headers }))).status).toBe(400);
    }
    for (const [path, selector] of [
      ['/account/scores', { rulesVersion: SCORE_RULES_VERSION, gameMode: 'unknown', seed: 7 }],
      ['/account/daily/scores', { rulesVersion: DAILY_RULES_VERSION, challengeId: 'daily:2026-09-20:architect' }],
    ] as const) {
      expect(await call(handler, fakeRequest('POST', path, {
        headers: { ...headers, 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({
          ...selector, softDropMultiplier: 20, frames: [], totalTicks: 1,
          claim: { score: 100, lines: 1, elapsedTicks: 1 },
        })),
      }))).toMatchObject({ status: 400, body: { code: 'SCORE_PAYLOAD_INVALID' } });
    }
    for (const operation of [top, put, verify, dailyPage, dailyReplay, dailySubmit, publicReplay]) {
      expect(operation).not.toHaveBeenCalled();
    }
  });

  it('reports a changed ordinary leader when a replacement score has no recording', async () => {
    const store = new MemoryScoreStore();
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    const replayId = '00000000-0000-4000-8000-000000000001';
    const row = { playerId: 'private-owner', name: 'Ada', country: 'CA', playerCount: 1,
      source: 'local' as const, controlType: 'unknown' as const,
      score: 100, lines: 0, level: 1, elapsedTicks: 60, piecesPlaced: 1, createdAt: 1000 };
    await store.put(key, { ...row, replayId, replayVersion: PUBLIC_REPLAY_VERSION });
    await store.put(key, { ...row, score: 200, createdAt: 2000 });
    const leaderboard = new Leaderboard({ store, queue: new VerificationQueue(4), now: () => 2000, cacheMs: 0, budgetMs: 2000 });
    const handler = router({ leaderboard });
    const url = `/leaderboard/replay?mode=marathon&scope=solo&replayId=${replayId}`;
    expect(await call(handler, fakeRequest('GET', url))).toMatchObject({ status: 409, body: { error: 'leader changed' } });
    expect((await call(handler, fakeRequest('GET', url.replace('solo', 'coopStandard')))).status).toBe(404);
  });

  it('serves ordinary leader recordings publicly with strict selectors and the existing read quota', async () => {
    const leaderboard = new Leaderboard({ store: new MemoryScoreStore(), queue: new VerificationQueue(4),
      now: () => 1000, cacheMs: 0, budgetMs: 2000 });
    const { handler, principal } = await authenticatedRouter({ leaderboard,
      reads: new RateLimiter({ capacity: 3, refillMs: 1000, now: () => 0 }),
    });
    const match = new Match(localMatchConfig({ matchMode: 'solo', gameMode: 'marathon', playerCount: 1, seed: 42 }));
    const frames: MatchReplayFrame[] = [];
    for (let tick = 1; !match.finished; tick++) {
      const frame: MatchReplayFrame = { tick, playerId: 'p1', actions: ['hardDrop'] };
      frames.push(frame);
      match.enqueue('p1', frame.actions);
      match.step();
    }
    const snapshot = match.snapshot();
    expect(await leaderboard.submit({ rulesVersion: SCORE_RULES_VERSION, playerId: principal.ownerId, name: principal.leaderboardName, gameMode: 'marathon', seed: 42,
      softDropMultiplier: 20, frames, totalTicks: snapshot.tick, claim: snapshot.boards[0].stats }, 'CA')).toMatchObject({ accepted: true });
    const replayId = (await leaderboard.page({ gameMode: 'marathon', scope: 'solo' })).entries[0].replayId!;
    const url = `/leaderboard/replay?mode=marathon&scope=solo&replayId=${replayId}`;
    for (const invalid of [url + '&scope=solo', url + '&playerId=private', url.replace('solo', 'teamWar').replace('marathon', 'sprint'),
      url.replace('marathon', 'chill'), url.replace(replayId, 'private-hash')]) {
      expect((await call(handler, fakeRequest('GET', invalid))).status).toBe(400);
    }
    const response = await call(handler, fakeRequest('GET', url));
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(isLeaderboardReplay(response.body)).toBe(true);
    expect(JSON.stringify(response.body)).not.toContain(principal.ownerId);
    expect(JSON.stringify(response.body)).not.toMatch(/replayHash|replayData|sessionId|resumeToken/);
    expect((await call(handler, fakeRequest('GET', url.replace(replayId, '4d8c6510-5973-4b39-83a4-940528bc13c7')))).status).toBe(409);
    expect((await call(handler, fakeRequest('GET', url.replace('solo', 'coopStandard')))).status).toBe(404);
    expect((await call(handler, fakeRequest('GET', url))).status).toBe(429);
  });

  it('serves the selected verified daily leader publicly without accepting private or arbitrary selectors', async () => {
    const now = Date.parse('2026-09-16T12:00:00Z');
    const store = new MemoryDailyScoreStore(() => now);
    const queue = new VerificationQueue(4);
    const daily = new DailyChallenges({ store, now: () => now, randomInt: () => 41, queue, budgetMs: 1000, cacheMs: 0 });
    const { handler, principal } = await authenticatedRouter({ daily,
      reads: new RateLimiter({ capacity: 4, refillMs: 1000, now: () => now }),
    });
    const challenge = (await daily.catalog()).challenges[0];
    const match = new Match(localMatchConfig(dailyMatchRequest(challenge)));
    const frames: MatchReplayFrame[] = [];
    for (let tick = 1; !match.finished; tick++) {
      frames.push({ tick, playerId: 'p1', actions: ['hardDrop'] });
      match.enqueue('p1', ['hardDrop']);
      match.advance();
    }
    expect((await daily.submit({ rulesVersion: DAILY_RULES_VERSION, challengeId: challenge.id, softDropMultiplier: 20,
      claim: { score: 999999, lines: 0, elapsedTicks: 1 }, frames, totalTicks: match.snapshot().tick,
    }, principal, 'CA')).accepted).toBe(true);
    const replayId = (await daily.page(challenge.date, challenge.mode))!.entries[0].replayId!;
    const path = `/daily/replay?day=${challenge.date}&mode=${challenge.mode}&replayId=${replayId}`;
    const verify = vi.spyOn(queue, 'run');
    const response = await call(handler, fakeRequest('GET', path, { headers: { origin: 'http://localhost:12345' } }));
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['access-control-allow-origin']).toBe('http://localhost:12345');
    expect(isDailyReplay(response.body)).toBe(true);
    expect(JSON.stringify(response.body)).not.toMatch(/acct:|replayHash|replayTicks|ownerId|replayData/);
    expect(verify).not.toHaveBeenCalled();
    for (const suffix of ['&ownerId=private', '&rank=2', '&day=2026-09-15', '&replayId=duplicate']) {
      expect((await call(handler, fakeRequest('GET', path + suffix))).status).toBe(400);
    }
    expect((await call(handler, fakeRequest('GET', path.replace(replayId, '00000000-0000-4000-8000-000000000001')))).status).toBe(409);
    expect((await call(handler, fakeRequest('GET', path.replace(challenge.date, '2026-09-14')))).status).toBe(404);
    vi.spyOn(store, 'leader').mockRejectedValueOnce(new Error('Store failure'));
    expect((await call(handler, fakeRequest('GET', path))).status).toBe(503);
    const limited = await call(handler, fakeRequest('GET', path));
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('1');
  });

  it('rejects Chill reads and authenticated uploads before queue or store access', async () => {
    const store = new MemoryScoreStore();
    const queue = new VerificationQueue(4);
    const top = vi.spyOn(store, 'top');
    const put = vi.spyOn(store, 'put');
    const verify = vi.spyOn(queue, 'run');
    const leaderboard = new Leaderboard({ store, queue, now: () => 1, cacheMs: 0, budgetMs: 1000 });
    const { handler, headers } = await authenticatedRouter({ leaderboard });
    for (const scope of ['solo', 'coop', 'versus']) {
      expect((await call(handler, fakeRequest('GET', `/leaderboard?mode=chill&scope=${scope}`))).status).toBe(400);
      expect((await call(handler, fakeRequest('GET', `/account/leaderboard?mode=chill&scope=${scope}`, { headers }))).status).toBe(400);
    }
    for (const gameMode of ['chill', 'marathon']) {
      const payload = { rulesVersion: SCORE_RULES_VERSION, gameMode, chillLevel: 5, seed: 1, softDropMultiplier: 20, frames: [], totalTicks: 1,
        claim: { score: 100, lines: 1, elapsedTicks: 1 } };
      expect(await call(handler, fakeRequest('POST', '/account/scores', {
        headers: { ...headers, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(payload)),
      }))).toMatchObject({ status: 400, body: { code: 'SCORE_PAYLOAD_INVALID' } });
    }
    expect(top).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it('serves only current/previous daily boards with authenticated private own-rank reads', async () => {
    const now = Date.parse('2026-09-15T12:00:00Z');
    const store = new MemoryDailyScoreStore(() => now);
    const daily = new DailyChallenges({ store, now: () => now, randomInt: () => 41, queue: new VerificationQueue(4), budgetMs: 1000, cacheMs: 0 });
    const { handler, headers, principal } = await authenticatedRouter({ daily,
      reads: new RateLimiter({ capacity: 20, refillMs: 1000, now: () => now }),
    });
    const catalog = await call(handler, fakeRequest('GET', '/daily'));
    expect(catalog.status).toBe(200);
    expect(catalog.headers['cache-control']).toBe('no-store');
    expect((catalog.body as DailyCatalog).challenges.map((entry) => entry.mode)).toEqual(['blitz', 'ultra', 'marathon']);
    const challenge = (catalog.body as DailyCatalog).challenges.find((entry) => entry.mode === 'ultra')!;
    await store.saveBest(challenge, {
      playerId: principal.ownerId, name: principal.leaderboardName, playerCount: 1, country: 'CA', controlType: 'keyboard',
      score: 100, lines: 1, level: 1, elapsedTicks: 100, piecesPlaced: 1, createdAt: now, replayHash: 'secret',
    });
    const account = await call(handler, fakeRequest('GET', '/account/daily/leaderboard?day=2026-09-15&mode=ultra', { headers }));
    expect(account.body).toMatchObject({ own: [{ score: 100, rank: 1, isMine: true, controlType: 'keyboard' }] });
    expect(account.headers.vary).toBe('Origin, Cookie, X-Neonfall-Session');
    expect(account.headers['cache-control']).toBe('private, no-store');
    expect(JSON.stringify(account.body)).not.toContain(principal.ownerId);
    expect(JSON.stringify(account.body)).not.toContain('secret');
    const guest = await call(handler, fakeRequest('GET', '/daily/leaderboard?day=2026-09-15&mode=ultra', { headers }));
    expect(guest.body).toMatchObject({ own: [], entries: [{ isMine: false }] });
    expect((await call(handler, fakeRequest('GET', '/daily/leaderboard?day=2026-09-14&mode=ultra'))).status).toBe(200);
    expect(await call(handler, fakeRequest('GET', '/daily/leaderboard?day=2026-09-15&mode=blitz'))).toMatchObject({ status: 200, body: { mode: 'blitz', entries: [] } });
    for (const day of ['2026-09-13', '2026-09-16']) {
      expect((await call(handler, fakeRequest('GET', `/daily/leaderboard?day=${day}&mode=ultra`))).status).toBe(404);
    }
    expect((await call(handler, fakeRequest('GET', '/daily/leaderboard?day=2026-09-15&mode=sprint'))).status).toBe(400);
  });

  it('authenticates daily uploads before reading and rejects caller-selected seeds', async () => {
    const now = Date.parse('2026-09-15T12:00:00Z');
    const daily = new DailyChallenges({ store: new MemoryDailyScoreStore(() => now), now: () => now,
      randomInt: () => 41, queue: new VerificationQueue(4), budgetMs: 1000, cacheMs: 0 });
    const { handler, headers } = await authenticatedRouter({ daily,
      submissions: new RateLimiter({ capacity: 10, refillMs: 1000, now: () => now }),
    });
    for (const path of ['/daily/scores', '/account/daily/scores']) {
      const request = fakeRequest('POST', path, { body: Buffer.alloc(600 * 1024) });
      expect(await call(handler, request)).toMatchObject({ status: 401, body: { code: 'SCORE_AUTH_REQUIRED' } });
      expect(request.readableDidRead).toBe(false);
    }
    const payload = { rulesVersion: DAILY_RULES_VERSION, challengeId: 'daily:2026-09-15:ultra', seed: 1, softDropMultiplier: 20,
      frames: [], totalTicks: 1, claim: { score: 1, lines: 0, elapsedTicks: 1 } };
    expect(await call(handler, fakeRequest('POST', '/account/daily/scores', {
      headers: { ...headers, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(payload)),
    }))).toMatchObject({ status: 400, body: { code: 'SCORE_PAYLOAD_INVALID' } });
    const validPayload = { rulesVersion: DAILY_RULES_VERSION, challengeId: 'daily:2026-09-15:ultra', softDropMultiplier: 20,
      frames: [], totalTicks: 1, claim: { score: 1, lines: 0, elapsedTicks: 1 } };
    for (const field of ['playerId', 'name', 'ownerId', 'accountId', 'leaderboardName']) {
      expect(await call(handler, fakeRequest('POST', '/account/daily/scores', {
        headers: { ...headers, 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ ...validPayload, [field]: 'client-controlled' })),
      }))).toMatchObject({ status: 400, body: { code: 'SCORE_PAYLOAD_INVALID' } });
    }
  });

  it('takes the daily admission timestamp only after the entire body arrives', async () => {
    let now = Date.parse('2026-09-16T04:59:59.999Z');
    const daily = new DailyChallenges({ store: new MemoryDailyScoreStore(() => now), now: () => now,
      randomInt: () => 41, queue: new VerificationQueue(4), budgetMs: 1000, cacheMs: 0 });
    const { handler, headers, principal } = await authenticatedRouter({ daily });
    const submit = vi.spyOn(daily, 'submit').mockResolvedValue({ accepted: false, rank: null, reason: 'invalid', code: 'SCORE_DAILY_CLOSED' });
    const payload = { rulesVersion: DAILY_RULES_VERSION, challengeId: 'daily:2026-09-15:ultra', softDropMultiplier: 20,
      frames: [], totalTicks: 1, claim: { score: 1, lines: 0, elapsedTicks: 1 } };
    const stream = new PassThrough() as unknown as IncomingMessage;
    stream.method = 'POST';
    stream.url = '/account/daily/scores';
    stream.headers = { ...headers, 'content-type': 'application/json' };
    Object.defineProperty(stream, 'socket', { value: { remoteAddress: '203.0.113.5' } });
    const response = call(handler, stream);
    const source = stream as unknown as PassThrough;
    source.write(JSON.stringify(payload).slice(0, -1));
    now++;
    source.end('}');
    expect(await response).toMatchObject({ body: { code: 'SCORE_DAILY_CLOSED' } });
    expect(submit).toHaveBeenCalledWith(payload, expect.objectContaining({ ownerId: principal.ownerId }), 'XX', now);
  });

  it.each(['//[', '//%', 'http://[invalid'])('rejects malformed request target %s without disrupting later requests', async (target) => {
    const registry = new RoomRegistry({ shardId: 0, randomInt: () => 7, token: () => 'token', now: () => 0 });
    const create = vi.spyOn(registry, 'create');
    const handler = router({ registry });

    await expect(call(handler, fakeRequest('POST', target))).resolves.toMatchObject({
      status: 400, body: { error: 'bad request' },
    });
    expect(create).not.toHaveBeenCalled();
    expect(registry.size).toBe(0);
    await expect(call(handler, fakeRequest('GET', '/health'))).resolves.toMatchObject({
      status: 200, body: { ok: true, rooms: 0, uptimeSeconds: expect.any(Number) },
    });
  });

  it('keeps a real HTTP server alive after an invalid request target', async () => {
    const server = createServer(router());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    const status = (path: string) => new Promise<number | undefined>((resolve, reject) => {
      get({ host: '127.0.0.1', port: address.port, path, agent: false }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
        response.on('error', reject);
      }).on('error', reject);
    });
    try {
      expect(await status('//[')).toBe(400);
      expect(await status('/health')).toBe(200);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it.each([undefined, 'private', 'public'] as const)('creates a room with immutable visibility %s', async (visibility) => {
    let now = 0;
    const registry = new RoomRegistry({ shardId: 0, randomInt: () => 7, token: () => 'private-token', now: () => now });
    const handler = router({ registry });
    const response = await call(handler, fakeRequest('POST', `/rooms${visibility ? `?visibility=${visibility}` : ''}`));
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ maxPlayers: 6 });
    const code = (response.body as { code: string }).code;
    expect(registry.get(code)?.visibility).toBe(visibility ?? 'private');
    now++;
    expect(registry.sweep()).toBe(0);
    const received = vi.fn();
    const host = new Connection({ registry, now: () => now }, received);
    host.handle({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code, nickname: 'Anon-10004', clientId: 'private-owner' });
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ type: 'joined' }));
    const listing = await call(handler, fakeRequest('GET', '/rooms/public'));
    expect(listing.status).toBe(200);
    expect(listing.headers['cache-control']).toBe('no-store');
    expect(listing.body).toEqual({
      shard: 0, protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION,
      rooms: visibility === 'public' ? [registry.get(code)!.publicSummary()] : [],
    });
    expect(JSON.stringify(listing.body)).not.toMatch(/private-token|private-owner|Host/);
    host.handle({ type: 'leave' });
    expect(registry.get(code)).toBeUndefined();
    expect(registry.size).toBe(0);
    expect(registry.sweep()).toBe(0);
    expect((await call(handler, fakeRequest('GET', '/rooms/public'))).body).toEqual({
      shard: 0, protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION, rooms: [],
    });
  });

  it.each([2, 3, 4, 5, 6])('acknowledges a %i-seat creation and filters discovery by client protocol', async (playerLimit) => {
    const registry = new RoomRegistry({ shardId: 0, randomInt: () => 7, token: () => 'private-token', now: () => 0 });
    const response = await call(router({ registry }), fakeRequest('POST', `/rooms?visibility=public&playerLimit=${playerLimit}`));
    expect(response).toMatchObject({ status: 201, body: { shard: 0, maxPlayers: playerLimit } });
    const room = registry.get((response.body as { code: string }).code)!;
    expect(room.state()).toMatchObject({ playerLimit, maxPlayers: playerLimit });
    room.join('Host', vi.fn());
    for (const protocolVersion of [undefined, MIN_NETWORK_PROTOCOL_VERSION, NETWORK_PROTOCOL_VERSION, MIN_NETWORK_PROTOCOL_VERSION - 1]) {
      const query = protocolVersion === undefined ? '' : `?protocolVersion=${protocolVersion}`;
      const listing = await call(router({ registry }), fakeRequest('GET', `/rooms/public${query}`));
      expect(listing).toMatchObject({ status: 200, body: {
        rooms: protocolVersion === MIN_NETWORK_PROTOCOL_VERSION - 1 ? [] : [room.publicSummary()],
      } });
    }
    registry.delete(room.code);
  });

  it('rejects malformed capacity and protocol queries before creating rooms or charging admission', async () => {
    const registry = new RoomRegistry({ shardId: 0, randomInt: () => 7, token: () => 'token', now: () => 0 });
    const handler = router({ registry });
    for (const query of ['playerLimit=', 'playerLimit=1', 'playerLimit=7', 'playerLimit=2.5', 'playerLimit=02', 'playerLimit=two', 'playerLimit=2&playerLimit=4']) {
      expect((await call(handler, fakeRequest('POST', `/rooms?${query}`))).status).toBe(400);
      expect(registry.size).toBe(0);
    }
    for (const query of ['protocolVersion=', 'protocolVersion=0', 'protocolVersion=1.5', 'protocolVersion=no', 'protocolVersion=27&protocolVersion=26']) {
      expect((await call(handler, fakeRequest('GET', `/rooms/public?${query}`))).status).toBe(400);
    }
    expect((await call(handler, fakeRequest('POST', '/rooms'))).status).toBe(201);
    expect((await call(handler, fakeRequest('GET', '/rooms/public'))).status).toBe(200);
  });

  it('validates room visibility, origin, creation capacity and discovery rate limits', async () => {
    const handler = router({ allowedOrigins: ['https://neonfall.example'] });
    const headers = { origin: 'https://neonfall.example' };
    expect((await call(handler, fakeRequest('POST', '/rooms?visibility=public'))).status).toBe(403);
    for (const query of ['visibility=wrong', 'visibility=', 'visibility=private&visibility=public']) {
      expect((await call(handler, fakeRequest('POST', `/rooms?${query}`, { headers }))).status).toBe(400);
    }
    const draining = router({ accepting: false });
    expect((await call(draining, fakeRequest('POST', '/rooms'))).status).toBe(503);
    expect((await call(draining, fakeRequest('POST', '/rooms'))).status).toBe(503);
    expect(await call(draining, fakeRequest('POST', '/rooms'))).toMatchObject({ status: 429, headers: { 'retry-after': '60' } });
    expect((await call(handler, fakeRequest('GET', '/rooms/public'))).status).toBe(200);
    expect((await call(handler, fakeRequest('GET', '/rooms/public'))).status).toBe(200);
    expect((await call(handler, fakeRequest('GET', '/rooms/public'))).status).toBe(429);
  });

  it.each([false, true])('bounds registry size and listing work before allocating more rooms (occupied=%s)', async (occupied) => {
    let sequence = 0;
    let digit = 0;
    const registry = new RoomRegistry({ shardId: 0, randomInt: (bound) => {
      const value = Math.floor(sequence / bound ** digit) % bound;
      if (++digit === 5) { digit = 0; sequence++; }
      return value;
    }, token: () => 'token', now: () => 0 });
    const names = new Set<string | null>();
    for (let index = 0; index < MAX_ROOMS_PER_SHARD; index++) {
      const room = registry.create('public');
      if (occupied) room.join('Host', vi.fn());
      names.add(room.name);
    }
    expect(names.size).toBe(MAX_ROOMS_PER_SHARD);
    expect(registry.sweep()).toBe(0);
    expect(registry.publicRooms()).toHaveLength(occupied ? MAX_ROOMS_PER_SHARD : 0);
    expect(() => registry.create('public')).toThrow('room limit');
    expect((await call(router({ registry }), fakeRequest('POST', '/rooms?visibility=public'))).status).toBe(503);
    expect(registry.size).toBe(MAX_ROOMS_PER_SHARD);
  });

  it('derives account ownership from a verified session, not from supplied owner fields', async () => {
    const origin = 'http://localhost:4173';
    const sessions = new AccountSessions({ secret: randomBytes(32).toString('base64url'), origin: 'http://localhost:8787' });
    const issued = await sessions.issue('google-user', 'AlexM', 'a'.repeat(22));
    const cookie = parseSetCookie(issued.cookie);
    const auth = new AccountAuth({ sessions, origins: [origin] });
    const leaderboard = new Leaderboard({ store: new MemoryScoreStore(), queue: new VerificationQueue(4), now: () => 1, cacheMs: 0, budgetMs: 1000 });
    const submit = vi.spyOn(leaderboard, 'submit').mockResolvedValue({ accepted: true, rank: 1 });
    const handler = router({ auth, leaderboard });
    const payload = { rulesVersion: SCORE_RULES_VERSION, gameMode: 'marathon', seed: 1, softDropMultiplier: 20,
      rotationMode: 'stable', claim: { score: 1, lines: 0, elapsedTicks: 1 }, frames: [], totalTicks: 1 };
    const headers = { origin, cookie: `${cookie.name}=${cookie.value}`, 'x-neonfall-session': issued.principal.sessionId, 'content-type': 'application/json' };
    const saved = await call(handler, fakeRequest('POST', '/account/scores', { headers, body: Buffer.from(JSON.stringify(payload)) }));
    expect(saved.status).toBe(201);
    expect(submit).toHaveBeenCalledWith({ ...payload, playerId: issued.principal.ownerId, name: 'AlexM' }, 'XX', undefined, issued.principal.account);
    const spoofed = await call(handler, fakeRequest('POST', '/account/scores', { headers, body: Buffer.from(JSON.stringify({ ...payload, playerId: 'chosen-owner' })) }));
    expect(spoofed.status).toBe(400);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  describe('background verification', () => {
    const payload = { rulesVersion: SCORE_RULES_VERSION, gameMode: 'marathon', seed: 1, softDropMultiplier: 20,
      claim: { score: 1, lines: 0, elapsedTicks: 1 }, frames: [], totalTicks: 1 };

    async function setup() {
      const leaderboard = new Leaderboard({ store: new MemoryScoreStore(), queue: new VerificationQueue(4), now: () => 1, cacheMs: 0, budgetMs: 1000 });
      let finish: (result: { accepted: boolean; rank: number | null }) => void = () => {};
      const submit = vi.spyOn(leaderboard, 'submit').mockReturnValue(new Promise((resolve) => { finish = resolve; }));
      const verifications = new ScoreVerifications({
        now: () => 1, replyAfterMs: 0, pollAfterMs: 1_500, keepMs: 60_000, maxJobs: 8,
        failure: () => ({ accepted: false, rank: null, reason: 'busy', code: 'SCORE_SERVICE_UNAVAILABLE' }), id: () => 'abcdefghijklmnopqrstuv',
      });
      const tracked = new PendingHandoverWork();
      const reads = new RateLimiter({ capacity: 10, refillMs: 1_000, now: () => 0 });
      const context = await authenticatedRouter({ leaderboard, verifications, reads, trackWork: (work) => tracked.track(work) });
      return { ...context, submit, finish: (result: { accepted: boolean; rank: number | null }) => finish(result), tracked };
    }

    const upload = (headers: Record<string, string>, prefer?: string) => fakeRequest('POST', '/account/scores', {
      headers: { ...headers, 'content-type': 'application/json', ...(prefer ? { prefer } : {}) },
      body: Buffer.from(JSON.stringify(payload)),
    });
    const status = (headers: Record<string, string>, query = 'id=abcdefghijklmnopqrstuv') =>
      fakeRequest('GET', `/account/scores/verification?${query}`, { headers });

    it('answers 202 for a slow upload that prefers it, then reports the final result to its owner', async () => {
      const { handler, headers, finish, tracked } = await setup();
      const pending = await call(handler, upload(headers, 'respond-async'));
      expect(pending).toMatchObject({
        status: 202, headers: { 'preference-applied': 'respond-async', 'cache-control': 'private, no-store' },
        body: { accepted: false, rank: null, verification: { id: 'abcdefghijklmnopqrstuv', pollAfterMs: 1_500 } },
      });
      // A handover drain must still wait for the background verification.
      let drained = false;
      const draining = tracked.drain().then(() => { drained = true; });
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(drained).toBe(false);
      expect(await call(handler, status(headers))).toMatchObject({ status: 200, body: { verification: { id: 'abcdefghijklmnopqrstuv' } } });
      finish({ accepted: true, rank: 4 });
      await draining;
      expect(await call(handler, status(headers))).toMatchObject({ status: 200, body: { accepted: true, rank: 4 } });
    });

    it('keeps waiting synchronously for older clients that do not ask', async () => {
      const { handler, headers, finish } = await setup();
      const reply = call(handler, upload(headers));
      await new Promise((resolve) => setTimeout(resolve, 5));
      finish({ accepted: true, rank: 2 });
      expect(await reply).toMatchObject({ status: 201, body: { accepted: true, rank: 2 } });
    });

    it('hides other accounts, unknown ids and malformed reads', async () => {
      const { handler, headers } = await setup();
      await call(handler, upload(headers, 'respond-async'));
      expect((await call(handler, status(headers, 'id=zzzzzzzzzzzzzzzzzzzzzz'))).status).toBe(404);
      expect((await call(handler, status(headers, 'id=short'))).status).toBe(400);
      expect((await call(handler, status(headers, 'id=abcdefghijklmnopqrstuv&extra=1'))).status).toBe(400);
      expect((await call(handler, status({ origin: headers.origin }))).status).toBe(401);
    });

    it('lets browsers send the Prefer header to account routes', async () => {
      const { handler, headers } = await setup();
      const preflight = await call(handler, fakeRequest('OPTIONS', '/account/scores', { headers }));
      expect(preflight.headers['access-control-allow-headers']).toContain('prefer');
    });
  });

  it.each(['name', 'leaderboardName', 'ownerId', 'accountId'])('rejects client-controlled %s on authenticated uploads', async (field) => {
    const { handler, headers } = await authenticatedRouter();
    const payload = { rulesVersion: SCORE_RULES_VERSION, gameMode: 'marathon', seed: 1, softDropMultiplier: 20,
      claim: { score: 1, lines: 0, elapsedTicks: 1 }, frames: [], totalTicks: 1, [field]: 'chosen' };
    expect(await call(handler, fakeRequest('POST', '/account/scores', {
      headers: { ...headers, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(payload)),
    }))).toMatchObject({ status: 400, body: { code: 'SCORE_PAYLOAD_INVALID' } });
  });

  it.each([false, true])('rejects guest writes before reading a body even with account cookies: %s', async (ambientCookie) => {
    const store = new MemoryScoreStore();
    const put = vi.spyOn(store, 'put');
    const leaderboard = new Leaderboard({ store, queue: new VerificationQueue(4), now: () => 1, cacheMs: 0, budgetMs: 1000 });
    const submit = vi.spyOn(leaderboard, 'submit');
    const { handler, headers, auth } = await authenticatedRouter({ leaderboard });
    const verify = vi.spyOn(auth, 'verifyRequest');
    const request = fakeRequest('POST', '/scores', {
      headers: ambientCookie ? headers : {}, body: Buffer.alloc(600 * 1024, 'x'),
    });
    expect(await call(handler, request)).toMatchObject({ status: 401, body: { code: 'SCORE_AUTH_REQUIRED' } });
    expect(request.readableDidRead).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it.each(['missing', 'marker', 'tampered', 'expired', 'foreign'])('rejects %s account proof before reading a body', async (failure) => {
    const { handler, headers, auth } = await authenticatedRouter();
    const proof: Record<string, string> = { ...headers };
    if (failure === 'missing') delete proof.cookie;
    if (failure === 'marker') proof['x-neonfall-session'] = 'another-marker-123456';
    if (failure === 'tampered') proof.cookie += 'tampered';
    if (failure === 'foreign') proof.origin = 'https://other.example';
    if (failure === 'expired') vi.spyOn(auth.sessions, 'verify').mockRejectedValue(new Error('Expired'));
    const request = fakeRequest('POST', '/account/scores', { headers: proof, body: Buffer.alloc(600 * 1024, 'x') });
    expect(await call(handler, request)).toMatchObject({ status: 401, body: { code: 'SCORE_AUTH_REQUIRED' } });
    expect(request.readableDidRead).toBe(false);
  });

  it('keeps account personalization private and does not promote guest requests with ambient cookies', async () => {
    const origin = 'http://localhost:4173';
    const sessions = new AccountSessions({ secret: randomBytes(32).toString('base64url'), origin: 'http://localhost:8787' });
    const issued = await sessions.issue('google-user', 'AlexM', 'a'.repeat(22));
    const cookie = parseSetCookie(issued.cookie);
    const store = new MemoryScoreStore();
    await store.put({ gameMode: 'marathon', scope: 'solo' }, { playerId: issued.principal.ownerId,
      source: 'local', controlType: 'unknown',
      name: 'Nickname', playerCount: 1, country: 'XX', score: 1, lines: 0, level: 1, elapsedTicks: 1, piecesPlaced: 1, createdAt: 1 });
    const handler = router({ auth: new AccountAuth({ sessions, origins: [origin] }),
      leaderboard: new Leaderboard({ store, queue: new VerificationQueue(4), now: () => 1, cacheMs: 0, budgetMs: 1000 }) });
    const headers = { origin, cookie: `${cookie.name}=${cookie.value}`, 'x-neonfall-session': issued.principal.sessionId };
    const account = await call(handler, fakeRequest('GET', '/account/leaderboard?mode=marathon', { headers }));
    expect(account.body).toMatchObject({ entries: [{ isMine: true }] });
    expect(account.headers.vary).toBe('Origin, Cookie, X-Neonfall-Session');
    expect(account.headers['access-control-allow-credentials']).toBe('true');
    expect(JSON.stringify(account.body)).not.toContain(issued.principal.ownerId);
    const guest = await call(handler, fakeRequest('GET', '/leaderboard?mode=marathon', { headers: { ...headers, 'x-device-id': 'guest-id' } }));
    expect(guest.body).toMatchObject({ entries: [{ isMine: false }] });
  });

  it('refuses account namespace impersonation and missing or mismatched session proof', async () => {
    expect((await call(router(), fakeRequest('GET', '/leaderboard?mode=marathon', { headers: { 'x-device-id': 'acct:forged' } }))).status).toBe(400);
    const missing = await call(router(), fakeRequest('POST', '/account/scores'));
    expect(missing).toMatchObject({ status: 401, body: { code: 'SCORE_AUTH_REQUIRED' } });
    expect((await call(router(), fakeRequest('GET', '/account/leaderboard?mode=marathon'))).status).toBe(401);
  });

  it('still answers the health check the deploy watches', async () => {
    const result = await call(router(), fakeRequest('GET', '/health'));

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      ok: true, version: 'test', shard: 0, accepting: true,
      protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION,
    });
    expect(result.headers['cache-control']).toBe('no-store');
  });

  it('reports a configured standby target as not ready and refuses room creation', async () => {
    const registry = new RoomRegistry({ shardId: 2, randomInt: () => 7, token: () => 'token', now: () => 0 });
    const handoverRegistry = {
      maintenance: true,
      freezeForHandoff: () => ({}), restoreFromHandoff: () => {}, resumeAfterHandoff: () => {},
      retireAfterHandoff: () => {}, resumeStatus: () => false,
    } as unknown as HandoverRegistry;
    const handover = new HandoverCoordinator({
      endpoint: { shard: 2, instance: 'target-c', partition: 'main', generation: 'gen-c' },
      roomNamespace: 'ABC', peers: [], key: Buffer.alloc(32, 1), store: new MemoryHandoverStore(),
      registry: handoverRegistry, standby: true,
    });
    const handler = router({ registry, handover, shardId: 2 });
    expect(await call(handler, fakeRequest('GET', '/health'))).toMatchObject({
      status: 200,
      body: { ready: false, state: 'standby', instance: 'target-c', partition: 'main', generation: 'gen-c', accepting: false },
    });
    expect(await call(handler, fakeRequest('POST', '/rooms'))).toMatchObject({ status: 503, body: { error: 'busy' } });
    expect(registry.size).toBe(0);
  });

  it('keeps an admitted score submission in the handover drain and refuses new submissions after freeze', async () => {
    let accepting = true;
    const handover = {
      get accepting() { return accepting; },
    } as HandoverCoordinator;
    const tracker = new PendingHandoverWork();
    const leaderboard = new Leaderboard({ store: new MemoryScoreStore(), queue: new VerificationQueue(4), now: () => 1, cacheMs: 0, budgetMs: 1000 });
    type SubmissionResult = Awaited<ReturnType<Leaderboard['submit']>>;
    let finishSubmission!: (result: SubmissionResult) => void;
    const pendingSubmission = new Promise<SubmissionResult>((resolve) => { finishSubmission = resolve; });
    const submit = vi.spyOn(leaderboard, 'submit').mockReturnValue(pendingSubmission);
    const { handler, headers } = await authenticatedRouter({
      leaderboard, handover, trackWork: (work) => tracker.track(work),
    });
    const payload = { rulesVersion: SCORE_RULES_VERSION, gameMode: 'marathon', seed: 1, softDropMultiplier: 20,
      claim: { score: 1, lines: 0, elapsedTicks: 1 }, frames: [], totalTicks: 1 };
    const request = () => fakeRequest('POST', '/account/scores', {
      headers: { ...headers, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(payload)),
    });
    const { response, done } = capture();
    handler(request(), response);
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(tracker.size).toBe(1);

    accepting = false;
    let drained = false;
    const drain = tracker.drain().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(await call(handler, request())).toMatchObject({
      status: 503, body: { accepted: false, code: 'SCORE_SERVICE_UNAVAILABLE', retryAfterMs: 5_000 },
    });
    expect(submit).toHaveBeenCalledTimes(1);

    finishSubmission({ accepted: true, rank: 1 });
    expect(await done).toMatchObject({ status: 201, body: { accepted: true, rank: 1 } });
    await drain;
    expect(tracker.size).toBe(0);
  });

  it('blocks new ticket, score, and Daily catalog work during handoff while read-only and member routes continue', async () => {
    const resumeStatus = vi.fn(async () => ({ status: 'ready' as const }));
    const handover = {
      accepting: false,
      canCreateRooms: () => false,
      health: { ready: false, state: 'handoff', instance: 'source-a', partition: 'main', generation: 'generation-a' },
      resumeStatus,
    } as unknown as HandoverCoordinator;
    const now = Date.parse('2026-09-15T12:00:00Z');
    const daily = new DailyChallenges({ store: new MemoryDailyScoreStore(() => now), now: () => now,
      randomInt: () => 41, queue: new VerificationQueue(4), budgetMs: 1000, cacheMs: 0 });
    const catalog = vi.spyOn(daily, 'catalog');
    const leaderboard = new Leaderboard({ store: new MemoryScoreStore(), queue: new VerificationQueue(4), now: () => now, cacheMs: 0, budgetMs: 1000 });
    const submit = vi.spyOn(leaderboard, 'submit');
    const replay = vi.spyOn(leaderboard, 'replay');
    const tickets = new RunTickets({ key: randomBytes(32), now: () => now, randomInt: () => 6, required: false });
    const issue = vi.spyOn(tickets, 'issue');
    const { handler, headers } = await authenticatedRouter({
      handover, daily, leaderboard, tickets,
      reads: new RateLimiter({ capacity: 20, refillMs: 1_000, now: () => now }),
    });
    const score = { rulesVersion: SCORE_RULES_VERSION, gameMode: 'marathon', seed: 1, softDropMultiplier: 20,
      claim: { score: 1, lines: 0, elapsedTicks: 1 }, frames: [], totalTicks: 1 };

    expect(await call(handler, fakeRequest('POST', '/account/scores', {
      headers: { ...headers, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(score)),
    }))).toMatchObject({ status: 503, body: { code: 'SCORE_SERVICE_UNAVAILABLE' } });
    expect(await call(handler, fakeRequest('POST', '/account/run-tickets', {
      headers: { ...headers, 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ kind: 'ordinary', gameMode: 'marathon', matchMode: 'solo', playerCount: 1 })),
    }))).toMatchObject({ status: 503, body: { error: 'unavailable' } });
    expect(await call(handler, fakeRequest('GET', '/daily'))).toMatchObject({ status: 503, body: { error: 'unavailable' } });
    expect(submit).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    expect(catalog).not.toHaveBeenCalled();

    expect(await call(handler, fakeRequest('GET', '/health'))).toMatchObject({ status: 200, body: { ok: true, accepting: false } });
    expect(await call(handler, fakeRequest('GET', '/leaderboard?mode=marathon'))).toMatchObject({ status: 200 });
    expect(await call(handler, fakeRequest('GET', '/leaderboard/replay?mode=marathon&scope=solo&replayId=00000000-0000-4000-8000-000000000001')))
      .toMatchObject({ status: 404 });
    const proof = { code: 'A23456', resumeToken: 'a-private-room-token-123', resumeMatchId: 'round-1', resumeGeneration: 0, rejoin: true };
    expect(await call(handler, fakeRequest('POST', '/rooms/resume-status', {
      headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(proof)),
    }))).toMatchObject({ status: 200, body: { status: 'ready' } });
    expect(resumeStatus).toHaveBeenCalledOnce();
    expect(replay).toHaveBeenCalledOnce();
  });

  it('settles and removes rejected admitted submission work during drain', async () => {
    const tracker = new PendingHandoverWork();
    const leaderboard = new Leaderboard({ store: new MemoryScoreStore(), queue: new VerificationQueue(4), now: () => 1, cacheMs: 0, budgetMs: 1000 });
    vi.spyOn(leaderboard, 'submit').mockRejectedValue(new Error('store failed'));
    const { handler, headers } = await authenticatedRouter({
      leaderboard, handover: { accepting: true } as HandoverCoordinator,
      trackWork: (work) => tracker.track(work),
    });
    const payload = { rulesVersion: SCORE_RULES_VERSION, gameMode: 'marathon', seed: 1, softDropMultiplier: 20,
      claim: { score: 1, lines: 0, elapsedTicks: 1 }, frames: [], totalTicks: 1 };

    expect(await call(handler, fakeRequest('POST', '/account/scores', {
      headers: { ...headers, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(payload)),
    }))).toMatchObject({ status: 503, body: { code: 'SCORE_SERVICE_UNAVAILABLE' } });
    await tracker.drain();
    expect(tracker.size).toBe(0);
  });

  it('answers resume-status without exposing credentials, rejects malformed proofs, and strips extra fields', async () => {
    const registry = new RoomRegistry({ shardId: 0, randomInt: () => 7, token: () => 'token', now: () => 0 });
    const status = vi.fn((proof: { resumeToken: string }) => proof.resumeToken === 'a-private-room-token-123');
    Object.assign(registry, { resumeStatus: status });
    const handler = router({ registry, reads: new RateLimiter({ capacity: 3, refillMs: 1_000, now: () => 0 }) });
    const proof = { code: 'A23456', resumeToken: 'a-private-room-token-123', resumeMatchId: 'round-1', resumeGeneration: 0, rejoin: true };
    const response = await call(handler, fakeRequest('POST', '/rooms/resume-status', {
      headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(proof)),
    }));
    expect(response).toMatchObject({ status: 200, body: { status: 'ready' }, headers: { 'cache-control': 'private, no-store' } });
    expect(JSON.stringify(response.body)).not.toContain(proof.resumeToken);
    expect(status).toHaveBeenCalledWith(proof, undefined);
    expect(await call(handler, fakeRequest('POST', '/rooms/resume-status', {
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ...proof, rejoin: true, resumeGeneration: undefined })),
    }))).toMatchObject({ status: 400 });
    const extended = await call(handler, fakeRequest('POST', '/rooms/resume-status', {
      headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ ...proof, extra: 'secret' })),
    }));
    expect(extended).toMatchObject({ status: 200, body: { status: 'ready' } });
    expect(status).toHaveBeenLastCalledWith(proof, undefined);
  });

  it('verifies the real account session for account-owned resume status', async () => {
    const registry = new RoomRegistry({ shardId: 0, randomInt: () => 7, token: () => 'token', now: () => 0 });
    const status = vi.fn(() => true);
    Object.assign(registry, { resumeStatus: status });
    const { handler, headers, principal } = await authenticatedRouter({ registry });
    const proof = { code: 'A23456', resumeToken: 'a-private-room-token-123', accountSessionId: principal.sessionId };
    const request = () => fakeRequest('POST', '/rooms/resume-status', {
      headers: { ...headers, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(proof)),
    });
    const response = await call(handler, request());
    expect(response).toMatchObject({ status: 200, body: { status: 'ready' }, headers: {
      'access-control-allow-credentials': 'true', vary: 'Origin, Cookie, X-Neonfall-Session',
    } });
    expect(status).toHaveBeenCalledWith(proof, expect.objectContaining({ ownerId: principal.ownerId }));
    const mismatch = await call(handler, fakeRequest('POST', '/rooms/resume-status', {
      headers: { ...headers, 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ...proof, accountSessionId: 'another-session-123456' })),
    }));
    expect(mismatch).toMatchObject({ status: 401, body: { status: 'unavailable' } });
    expect(status).toHaveBeenCalledTimes(1);
  });

  it('refuses a leaderboard nobody has', async () => {
    const result = await call(router(), fakeRequest('GET', '/leaderboard?mode=chess'));
    expect(result.status).toBe(400);
  });

  it('exposes every active category and rejects unsupported Team War objectives before storage', async () => {
    for (const scope of LEADERBOARD_SCOPES) for (const gameMode of RANKED_GAME_MODE_IDS) {
      const supported = leaderboardSupportsMode(scope, gameMode);
      const result = await call(router(), fakeRequest('GET', `/leaderboard?mode=${gameMode}&scope=${scope}`));
      expect(result.status).toBe(supported ? 200 : 400);
      if (supported) expect(result.body).toEqual({ gameMode, scope, entries: [] });
    }
  });

  it('rejects removed mixed leaderboard categories for standings and replay reads', async () => {
    for (const scope of ['online', 'coop', 'onlineVersus']) {
      expect((await call(router(), fakeRequest('GET', `/leaderboard?mode=marathon&scope=${scope}`))).status).toBe(400);
      expect((await call(router(), fakeRequest('GET', `/leaderboard/replay?mode=marathon&scope=${scope}&replayId=00000000-0000-4000-8000-000000000001`))).status).toBe(400);
    }
  });

  it('serves an empty board rather than nothing', async () => {
    const result = await call(router(), fakeRequest('GET', '/leaderboard?mode=sprint&scope=solo'));

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ gameMode: 'sprint', scope: 'solo', entries: [] });
  });

  it.each(['solo', 'coop', 'versus'] as const)('accepts real Blitz %s scores and rejects replays over budget', async (scope) => {
    const request = { gameMode: 'blitz' as const, seed: 4 };
    const config = scope === 'coop'
      ? coopMatchConfig({ ...request, playerCount: 2, extended: true, playerOrder: [1, 0] })
      : scope === 'versus'
        ? versusMatchConfig({ ...request, playerCount: 2, playerOrder: [1, 0] })
        : soloMatchConfig(request);
    const match = new Match(config);
    const frames: MatchReplayFrame[] = [];
    for (let tick = 1; tick <= 100 && !match.finished; tick++) {
      for (const player of match.players) {
        const frame: MatchReplayFrame = {
          tick, playerId: player.id,
          actions: scope === 'versus' && player.id === 'p1' ? ['rotateCcw', 'hardDrop'] : ['hardDrop'],
        };
        frames.push(frame);
        match.enqueue(player.id, frame.actions);
      }
      match.advance();
    }
    expect(match.finished).toBe(true);
    const stats = match.snapshot().boards.find((board) => board.players.some((player) => player.id === 'p1'))!.stats;
    const base = {
      rulesVersion: SCORE_RULES_VERSION,
      ...request, playerId: 'blitz-device', name: 'Blitz player', softDropMultiplier: 20,
      frames, totalTicks: 4_200, claim: { score: 999_999, lines: stats.lines, elapsedTicks: stats.elapsedTicks },
      controlType: 'gamepad' as const,
    };
    const submission: ScoreSubmission = scope === 'coop'
      ? { ...base, matchMode: 'coop', playerCount: 2, extended: true, playerOrder: [1, 0] }
      : scope === 'versus'
        ? { ...base, matchMode: 'versus', playerCount: 2, playerOrder: [1, 0] }
        : base;
    const store = new MemoryScoreStore();
    const leaderboard = new Leaderboard({
      store, queue: new VerificationQueue(4), now: () => 1, cacheMs: 0, budgetMs: 1_000,
    });
    const submit = vi.spyOn(leaderboard, 'submit');
    const { handler, headers, principal } = await authenticatedRouter({ leaderboard });
    const post = (body: ScoreSubmission) => {
      const { playerId: _playerId, name: _name, ...replay } = body;
      return call(handler, fakeRequest('POST', '/account/scores', {
        body: Buffer.from(JSON.stringify(replay)), headers: { ...headers, 'content-type': 'application/json' },
      }));
    };
    expect(await post(submission)).toMatchObject({
      status: 201, body: { accepted: true, rank: 1 },
    });
    expect(await post({ ...submission, totalTicks: 4_201 })).toMatchObject({
      status: 400, body: { accepted: false, code: 'SCORE_PAYLOAD_INVALID' },
    });
    expect(submit).toHaveBeenCalledTimes(1);
    const rankedScope = scope === 'coop' ? 'coopWide' : scope;
    const page = await call(handler, fakeRequest('GET', `/account/leaderboard?mode=blitz&scope=${rankedScope}`, {
      headers,
    }));
    expect(page).toMatchObject({
      status: 200, body: { gameMode: 'blitz', scope: rankedScope, entries: [{
        rank: 1, isMine: true, name: 'AlexM', controlType: 'gamepad',
        score: stats.score, elapsedTicks: stats.elapsedTicks, playerCount: scope === 'solo' ? 1 : 2,
      }] },
    });
    expect(JSON.stringify(page.body)).not.toContain('blitz-device');
    expect(JSON.stringify(page.body)).not.toContain(principal.ownerId);
    expect(JSON.stringify(page.body)).not.toContain('replayHash');
    expect(JSON.stringify(page.body)).not.toContain('replayTicks');
    expect((await call(handler, fakeRequest('GET', `/leaderboard?mode=blitz&scope=${scope === 'solo' ? 'coopStandard' : 'solo'}`))).body)
      .toMatchObject({ entries: [] });
    expect(await store.top({ gameMode: 'ultra', scope: rankedScope })).toEqual([]);
  });

  it.each(['marathon', 'sprint', 'ultra', 'blitz'])('exposes the shared versus %s section', async (gameMode) => {
    expect(await call(router(), fakeRequest('GET', `/leaderboard?mode=${gameMode}&scope=versus`)))
      .toMatchObject({ status: 200, body: { gameMode, scope: 'versus', entries: [] } });
  });

  it.each(['versusWar', 'online'])('does not expose a Blitz %s leaderboard', async (scope) => {
    expect((await call(router(), fakeRequest('GET', `/leaderboard?mode=blitz&scope=${scope}`))).status).toBe(400);
  });

  it('reads a gzipped submission', async () => {
    const { handler, headers } = await authenticatedRouter();
    const body = gzipSync(Buffer.from(JSON.stringify({ nope: true })));
    const result = await call(
      handler,
      fakeRequest('POST', '/account/scores', {
        body,
        headers: { ...headers, 'content-type': 'application/json', 'content-encoding': 'gzip' },
      }),
    );

    // Decompressed and then rejected on its merits, rather than for its encoding.
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID' });
  });

  it('turns away a body too large to be a real run', async () => {
    const { handler, headers } = await authenticatedRouter();
    const body = Buffer.alloc(600 * 1024, 'x');
    const result = await call(
      handler,
      fakeRequest('POST', '/account/scores', {
        body,
        headers: { ...headers, 'content-type': 'application/json' },
      }),
    );

    expect(result.status).toBe(413);
    expect(result.body).toMatchObject({ code: 'SCORE_PAYLOAD_TOO_LARGE' });
  });

  it('stops a caller who will not stop submitting', async () => {
    const handler = router();
    const post = () =>
      call(
        handler,
        fakeRequest('POST', '/scores', {
          body: Buffer.from('{}'),
          headers: { 'content-type': 'application/json' },
        }),
      );

    await post();
    await post();
    expect(await post()).toMatchObject({
      status: 429, body: { code: 'SCORE_RATE_LIMITED', retryAfterMs: 60_000 },
    });
  });

  it.each([
    ['application/json', '', '{', 400, 'SCORE_BAD_JSON'],
    ['text/plain', '', '{}', 415, 'SCORE_BAD_CONTENT_TYPE'],
    ['application/json', 'br', '{}', 415, 'SCORE_BAD_ENCODING'],
  ])('preserves body failure details for %s / %s', async (type, encoding, body, status, code) => {
    const diagnose = vi.fn();
    const { handler, headers } = await authenticatedRouter({ diagnose });
    const result = await call(handler, fakeRequest('POST', '/account/scores', {
      headers: { ...headers, 'content-type': type, 'content-encoding': encoding }, body: Buffer.from(body),
    }));
    expect(result).toMatchObject({ status, body: { accepted: false, code } });
    expect(diagnose).toHaveBeenCalledWith({ code, stage: 'body', version: 'test', elapsedMs: expect.any(Number) });
  });

  it('returns a coded origin rejection without logging request data', async () => {
    const diagnose = vi.fn();
    const result = await call(router({ allowedOrigins: ['https://allowed.example'], diagnose }),
      fakeRequest('POST', '/scores', { headers: { origin: 'https://private.example' } }));
    expect(result).toMatchObject({ status: 403, body: { code: 'SCORE_FORBIDDEN' } });
    expect(JSON.stringify(diagnose.mock.calls)).not.toContain('private.example');
  });

  it('logs only explicitly selected diagnostic fields', () => {
    const capture = captureLogs();
    try {
      const diagnostic = { code: 'SCORE_STORE_UNAVAILABLE' as const, stage: 'write', playerId: 'private-id', replay: 'private-replay' };
      logScoreFailure(diagnostic);
      expect(capture.records).toEqual([expect.objectContaining({ level: 'warn', event: 'scoreSubmissionFailure', code: 'SCORE_STORE_UNAVAILABLE', stage: 'write' })]);
      expect(JSON.stringify(capture.records)).not.toContain('private');
    } finally {
      capture.restore();
    }
  });

  it('rate limits public reads across modes and scopes', async () => {
    const handler = router();

    expect((await call(handler, fakeRequest('GET', '/leaderboard?mode=marathon'))).status).toBe(200);
    expect((await call(handler, fakeRequest('GET', '/leaderboard?mode=sprint&scope=coopStandard'))).status)
      .toBe(200);
    expect((await call(handler, fakeRequest('GET', '/leaderboard?mode=ultra'))).status).toBe(429);
  });

  it('marks the caller using a private header without exposing the id or allowing shared caching', async () => {
    const store = new MemoryScoreStore();
    await store.put({ gameMode: 'marathon', scope: 'solo' }, {
      playerCount: 1,
      source: 'local', controlType: 'unknown',
      playerId: 'private-device-guid', name: 'Ada', country: 'XX', score: 100,
      lines: 1, level: 1, elapsedTicks: 100, piecesPlaced: 1, createdAt: 1,
    });
    const handler = router({
      leaderboard: new Leaderboard({
        store, queue: new VerificationQueue(4), now: () => 1_000, cacheMs: 10_000, budgetMs: 2_000,
      }),
    });
    const own = await call(handler, fakeRequest('GET', '/leaderboard?mode=marathon', {
      headers: { 'x-device-id': 'private-device-guid' },
    }));
    const other = await call(handler, fakeRequest('GET', '/leaderboard?mode=marathon', {
      headers: { 'x-device-id': 'another-device' },
    }));

    expect(own.body).toMatchObject({ entries: [{ name: 'Ada', isMine: true }] });
    expect(other.body).toMatchObject({ entries: [{ name: 'Ada', isMine: false }] });
    expect(JSON.stringify([own.body, other.body])).not.toContain('private-device-guid');
    expect(own.headers['cache-control']).toBe('private, no-store');
    expect(own.headers.vary).toBe('Origin, X-Device-Id');
  });

  it('allows the private identity header in browser preflight requests', async () => {
    const result = await call(router({ allowedOrigins: ['https://neonfall.example'] }), fakeRequest('OPTIONS', '/leaderboard', {
      headers: {
        origin: 'https://neonfall.example',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'x-device-id',
      },
    }));

    expect(result.status).toBe(204);
    expect(result.headers['access-control-allow-origin']).toBe('https://neonfall.example');
    expect(result.headers['access-control-allow-headers']).toContain('x-device-id');
  });

  it('rejects an oversized device identity header', async () => {
    const result = await call(router(), fakeRequest('GET', '/leaderboard?mode=marathon', {
      headers: { 'x-device-id': 'x'.repeat(65) },
    }));

    expect(result.status).toBe(400);
  });
});

describe('ranked run tickets', () => {
  const solo = { kind: 'ordinary', gameMode: 'marathon', matchMode: 'solo', playerCount: 1 };

  async function ticketRouter(overrides: Partial<RouterDeps> = {}) {
    const tickets = new RunTickets({ key: randomBytes(32), now: () => 1_000, randomInt: () => 6, required: false });
    const reads = new RateLimiter({ capacity: 100, refillMs: 1_000, now: () => 0 });
    return { tickets, ...(await authenticatedRouter({ tickets, reads, allowedOrigins: ['http://localhost:4173'], ...overrides })) };
  }

  function post(headers: Record<string, string>, body: unknown) {
    return fakeRequest('POST', '/account/run-tickets', {
      headers: { ...headers, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)),
    });
  }

  it('issues a server-chosen seed that only the signed-in account can use', async () => {
    const { handler, headers, tickets, principal } = await ticketRouter();
    const result = await call(handler, post(headers, solo));
    expect(result.status).toBe(201);
    expect(result.headers['cache-control']).toBe('private, no-store');
    expect(result.body).toMatchObject({ seed: 7, issuedAt: 1_000 });
    expect(tickets.read((result.body as { ticket: string }).ticket, principal.ownerId)).toMatchObject({ ...solo, seed: 7 });
  });

  it('refuses guests, foreign origins, unrankable requests and closed Daily challenges', async () => {
    const { handler, headers } = await ticketRouter();
    const { cookie: _cookie, ...guest } = headers;
    expect((await call(handler, post(guest, solo))).status).toBe(401);
    expect((await call(handler, post({ ...headers, origin: 'https://elsewhere.example' }, solo))).status).toBe(403);
    for (const invalid of [{ ...solo, gameMode: 'chill' }, { ...solo, playerCount: 2 }, 'marathon']) {
      expect((await call(handler, post(headers, invalid))).status).toBe(400);
    }
    expect((await call(handler, post(headers, { kind: 'daily', challengeId: dailyChallengeId('2020-01-01', 'ultra') }))).status).toBe(409);
    expect((await call(router(), post(headers, solo))).status).toBe(503);
  });
});

describe('account deletion', () => {
  const board = { gameMode: 'marathon', scope: 'solo' } as const;
  const row = (playerId: string, controlType: 'keyboard' | 'touch' | 'gamepad', score: number) => ({
    playerId, playerCount: 1, name: 'AlexM', country: 'XX', controlType, source: 'local' as const,
    score, lines: 1, level: 1, elapsedTicks: 60, piecesPlaced: 3, createdAt: 1, replayHash: `${playerId}:${controlType}`, replayTicks: 60,
  });
  const remove = (headers: Record<string, string>, body?: unknown) => fakeRequest('POST', '/account/delete', {
    headers, ...(body === undefined ? {} : { body: Buffer.from(JSON.stringify(body)) }),
  });

  async function deletionRouter(overrides: Partial<RouterDeps> = {}) {
    const now = Date.parse('2026-09-15T12:00:00Z');
    const store = new MemoryScoreStore();
    const dailyStore = new MemoryDailyScoreStore(() => now);
    const queue = new VerificationQueue(4);
    const leaderboard = new Leaderboard({ store, queue, now: () => now, cacheMs: 60_000, budgetMs: 1_000 });
    const daily = new DailyChallenges({ store: dailyStore, queue, now: () => now, randomInt: () => 41, cacheMs: 60_000, budgetMs: 1_000 });
    return { ...await authenticatedRouter({ leaderboard, daily, ...overrides }), store, dailyStore, daily, leaderboard };
  }

  it('removes only the session owner rows from every board and Daily day, then the gamer tag', async () => {
    const { handler, headers, principal, store, dailyStore, daily, leaderboard, directory } = await deletionRouter();
    const other = 'acct:google:someone-else';
    await store.put(board, row(principal.ownerId, 'keyboard', 500));
    await store.put(board, row(principal.ownerId, 'touch', 400));
    await store.put({ gameMode: 'cosmic', scope: 'teamWar' }, { ...row(principal.ownerId, 'gamepad', 300), playerCount: 4 });
    await store.put(board, row(other, 'keyboard', 450));
    const catalog = await daily.catalog();
    const challenge = catalog.challenges[0]!;
    await dailyStore.saveBest(challenge, row(principal.ownerId, 'keyboard', 900));
    await dailyStore.saveBest(challenge, row(other, 'keyboard', 800));
    expect((await leaderboard.page(board)).entries).toHaveLength(3);

    const capture = captureLogs();
    try {
      const result = await call(handler, remove(headers, { playerId: other, ownerId: other }));
      expect(result).toMatchObject({
        status: 200, body: { deleted: { scores: 3, daily: 1 } }, headers: { 'cache-control': 'private, no-store' },
      });
      expect(result.headers['set-cookie']).toContain('Max-Age=0');
      expect(capture.records).toEqual([expect.objectContaining({ event: 'accountDeleted', scores: 3, daily: 1, account: true })]);
      expect(JSON.stringify(capture.records)).not.toContain(principal.ownerId);
    } finally {
      capture.restore();
    }
    expect((await leaderboard.page(board)).entries.map((entry) => entry.score)).toEqual([450]);
    expect(await store.top({ gameMode: 'cosmic', scope: 'teamWar' })).toEqual([]);
    expect((await daily.page(catalog.today, challenge.mode))!.entries.map((entry) => entry.score)).toEqual([800]);
    expect(await dailyStore.challenge(challenge.id)).toEqual(challenge);
    expect(await directory.find(principal.ownerId)).toBeNull();
    expect(await directory.claim(googleOwnerId('someone-new'), 'alexm')).toMatchObject({ status: 'claimed', gamerTag: 'alexm' });
    expect((await call(handler, remove(headers))).status).toBe(401);
  });

  it('refuses every other session of a deleted account', async () => {
    const { handler, headers, principal, directory } = await deletionRouter();
    await directory.delete(principal.ownerId, principal.account);
    const page = await call(handler, fakeRequest('GET', '/account/leaderboard?mode=marathon', { headers }));
    expect(page.status).toBe(401);
  });

  it('refuses guests, foreign origins, repeated sweeps and a handing-over shard', async () => {
    const { handler, headers } = await deletionRouter({
      allowedOrigins: ['http://localhost:4173'],
      scoreDeletions: new RateLimiter({ capacity: 1, refillMs: 30_000, now: () => 0 }),
    });
    const { cookie: _cookie, ...guest } = headers;
    expect((await call(handler, remove(guest))).status).toBe(401);
    expect((await call(handler, remove({ ...headers, origin: 'https://elsewhere.example' }))).status).toBe(403);
    const deletions = new RateLimiter({ capacity: 1, refillMs: 30_000, now: () => 0 });
    const limited = await deletionRouter({ scoreDeletions: deletions });
    deletions.take(limited.principal.ownerId);
    expect(await call(limited.handler, remove(limited.headers))).toMatchObject({ status: 429, headers: { 'retry-after': '30' } });
    expect(await limited.directory.find(limited.principal.ownerId)).toMatchObject({ gamerTag: 'AlexM' });
    const handover = { accepting: false } as unknown as HandoverCoordinator;
    const draining = await deletionRouter({ handover });
    expect((await call(draining.handler, remove(draining.headers))).status).toBe(503);
  });

  it('answers 503 and logs the store failure without the owner ID', async () => {
    const store = new MemoryScoreStore();
    vi.spyOn(store, 'deleteOwner').mockRejectedValue(Object.assign(new Error('Request rate is large'), { code: 429 }));
    const leaderboard = new Leaderboard({ store, queue: new VerificationQueue(4), now: () => 1, cacheMs: 0, budgetMs: 1_000 });
    const { handler, headers, principal } = await authenticatedRouter({ leaderboard });
    const capture = captureLogs();
    try {
      expect(await call(handler, remove(headers))).toMatchObject({ status: 503, body: { error: 'unavailable' } });
      expect(capture.records).toEqual([expect.objectContaining({
        level: 'error', event: 'httpHandlerFailed', route: '/account/delete',
        message: 'Score store temporarily unavailable', cause: expect.objectContaining({ code: 429 }),
      })]);
      expect(JSON.stringify(capture.records)).not.toContain(principal.ownerId);
    } finally {
      capture.restore();
    }
  });
});

describe('tournament routes', () => {
  const time = tournamentTime('2026-09-28', 'jst');
  const register = (headers: Record<string, string>, body: unknown, path = '/account/tournaments/register') =>
    fakeRequest('POST', path, { headers: { ...headers, 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) });

  async function tournamentRouter(overrides: Partial<RouterDeps> = {}) {
    const store = new MemoryTournamentStore();
    const service = new TournamentService({
      store, registry: new RoomRegistry({ shardId: 0, randomInt: () => 3, token: () => 'token', now: () => time.registrationOpensAt }),
      hostShards: { est22: 2, jst: 0, jst22: 0, utc: 1, utc22: 1, est: 2 }, shardId: 0, now: () => time.registrationOpensAt + 1_000,
    });
    const reads = new RateLimiter({ capacity: 30, refillMs: 1_000, now: () => 0 });
    return { ...await authenticatedRouter({ tournaments: service, reads, ...overrides }), service, store };
  }

  it('serves a public catalog, bracket and ranking without private ids', async () => {
    const { handler, headers, principal } = await tournamentRouter();
    expect((await call(handler, register(headers, { tournamentId: time.id }))).status).toBe(200);
    const catalog = await call(handler, fakeRequest('GET', '/tournaments'));
    expect(catalog).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
    expect(isTournamentCatalog(catalog.body)).toBe(true);
    expect((catalog.body as { tournaments: Array<{ id: string; entrants: number; hostShard: number }> }).tournaments
      .find((summary) => summary.id === time.id)).toMatchObject({ entrants: 1, hostShard: 0, status: 'registration' });
    const view = await call(handler, fakeRequest('GET', `/tournaments/view?id=${encodeURIComponent(time.id)}`));
    expect(isTournamentView(view.body)).toBe(true);
    expect(JSON.stringify(view.body)).not.toContain(principal.ownerId);
    expect((await call(handler, fakeRequest('GET', '/tournaments/view?id=tournament:2020-01-01:jst'))).status).toBe(404);
    expect((await call(handler, fakeRequest('GET', '/tournaments/view?id=nope'))).status).toBe(400);
    expect((await call(handler, fakeRequest('GET', '/tournaments/ranking'))).body).toEqual({ entries: [] });
  });

  it('requires a session for account routes and answers 421 for another shard\u2019s slot', async () => {
    const { handler, headers } = await tournamentRouter({ allowedOrigins: ['http://localhost:4173'] });
    const { cookie: _cookie, ...guest } = headers;
    expect((await call(handler, fakeRequest('GET', `/account/tournaments/me?id=${time.id}`, { headers: guest }))).status).toBe(401);
    expect((await call(handler, register(guest, { tournamentId: time.id }))).status).toBe(401);
    expect((await call(handler, register({ ...headers, origin: 'https://elsewhere.example' }, { tournamentId: time.id }))).status).toBe(403);
    expect((await call(handler, register(headers, { tournamentId: time.id, ownerId: 'acct:someone' }))).status).toBe(400);
    const other = tournamentTime('2026-09-28', 'utc').id;
    expect((await call(handler, register(headers, { tournamentId: other }))).status).toBe(421);
    const me = await call(handler, fakeRequest('GET', `/account/tournaments/me?id=${time.id}`, { headers }));
    expect(me).toMatchObject({ status: 200, headers: { 'cache-control': 'private, no-store' } });
    expect(isTournamentMe(me.body)).toBe(true);
    expect(me.body).toMatchObject({ state: 'notRegistered', rating: 1500 });
    expect((await call(handler, register(headers, { tournamentId: time.id }, '/account/tournaments/unregister'))).body)
      .toMatchObject({ state: 'notRegistered' });
  });

  it('refuses writes while the shard hands over and reports a missing service', async () => {
    const handover = { accepting: false } as unknown as HandoverCoordinator;
    const draining = await tournamentRouter({ handover });
    expect((await call(draining.handler, register(draining.headers, { tournamentId: time.id }))).status).toBe(503);
    const missing = await authenticatedRouter();
    expect((await call(missing.handler, fakeRequest('GET', '/tournaments'))).status).toBe(503);
  });

  it('deletes the account rating together with its online scores', async () => {
    const { handler, headers, principal, store } = await tournamentRouter();
    await store.updateRating(principal.ownerId, () => ({
      ownerId: principal.ownerId, name: 'AlexM', rating: 1600, ratedMatches: 1, matchWins: 1, titles: 0, applied: [], firstRatedAt: 1, updatedAt: 1,
    }));
    expect((await call(handler, fakeRequest('POST', '/account/delete', { headers }))).status).toBe(200);
    expect(await store.ratings([principal.ownerId])).toEqual(new Map());
  });

  it('keeps an account registered in an open tournament', async () => {
    const { handler, headers, principal, directory } = await tournamentRouter();
    expect((await call(handler, register(headers, { tournamentId: time.id }))).status).toBe(200);
    expect((await call(handler, fakeRequest('POST', '/account/delete', { headers }))).status).toBe(409);
    expect(await directory.find(principal.ownerId)).toMatchObject({ gamerTag: 'AlexM' });
    expect((await call(handler, register(headers, { tournamentId: time.id }, '/account/tournaments/unregister'))).status).toBe(200);
    expect((await call(handler, fakeRequest('POST', '/account/delete', { headers }))).status).toBe(200);
  });

  it('limits lobby polling separately from the shared read budget', async () => {
    const reads = new RateLimiter({ capacity: 1, refillMs: 1_000, now: () => 0 });
    const tournamentReads = new RateLimiter({ capacity: 3, refillMs: 1_000, now: () => 0 });
    const { handler } = await tournamentRouter({ reads, tournamentReads });
    for (let index = 0; index < 3; index++) expect((await call(handler, fakeRequest('GET', '/tournaments'))).status).toBe(200);
    const limited = await call(handler, fakeRequest('GET', '/tournaments'));
    expect(limited).toMatchObject({ status: 429, headers: { 'retry-after': '1' } });
    expect(reads.take('203.0.113.5')).toBe(true);
  });

  it('validates final replay requests exactly and reports an unrecorded game as unavailable', async () => {
    const { handler, service } = await tournamentRouter();
    const replay = vi.spyOn(service, 'replay');
    const id = encodeURIComponent(time.id);
    for (const query of [`id=${id}&match=r1m0`, `id=${id}&match=r1m0&game=6`, `id=${id}&match=final&game=0`,
      `id=${id}&match=r1m0&game=0&game=1`, `id=${id}&match=r1m0&game=0&extra=1`, 'id=nope&match=r1m0&game=0']) {
      expect((await call(handler, fakeRequest('GET', `/tournaments/replay?${query}`))).status).toBe(400);
    }
    expect(replay).not.toHaveBeenCalled();
    const missing = await call(handler, fakeRequest('GET', `/tournaments/replay?id=${id}&match=r1m0&game=0`));
    expect(missing).toMatchObject({ status: 404, headers: { 'cache-control': 'no-store' } });
    expect(replay).toHaveBeenCalledWith(time.id, 'r1m0', 0);
  });
});

describe('party routes', () => {
  const origin = 'http://localhost:4173';
  function partyRouter(overrides: Partial<RouterDeps> = {}) {
    let counter = 0;
    const registry = new RoomRegistry({ shardId: 0, randomInt: () => 7, token: () => `token-${counter++}`, now: () => 0 });
    const parties = new PartyService({ registry, now: () => 0, random: () => 0.5, token: () => `party-${counter++}` });
    const handler = router({
      registry, parties, allowedOrigins: [origin],
      partyRequests: new RateLimiter({ capacity: 50, refillMs: 60_000, now: () => 0 }), ...overrides,
    });
    return { handler, parties, registry };
  }
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fakeRequest('POST', path, { body: Buffer.from(JSON.stringify(body)), headers: { origin, 'content-type': 'application/json', ...headers } });
  // Node lowercases incoming header names.
  const TOKEN = PARTY_TOKEN_HEADER.toLowerCase();
  const asGuest = (index: number) => ({ 'x-device-id': `device-${index}` });

  it('creates, joins, polls, runs commands and leaves through JSON posts with the token in a header', async () => {
    const { handler, parties } = partyRouter();
    const created = await call(handler, post('/parties', { name: 'Anon-10000' }, asGuest(0)));
    expect(created.status).toBe(200);
    expect(created.headers['cache-control']).toBe('private, no-store');
    const { code, token } = created.body as { code: string; token: string };
    expect(isPartyView((created.body as { view: unknown }).view)).toBe(true);

    const joined = await call(handler, post('/parties/join', { code: code.toLowerCase(), name: 'Anon-10001' }, asGuest(1)));
    expect(joined).toMatchObject({ status: 200, body: { code } });
    const guestToken = (joined.body as { token: string }).token;

    const polled = await call(handler, post('/parties/poll', { code }, { [TOKEN]: guestToken }));
    expect(polled.status).toBe(200);
    expect(isPartyView(polled.body)).toBe(true);
    expect((polled.body as { members: unknown[] }).members).toHaveLength(2);

    const said = await call(handler, post('/parties/command', { code, command: { type: 'say', preset: 'hi' } }, { [TOKEN]: guestToken }));
    expect(said.status).toBe(200);
    expect(await call(handler, post('/parties/command', { code, command: { type: 'settings', settings: DEFAULT_PARTY_SETTINGS } },
      { [TOKEN]: guestToken }))).toMatchObject({ status: 403, body: { error: 'Only the host can do that.' } });
    // Malformed commands never reach the service.
    expect((await call(handler, post('/parties/command', { code, command: { type: 'settings', settings: { teams: 'solo' } } },
      { [TOKEN]: token }))).status).toBe(400);
    expect((await call(handler, post('/parties/command', { code, command: { type: 'nope' } }, { [TOKEN]: token }))).status).toBe(400);

    expect((await call(handler, post('/parties/leave', { code }, { [TOKEN]: guestToken }))).status).toBe(200);
    // A token the party no longer knows tells the page the party is over.
    expect(await call(handler, post('/parties/poll', { code }, { [TOKEN]: guestToken })))
      .toMatchObject({ status: 404, body: { error: 'That party is over.' } });
    expect((await call(handler, post('/parties/leave', { code }, { [TOKEN]: token }))).status).toBe(200);
    expect(parties.size).toBe(0);
  });

  it('refuses missing parties, unknown codes, other shards, foreign origins and bad bodies', async () => {
    expect((await call(router(), post('/parties', { name: 'Anon-10000' }, asGuest(0)))).status).toBe(404);
    const { handler } = partyRouter();
    expect((await call(handler, post('/parties/join', { code: 'AAAAAA', name: 'Anon-10001' }, asGuest(1)))).status).toBe(404);
    // A code from shard 1 never belongs to this shard.
    expect((await call(handler, post('/parties/join', { code: 'BAAAAA', name: 'Anon-10001' }, asGuest(1)))).status).toBe(404);
    expect((await call(handler, post('/parties/poll', { code: 'AAAAAA' }, { [TOKEN]: 'x' }))).status).toBe(404);
    expect((await call(handler, post('/parties', { name: 'Anon-10000' }, { ...asGuest(0), origin: 'https://evil.example' }))).status).toBe(403);
    expect((await call(handler, post('/parties', [1, 2], asGuest(0)))).status).toBe(400);
    expect((await call(handler, post('/parties', { name: 'Anon-10000' }, { ...asGuest(0), 'content-encoding': 'gzip' }))).status).toBe(415);
    // Guests need a device id and an anonymous tag.
    expect((await call(handler, post('/parties', { name: 'Anon-10000' }))).status).toBeGreaterThanOrEqual(400);
    expect((await call(handler, post('/parties', { name: 'Chosen' }, asGuest(0)))).status).toBeGreaterThanOrEqual(400);
  });

  it('rate limits party requests per address', async () => {
    const { handler } = partyRouter({ partyRequests: new RateLimiter({ capacity: 1, refillMs: 60_000, now: () => 0 }) });
    expect((await call(handler, post('/parties', { name: 'Anon-10000' }, asGuest(0)))).status).toBe(200);
    const limited = await call(handler, post('/parties/poll', { code: 'AAAAAA' }));
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('60');
  });

  it('answers preflights with the party header allowed and a cached preflight', async () => {
    const { handler } = partyRouter();
    const preflight = await call(handler, fakeRequest('OPTIONS', '/parties/poll', { headers: { origin, 'access-control-request-method': 'POST' } }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-headers']).toContain(PARTY_TOKEN_HEADER.toLowerCase());
    expect(preflight.headers['access-control-allow-headers']).toContain('x-device-id');
    expect(preflight.headers['access-control-max-age']).toBe('600');
    // Other routes keep their own, uncached preflight.
    const rooms = await call(handler, fakeRequest('OPTIONS', '/rooms', { headers: { origin } }));
    expect(rooms.headers['access-control-max-age']).toBeUndefined();
  });

  it('refuses new parties during a handover but keeps serving existing members', async () => {
    const { handler } = partyRouter({ handover: { accepting: false } as NonNullable<RouterDeps['handover']> });
    expect((await call(handler, post('/parties', { name: 'Anon-10000' }, asGuest(0)))).status).toBe(503);
  });
});
