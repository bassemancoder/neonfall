import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localMatchConfig, type MatchReplay } from '@neonfall/core/game';
import { CONTROL_TYPES, DAILY_REPLAY_MAX_BYTES, DAILY_REPLAY_VERSION, DAILY_RULES_VERSION, PUBLIC_REPLAY_VERSION, dailyChallengeId, dailyMatchRequest, dailyWindow, type DailyChallenge, type DailyReplay, type LeaderboardReplay } from '@neonfall/core/net';
import { fetchLeaderboardReplay } from './replay';
import { AccountIdentity } from './account';
import { getConnectivity, setConnectivity } from './connectivity';
import { fetchDailyCatalog, fetchDailyLeaderboard, fetchDailyReplay, submitDailyScore } from './dailyChallenge';
import { submitScore, type BoardRequest } from './leaderboard';

const window = dailyWindow(Date.parse('2026-09-15T12:00:00Z'));
const challenge: DailyChallenge = { ...window, id: dailyChallengeId(window.date, 'marathon'), mode: 'marathon', seed: 42, rulesVersion: DAILY_RULES_VERSION };
const shards = [{ id: 0, url: 'http://s0', accepting: true }];
const claim = { score: 100, lines: 1, elapsedTicks: 120 };
const replay = (): MatchReplay => ({
  version: 1, config: localMatchConfig({ ...dailyMatchRequest(challenge), gameConfig: { softDropMultiplier: 25, rotationMode: 'stable' } }),
  frames: [{ tick: 1, playerId: 'p1', actions: ['hardDrop'] }], totalTicks: 120,
});
const account = () => new AccountIdentity({
  sessionId: 'daily-session-12345678', expiresAt: Date.now() + 60000, leaderboardName: 'Ada',
}, getConnectivity());
const response = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

beforeEach(() => { setConnectivity('online', 'AdaGuest'); vi.stubGlobal('CompressionStream', undefined); });
afterEach(() => { setConnectivity('offline', ''); vi.unstubAllGlobals(); });

