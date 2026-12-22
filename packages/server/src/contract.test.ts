import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { assertMatches } from '@neonfall/contract/testing';
import { NETWORK_PROTOCOL_VERSION } from '@neonfall/core/net';
import { MIN_NETWORK_PROTOCOL_VERSION } from '@neonfall/core/net/protocol';
import type { DailyScoreSubmission, ScoreSubmission } from '@neonfall/core/net';
import { createRouter } from './http/router';
import type { Room } from './rooms/Room';
import { RoomRegistry } from './rooms/RoomRegistry';
import { DailyChallenges } from './scores/daily/DailyChallenges';
import { MemoryDailyScoreStore } from './scores/daily/DailyScoreStore';
import { Leaderboard } from './scores/Leaderboard';
import { NO_COUNTRIES } from './scores/geo';
import { MemoryScoreStore } from './scores/store/ScoreStore';
import { VerificationQueue } from './scores/verify';
import { RateLimiter } from './rateLimit';

const FIXED_NOW = Date.parse('2026-09-25T12:00:00.000Z');

interface CapturedResponse {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

function jsonRoundTrip(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function assertWire(name: Parameters<typeof assertMatches>[0], value: unknown): void {
  assertMatches(name, jsonRoundTrip(value));
}

function request(method: string, url: string): IncomingMessage {
  const stream = Readable.from([]) as unknown as IncomingMessage;
  stream.method = method;
  stream.url = url;
  stream.headers = {};
  Object.defineProperty(stream, 'socket', { value: { remoteAddress: '203.0.113.7' } });
  return stream;
}

function invoke(handler: ReturnType<typeof createRouter>, incoming: IncomingMessage): Promise<CapturedResponse> {
  let settle: (response: CapturedResponse) => void = () => {};
  const done = new Promise<CapturedResponse>((resolve) => { settle = resolve; });
  const headers: Record<string, string> = {};
  let status = 0;
  const response = {
    setHeader(name: string, value: string) { headers[name.toLowerCase()] = value; },
    writeHead(code: number) { status = code; return response; },
    end(body?: string) { settle({ status, body: body === undefined ? null : JSON.parse(body), headers }); },
  } as unknown as ServerResponse;
  handler(incoming, response);
  return done;
}

function createTestRouter(registry: RoomRegistry) {
  const now = FIXED_NOW;
  return createRouter({
    registry,
    leaderboard: new Leaderboard({
      store: new MemoryScoreStore(), queue: new VerificationQueue(4), now: () => now, cacheMs: 0, budgetMs: 1_000,
    }),
    countries: NO_COUNTRIES,
    submissions: new RateLimiter({ capacity: 4, refillMs: 60_000, now: () => now }),
    reads: new RateLimiter({ capacity: 8, refillMs: 1_000, now: () => now }),
    roomCreations: new RateLimiter({ capacity: 4, refillMs: 60_000, now: () => now }),
    shardId: 0,
    version: 'contract-test',
    accepting: true,
    allowedOrigins: [],
    diagnose: () => {},
  });
}

describe('server JSON contract conformance', () => {
  it('validates real Room, registry discovery, and router outputs', async () => {
    let randomDraw = 0;
    const registry = new RoomRegistry({
      shardId: 0, randomInt: (maximum) => randomDraw++ % maximum, token: () => 'contract-token', now: () => FIXED_NOW,
    });
    const room: Room = registry.create('public');
    room.join('Ada', () => {});
    const roomState = room.state();
    const summary = room.publicSummary();
    expect(summary).not.toBeNull();
    assertWire('RoomState', roomState);
    assertWire('PublicRoomSummary', summary);
    assertWire('PublicRoomPage', {
      shard: registry.shardId, protocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION, rooms: registry.publicRooms(),
    });

    const handler = createTestRouter(registry);
    const health = await invoke(handler, request('GET', '/health'));
    expect(health.status).toBe(200);
    assertWire('HealthStatus', health.body);

    const created = await invoke(handler, request('POST', '/rooms'));
    expect(created.status).toBe(201);
    assertWire('CreatedRoom', created.body);

    const publicPage = await invoke(handler, request('GET', '/rooms/public'));
    expect(publicPage.status).toBe(200);
    assertWire('PublicRoomPage', publicPage.body);
  });

  it('validates pages and submit results returned by score services', async () => {
    const now = FIXED_NOW;
    const queue = new VerificationQueue(4);
    const scoreStore = new MemoryScoreStore();
    await scoreStore.put({ gameMode: 'marathon', scope: 'solo' }, {
      playerId: 'device-player', playerCount: 1, source: 'local', controlType: 'keyboard',
      name: 'Ada', country: 'XX', score: 100, lines: 1, level: 1, elapsedTicks: 60,
      piecesPlaced: 1, createdAt: FIXED_NOW,
    });
    const leaderboard = new Leaderboard({
      store: scoreStore, queue, now: () => now, cacheMs: 0, budgetMs: 1_000,
    });
    const page = await leaderboard.page({ gameMode: 'marathon', scope: 'solo' }, 'device-player');
    expect(page.entries).toHaveLength(1);
    assertWire('LeaderboardPage', page);

    const submitResult = await leaderboard.submit({} as ScoreSubmission, 'XX');
    expect(submitResult.accepted).toBe(false);
    assertWire('SubmitResult', submitResult);

    const dailyStore = new MemoryDailyScoreStore(() => now);
    const daily = new DailyChallenges({
      store: dailyStore, queue, now: () => now,
      randomInt: () => 7, budgetMs: 1_000, cacheMs: 0,
    });
    const catalog = await daily.catalog();
    const challenge = catalog.challenges.find((entry) => entry.mode === 'marathon');
    if (!challenge) throw new Error('Missing Marathon challenge fixture');
    await dailyStore.saveBest(challenge, {
      playerId: 'device-player', playerCount: 1, controlType: 'keyboard', name: 'Ada', country: 'XX',
      score: 100, lines: 1, level: 1, elapsedTicks: 60, piecesPlaced: 1, createdAt: FIXED_NOW,
    });
    const dailyPage = await daily.page(catalog.today, 'marathon', 'device-player');
    expect(dailyPage).not.toBeNull();
    expect(dailyPage?.entries).toHaveLength(1);
    expect(dailyPage?.own).toHaveLength(1);
    assertWire('DailyLeaderboardPage', dailyPage);

    const dailyResult = await daily.submit({} as DailyScoreSubmission, { ownerId: 'invalid', leaderboardName: '' }, 'XX');
    assertWire('SubmitResult', dailyResult);
  });
});