describe('daily browser transport', () => {
  it.each(['marathon', 'architect'] as const)('shares credential-free current-version downloads with ordinary %s recordings', async (gameMode) => {
    const replayId = '00000000-0000-4000-8000-000000000001';
    const saved: LeaderboardReplay = {
      version: PUBLIC_REPLAY_VERSION, replayId, gameMode, scope: 'versus', blockGeometry: 'planar', seed: 42, extended: false,
      players: [{ rotationMode: 'stable', softDropMultiplier: 25 }, { rotationMode: 'srs', softDropMultiplier: 20 }],
      playerOrder: [1, 0], frames: replay().frames, totalTicks: 120,
      entry: { replayId, rank: 1, isMine: false, name: 'Ada', country: 'CA', playerCount: 2,
        source: 'online', controlType: 'keyboard', blockGeometry: 'planar',
        score: 100, lines: 1, level: 1, elapsedTicks: 90, piecesPlaced: 1, createdAt: window.startsAt },
    };
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      expect(init?.credentials).toBe('omit');
      expect(init?.headers).toBeUndefined();
      return Response.json(saved);
    });
    const load = () => fetchLeaderboardReplay(gameMode, 'versus', replayId, { shards, request });
    expect(await load()).toEqual({ state: 'ready', replay: saved });
    expect(request.mock.calls[0][0]).toBe(`http://s0/leaderboard/replay?mode=${gameMode}&scope=versus&replayId=${replayId}`);
    for (const patch of [{ scope: 'coop' }, { gameMode: 'ultra' }, { version: 0 }, { version: -1 }, { version: PUBLIC_REPLAY_VERSION + 1 }, { replayId: 'private' }]) {
      request.mockResolvedValueOnce(Response.json({ ...saved, ...patch }));
      expect(await load()).toEqual({ state: 'error' });
    }
    for (const metadata of [{ source: undefined }, { controlType: undefined }]) {
      request.mockResolvedValueOnce(Response.json({ ...saved, entry: { ...saved.entry, ...metadata } }));
      expect(await load()).toEqual({ state: 'error' });
    }
    request.mockResolvedValueOnce(new Response('', { status: 404 }));
    expect(await load()).toEqual({ state: 'unavailable' });
    request.mockResolvedValueOnce(new Response('', { status: 409 }));
    expect(await load()).toEqual({ state: 'changed' });
    request.mockResolvedValueOnce(new Response(new Uint8Array([0xff])));
    expect(await load()).toEqual({ state: 'error' });
    const controller = new AbortController();
    controller.abort();
    expect(await fetchLeaderboardReplay(gameMode, 'versus', replayId, { shards, request, signal: controller.signal }))
      .toEqual({ state: 'cancelled' });
  });

  it('fails over an unavailable shard without reading its error body or downloading a second successful replay', async () => {
    const replayId = '00000000-0000-4000-8000-000000000001';
    const saved: DailyReplay = {
      version: DAILY_REPLAY_VERSION, replayId, challenge, softDropMultiplier: 25, rotationMode: 'stable', frames: replay().frames, totalTicks: 120,
      entry: { replayId, rank: 1, isMine: false, name: 'Ada', country: 'CA', playerCount: 1, controlType: 'keyboard',
        score: 100, lines: 1, level: 1, elapsedTicks: 120, piecesPlaced: 1, createdAt: window.startsAt + 2000 },
    };
    const failedPull = vi.fn();
    const failedCancel = vi.fn();
    const failed = new Response(new ReadableStream({ pull: failedPull, cancel: failedCancel }, { highWaterMark: 0 }), {
      status: 503, headers: { 'content-length': String(DAILY_REPLAY_MAX_BYTES) },
    });
    const successPull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new TextEncoder().encode(JSON.stringify(saved)));
      controller.close();
    });
    const success = new Response(new ReadableStream({ pull: successPull }, { highWaterMark: 0 }));
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(failed).mockResolvedValueOnce(success);
    expect(await fetchDailyReplay(challenge.date, challenge.mode, replayId, {
      shards: [...shards, { ...shards[0], id: 1, url: 'http://s1' }, { ...shards[0], id: 2, url: 'http://s2' }], request,
    })).toEqual({ state: 'ready', replay: saved });
    expect(request).toHaveBeenCalledTimes(2);
    expect(failedCancel).toHaveBeenCalledOnce();
    expect(failedPull).not.toHaveBeenCalled();
    expect(successPull).toHaveBeenCalledOnce();
  });

  it('loads only the selected public replay with bounded data and no account credentials', async () => {
    const replayId = '00000000-0000-4000-8000-000000000001';
    const saved: DailyReplay = {
      version: DAILY_REPLAY_VERSION, replayId, challenge, softDropMultiplier: 25, rotationMode: 'stable', frames: replay().frames, totalTicks: 120,
      entry: { replayId, rank: 1, isMine: false, name: 'Ada', country: 'CA', playerCount: 1, controlType: 'keyboard',
        score: 100, lines: 1, level: 1, elapsedTicks: 120, piecesPlaced: 1, createdAt: window.startsAt + 2000 },
    };
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      expect(init?.credentials).toBe('omit');
      expect(init?.headers).toBeUndefined();
      return Response.json(saved);
    });
    expect(await fetchDailyReplay(challenge.date, challenge.mode, replayId, { shards, request })).toEqual({ state: 'ready', replay: saved });
    request.mockResolvedValueOnce(Response.json({ ...saved, replayId: '00000000-0000-4000-8000-000000000002' }));
    expect(await fetchDailyReplay(challenge.date, challenge.mode, replayId, { shards, request })).toEqual({ state: 'error' });
    request.mockResolvedValueOnce(new Response('', { status: 409 }));
    expect(await fetchDailyReplay(challenge.date, challenge.mode, replayId, { shards: [...shards, { ...shards[0], id: 1 }], request }))
      .toEqual({ state: 'changed' });
    expect(request).toHaveBeenCalledTimes(3);
    const cancel = vi.fn();
    request.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(DAILY_REPLAY_MAX_BYTES + 1)); }, cancel,
    })));
    expect(await fetchDailyReplay(challenge.date, challenge.mode, replayId, { shards, request })).toEqual({ state: 'error' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('aborts an in-progress replay body and never revives it after Online returns', async () => {
    const replayId = '00000000-0000-4000-8000-000000000001';
    const cancel = vi.fn();
    let reading: () => void = () => {};
    const started = new Promise<void>((resolve) => { reading = resolve; });
    const request = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({ pull: reading, cancel }, { highWaterMark: 0 })));
    const loading = fetchDailyReplay(challenge.date, challenge.mode, replayId, { shards, request });
    await started;
    setConnectivity('offline', 'AdaGuest');
    setConnectivity('online', 'AdaGuest');
    expect(await loading).toEqual({ state: 'cancelled' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });

  it('resolves catalog failures to null and allows a subsequent retry', async () => {
    const catalog = { serverNow: window.startsAt, today: window.date, yesterday: '2026-09-14', challenges: [
      challenge, { ...challenge, id: dailyChallengeId(window.date, 'ultra'), mode: 'ultra' }, { ...challenge, id: dailyChallengeId(window.date, 'blitz'), mode: 'blitz' },
    ] };
    const request = vi.fn<BoardRequest>()
      .mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce({ ...response(200, null), json: async () => { throw new Error('Invalid JSON'); } })
      .mockResolvedValueOnce(response(200, { ...catalog, serverNow: Number.MAX_SAFE_INTEGER }))
      .mockResolvedValue(response(200, catalog));
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(fetchDailyCatalog({ shards, request })).resolves.toBeNull();
    }
    await expect(fetchDailyCatalog({ shards, request })).resolves.toEqual(catalog);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('uses a dedicated ownerless payload with frozen preferences and permits rank beyond 200', async () => {
    const identity = account();
    const request = vi.fn<BoardRequest>(async (url, init) => {
      expect(url).toBe('http://s0/account/daily/scores');
      expect(init).toMatchObject({ credentials: 'include', headers: { 'X-Neonfall-Session': identity.sessionId } });
      expect(JSON.parse(init!.body as string)).toEqual({
        rulesVersion: DAILY_RULES_VERSION,
        challengeId: challenge.id, softDropMultiplier: 25, rotationMode: 'stable', controlType: 'unknown',
        claim, frames: replay().frames, totalTicks: 120,
      });
      return response(201, { accepted: true, rank: 251 });
    });
    expect(await submitDailyScore({ account: identity, challenge, claim, replay: replay(), shards, request }))
      .toMatchObject({ result: { accepted: true, rank: 251 } });
  });

  it('keeps daily runs out of the ordinary submission pipeline and rejects mismatched configuration', async () => {
    const request = vi.fn<BoardRequest>();
    expect(await submitScore({ account: account(), claim, replay: replay(), shards, request }))
      .toMatchObject({ result: { reason: 'ineligible' } });
    for (const changes of [{ seed: 7 }, { maxDurationTicks: 2 }, { dailyChallengeId: 'other' }, { gameMode: 'architect' }]) {
      const changed = replay();
      Object.assign(changed.config, changes);
      expect(await submitDailyScore({ account: account(), challenge, claim, replay: changed, shards, request }))
        .toMatchObject({ result: { code: 'SCORE_PAYLOAD_INVALID' } });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('never reinterprets an old Daily descriptor or downloaded recording', async () => {
    const request = vi.fn<BoardRequest>();
    expect(await submitDailyScore({ account: account(), challenge: { ...challenge, rulesVersion: 0 } as never,
      claim, replay: replay(), shards, request })).toMatchObject({ result: { code: 'SCORE_PAYLOAD_INVALID' } });
    expect(request).not.toHaveBeenCalled();
    const replayId = '00000000-0000-4000-8000-000000000001';
    const current: DailyReplay = {
      version: DAILY_REPLAY_VERSION, challenge, replayId, rotationMode: 'stable', softDropMultiplier: 25,
      frames: replay().frames, totalTicks: 120,
      entry: { replayId, rank: 1, isMine: false, name: 'Ada', country: 'CA', playerCount: 1, controlType: 'keyboard',
        score: 100, lines: 1, level: 1, elapsedTicks: 120, piecesPlaced: 1, createdAt: window.startsAt + 2000 },
    };
    const download = vi.fn<typeof fetch>();
    for (const old of [{ ...current, version: 0 }, { ...current, challenge: { ...challenge, rulesVersion: 0 } }]) {
      download.mockResolvedValueOnce(Response.json(old));
      expect(await fetchDailyReplay(challenge.date, challenge.mode, replayId, { shards, request: download }))
        .toEqual({ state: 'error' });
    }
  });

  it('keeps bounded retries identical and stops on expiry or Online revocation', async () => {
    const bodies: unknown[] = [];
    const request = vi.fn<BoardRequest>(async (_url, init) => {
      bodies.push(init?.body);
      return response(503, {});
    });
    expect(await submitDailyScore({ account: account(), challenge, claim, replay: replay(), shards, request, wait: async () => {} }))
      .toMatchObject({ state: 'unknown', attempt: 4 });
    expect(bodies).toHaveLength(4);
    expect(new Set(bodies).size).toBe(1);
    request.mockClear().mockResolvedValue(response(200, { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_DAILY_CLOSED' }));
    expect(await submitDailyScore({ account: account(), challenge, claim, replay: replay(), shards, request }))
      .toMatchObject({ result: { code: 'SCORE_DAILY_CLOSED' } });
    expect(request).toHaveBeenCalledTimes(1);
    request.mockClear().mockResolvedValue(response(503, {}));
    expect(await submitDailyScore({ account: account(), challenge, claim, replay: replay(), shards, request,
      wait: async () => { setConnectivity('offline', 'AdaGuest'); setConnectivity('online', 'AdaGuest'); },
    })).toEqual({ state: 'cancelled' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not inspect or upload guest replays', async () => {
    const request = vi.fn<BoardRequest>();
    const config = vi.fn(() => { throw new Error('Guest replay inspected'); });
    const guest = { get config() { return config(); } } as unknown as MatchReplay;
    expect(await submitDailyScore({ challenge, claim, replay: guest, shards, request }))
      .toMatchObject({ result: { code: 'SCORE_AUTH_REQUIRED' } });
    expect(config).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('validates catalog and date-specific public/own results and discards cancelled reads', async () => {
    const catalog = { serverNow: window.startsAt, today: window.date, yesterday: '2026-09-14', challenges: [
      challenge, { ...challenge, id: dailyChallengeId(window.date, 'ultra'), mode: 'ultra' }, { ...challenge, id: dailyChallengeId(window.date, 'blitz'), mode: 'blitz' },
    ] };
    const request = vi.fn<BoardRequest>(async (_url, init) => {
      expect(init?.credentials).toBe('omit');
      return response(200, catalog);
    });
    expect(await fetchDailyCatalog({ shards, request })).toEqual(catalog);
    const page = { date: window.date, mode: 'marathon', serverNow: window.startsAt, endsAt: window.endsAt, entries: [], own: [] };
    const identity = account();
    request.mockImplementation(async (url, init) => {
      expect(url).toBe(`http://s0/account/daily/leaderboard?day=${window.date}&mode=marathon`);
      expect(init?.headers).toMatchObject({ 'X-Neonfall-Session': identity.sessionId });
      return response(200, page);
    });
    expect(await fetchDailyLeaderboard(window.date, 'marathon', { shards, request, account: identity })).toEqual(page);
    const own = CONTROL_TYPES.map((controlType, index) => ({
      rank: 201 + index, isMine: true, controlType, name: 'Ada', country: 'CA', playerCount: 1,
      score: 100 - index, lines: 1, level: 1, elapsedTicks: 120, piecesPlaced: 1, createdAt: window.startsAt,
    }));
    request.mockResolvedValue(response(200, { ...page, own }));
    expect(await fetchDailyLeaderboard(window.date, 'marathon', { shards, request, account: identity }))
      .toEqual({ ...page, own });
    for (const invalid of [null, own[0], [...own, own[0]], [own[0], own[0]], [{ ...own[0], controlType: undefined }]]) {
      request.mockResolvedValue(response(200, { ...page, own: invalid }));
      expect(await fetchDailyLeaderboard(window.date, 'marathon', { shards, request, account: identity })).toBeNull();
    }
    const controller = new AbortController();
    request.mockImplementation(async () => { controller.abort(); return response(200, page); });
    expect(await fetchDailyLeaderboard(window.date, 'marathon', { shards, request, signal: controller.signal })).toBeNull();
    request.mockResolvedValue(response(200, { ...page, date: '2026-09-14' }));
    expect(await fetchDailyLeaderboard(window.date, 'marathon', { shards, request })).toBeNull();
  });
});