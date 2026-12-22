import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConnectivity, setConnectivity } from './connectivity';
import { AccountIdentity } from './account';
import { EXTENDED_BOARD } from '@neonfall/core/engine/constants';
import type { MatchReplay } from '@neonfall/core/game';
import { coopMatchConfig, localMatchConfig, soloMatchConfig, versusMatchConfig } from '@neonfall/core/game';
import { ACCOUNT_SESSION_HEADER, MIN_NETWORK_PROTOCOL_VERSION, NETWORK_PROTOCOL_VERSION, SCORE_RULES_VERSION, isAccountScoreSubmission, isSubmitResult, scoreRulesVersionFor } from '@neonfall/core/net';
import { deleteAccount, fetchLeaderboard, requestRunTicket, submitScore, type BoardRequest, type SubmitOptions } from './leaderboard';
import type { Shard } from './shards';

beforeEach(() => setConnectivity('online', 'AdaGuest'));
afterEach(() => {
  setConnectivity('offline', '');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const shards: Shard[] = [
  { id: 0, url: 'http://s0', accepting: true },
  { id: 1, url: 'http://s1', accepting: true },
];

function respond(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const replay: MatchReplay = {
  version: 1,
  config: soloMatchConfig({ gameMode: 'marathon', seed: 7 }),
  frames: [{ tick: 3, playerId: 'p1', actions: ['hardDrop'] }],
  totalTicks: 120,
};

const claim = { score: 100, lines: 2, elapsedTicks: 120 };

const account = () => new AccountIdentity({
  sessionId: 'frozen-session-123456', expiresAt: Date.now() + 60_000, leaderboardName: 'Alex M.',
}, getConnectivity());

function offer(request: BoardRequest, options: Partial<SubmitOptions> = {}) {
  return submitScore({ account: account(), claim, replay, shards, random: () => 0, wait: async () => {}, request, ...options });
}

describe('account-owned requests', () => {
  it.each([false, true].flatMap((online) => [false, true].map((signedIn) => ({ online, signedIn }))))(
    'admits Architect reads online and uploads only with Online=$online signedIn=$signedIn',
    async ({ online, signedIn }) => {
      vi.stubGlobal('CompressionStream', undefined);
      const identity = signedIn ? account() : undefined;
      setConnectivity(online ? 'online' : 'offline', 'AdaGuest');
      const board = { gameMode: 'architect', scope: 'solo', entries: [] };
      const request = vi.fn<BoardRequest>(async (url, init) => {
        if (new URL(url).pathname.endsWith('/scores')) {
          expect(JSON.parse(init!.body as string)).toMatchObject({ rulesVersion: SCORE_RULES_VERSION, gameMode: 'architect' });
          return respond(200, { accepted: true, rank: 1 });
        }
        return respond(200, board);
      });
      const config = soloMatchConfig({ gameMode: 'architect', seed: 7 });
      const result = await submitScore({ claim, replay: { ...replay, config }, shards, request,
        ...(identity ? { account: identity } : {}) });
      if (online && signedIn) expect(result).toMatchObject({ result: { accepted: true, rank: 1 } });
      else expect(request).not.toHaveBeenCalled();
      expect(await fetchLeaderboard('architect', 'solo', { shards, request })).toEqual(online ? board : null);
      expect(request).toHaveBeenCalledTimes(online ? signedIn ? 2 : 1 : 0);
    },
  );

  it('rejects guest uploads before inspecting a replay or discovering a shard', async () => {
    const request = vi.fn<BoardRequest>();
    const config = vi.fn(() => { throw new Error('Guest replay should not be inspected'); });
    const guestReplay = { get config() { return config(); }, frames: [], totalTicks: 1 } as unknown as MatchReplay;
    expect(await submitScore({ claim, replay: guestReplay, request }))
      .toMatchObject({ result: { code: 'SCORE_AUTH_REQUIRED' } });
    expect(config).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('sends each board its own rules version', async () => {
    vi.stubGlobal('CompressionStream', undefined);
    const sent: unknown[] = [];
    const request = vi.fn<BoardRequest>(async (_url, init) => {
      sent.push(JSON.parse(init!.body as string));
      return respond(200, { accepted: true, rank: 1 });
    });
    for (const config of [
      soloMatchConfig({ gameMode: 'cosmic', seed: 7 }),
      coopMatchConfig({ gameMode: 'cosmic', seed: 7, playerCount: 2, extended: true }),
      soloMatchConfig({ gameMode: 'marathon', seed: 7 }),
    ]) {
      expect(await offer(request, { replay: { ...replay, config } })).toMatchObject({ result: { accepted: true } });
    }
    expect(sent.map((body) => (body as { rulesVersion: number }).rulesVersion)).toEqual([
      scoreRulesVersionFor('cosmic', 'solo'), scoreRulesVersionFor('cosmic', 'coopWide'), scoreRulesVersionFor('marathon', 'solo'),
    ]);
  });

  it('sends only the frozen session marker and ownerless replay on every bounded retry', async () => {
    vi.stubGlobal('CompressionStream', undefined);
    const identity = account();
    const bodies: string[] = [];
    const request = vi.fn<BoardRequest>(async (url, init) => {
      expect(new URL(url).pathname).toBe('/account/scores');
      expect(init?.credentials).toBe('include');
      expect(init?.headers).toMatchObject({ 'X-Neonfall-Session': identity.sessionId });
      bodies.push(init!.body as string);
      expect(JSON.parse(bodies.at(-1)!)).toHaveProperty('rulesVersion', SCORE_RULES_VERSION);
      expect(JSON.parse(bodies.at(-1)!)).not.toHaveProperty('playerId');
      expect(JSON.parse(bodies.at(-1)!)).not.toHaveProperty('name');
      expect(JSON.parse(bodies.at(-1)!)).not.toHaveProperty('leaderboardName');
      return respond(503, {});
    });
    expect(await offer(request, { account: identity })).toMatchObject({ state: 'unknown', attempt: 4 });
    expect(request).toHaveBeenCalledTimes(4);
    expect(new Set(bodies).size).toBe(1);
  });

  it('never falls back to guest after missing, expired or rejected account proof', async () => {
    const request = vi.fn<BoardRequest>(async () => respond(401, {}));
    expect(await offer(request, { account: account() })).toMatchObject({ result: { code: 'SCORE_AUTH_REQUIRED' } });
    expect(request).toHaveBeenCalledTimes(1);
    const expired = new AccountIdentity({ sessionId: 'expired-session-12345', expiresAt: Date.now() - 1, leaderboardName: 'Alex M.' }, getConnectivity());
    expect(await offer(request, { account: expired })).toMatchObject({ result: { code: 'SCORE_AUTH_REQUIRED' } });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('cancels an account retry after its lease is revoked', async () => {
    const identity = account();
    const request = vi.fn<BoardRequest>(async () => respond(503, {}));
    expect(await offer(request, { account: identity, wait: async () => identity.revoke() })).toEqual({ state: 'cancelled' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('uses private cookie-based leaderboard reads and rejects results after account revocation', async () => {
    const identity = account();
    const board = { gameMode: 'marathon', scope: 'solo', entries: [] };
    const request = vi.fn<BoardRequest>(async (url, init) => {
      expect(new URL(url).pathname).toBe('/account/leaderboard');
      expect(init).toMatchObject({ cache: 'no-store', credentials: 'include', headers: { 'X-Neonfall-Session': identity.sessionId } });
      expect(init?.headers).not.toHaveProperty('x-device-id');
      return respond(200, board);
    });
    expect(await fetchLeaderboard('marathon', 'solo', { account: identity, shards, request })).toEqual(board);
    request.mockImplementation(async () => { identity.revoke(); return respond(200, board); });
    expect(await fetchLeaderboard('marathon', 'solo', { account: identity, shards, request })).toBeNull();
  });
});

describe('reading a board', () => {
  const validEntry = {
    rank: 1, isMine: false, playerCount: 1, controlType: 'unknown', blockGeometry: 'planar',
    name: 'Ada', country: 'CA', source: 'local',
    score: 100, lines: 1, level: 1, elapsedTicks: 120, piecesPlaced: 1, createdAt: 1,
  };

  it('requires a known match source and rejects missing or malformed sources', async () => {
    for (const source of ['local', 'online']) {
      const board = { gameMode: 'marathon', scope: 'solo', entries: [{ ...validEntry, source }] };
      expect(await fetchLeaderboard('marathon', 'solo', {
        shards, request: async () => respond(200, board),
      })).toEqual(board);
    }
    for (const source of [undefined, 'offline', 'unknown', null, 1, {}]) {
      expect(await fetchLeaderboard('marathon', 'solo', { shards, request: async () => respond(200, {
        gameMode: 'marathon', scope: 'solo', entries: [{ source, controlType: 'unknown' }],
      }) })).toBeNull();
    }
  });

  it('requires valid control metadata while allowing unattributed input', async () => {
    for (const controlType of [undefined, null, 'joystick', 1, {}]) {
      const request: BoardRequest = async () => respond(200, {
        gameMode: 'marathon', scope: 'solo', entries: [{ ...validEntry, controlType, source: 'local' }],
      });
      expect(await fetchLeaderboard('marathon', 'solo', { shards, request })).toBeNull();
    }
    const board = { gameMode: 'marathon', scope: 'solo', entries: [validEntry] };
    expect(await fetchLeaderboard('marathon', 'solo', {
      shards, request: async () => respond(200, board),
    })).toEqual(board);
  });

  it('ignores and strips undeclared fields from a valid HTTP board response', async () => {
    const entry = { ...validEntry, futureEntryField: true };
    const body = { gameMode: 'marathon', scope: 'solo', entries: [entry], futurePageField: true };
    const expected = {
      gameMode: 'marathon', scope: 'solo',
      entries: [{ ...validEntry }],
    };

    expect(await fetchLeaderboard('marathon', 'solo', {
      shards, request: async () => respond(200, body),
    })).toEqual(expected);
    expect(body).toEqual(expected);
  });

  it('sends device identity only in a header and disables response caching', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const request: BoardRequest = async (url, init) => {
      calls.push({ url, init });
      return respond(200, { gameMode: 'marathon', scope: 'solo', entries: [] });
    };

    await fetchLeaderboard('marathon', 'solo', {
      shards, request, playerId: 'private-device-guid', random: () => 0,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).not.toContain('private-device-guid');
    expect(calls[0]?.init).toMatchObject({
      cache: 'no-store', headers: { 'x-device-id': 'private-device-guid' },
    });
  });

  it('skips a shard that will not answer and takes the next', async () => {
    const request: BoardRequest = async (url) =>
      url.startsWith('http://s0')
        ? Promise.reject(new Error('down'))
        : respond(200, { gameMode: 'marathon', scope: 'solo', entries: [] });

    const page = await fetchLeaderboard('marathon', 'solo', {
      shards,
      request,
      random: () => 0,
    });
    expect(page).toEqual({ gameMode: 'marathon', scope: 'solo', entries: [] });
  });

  it('gives up quietly when nothing is reachable', async () => {
    const request: BoardRequest = async () => Promise.reject(new Error('offline'));

    expect(await fetchLeaderboard('sprint', 'solo', { shards, request })).toBeNull();
  });

  it('treats a body that is not a board as no answer at all', async () => {
    const request: BoardRequest = async () => respond(200, { oops: true });

    expect(await fetchLeaderboard('ultra', 'coopStandard', { shards, request })).toBeNull();
  });
});

describe('offering a run', () => {
  it.each([
    { matchMode: 'versusWar', powers: false, playerCount: 3 },
    { matchMode: 'versusWar', powers: true, playerCount: 3 },
    { matchMode: 'teamWar', powers: false, playerCount: 4 },
  ] as const)('serializes canonical $matchMode settings without scoring-owner fields (powers=$powers)', async (options) => {
    vi.stubGlobal('CompressionStream', undefined);
    const playerOrder = options.playerCount === 4 ? [2, 3, 0, 1] : [2, 1, 0];
    const config = localMatchConfig({ ...options, gameMode: 'marathon', seed: 7, playerOrder });
    const request = vi.fn<BoardRequest>(async (_url, init) => {
      const payload: unknown = JSON.parse(init!.body as string);
      expect(payload).toMatchObject({ matchMode: options.matchMode, playerCount: options.playerCount, playerOrder });
      expect(isAccountScoreSubmission(payload)).toBe(true);
      if (options.matchMode === 'versusWar') expect(payload).toHaveProperty('powers', options.powers);
      for (const field of ['scope', 'source', 'scoringPlayerId', 'scoringSeat', 'playerId', 'name', 'config', 'bots']) {
        expect(payload).not.toHaveProperty(field);
      }
      return respond(201, { accepted: true, rank: 1 });
    });
    expect(await offer(request, { replay: { ...replay, config } })).toMatchObject({ result: { accepted: true } });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(['solo', 'coop', 'versus'] as const)('submits the recorded %s mode unchanged across retries', async (scope) => {
    vi.stubGlobal('CompressionStream', undefined);
    const gameConfig = { softDropMultiplier: 20, rotationMode: 'stable' as const };
    const config = scope === 'coop'
      ? coopMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 2, gameConfig })
      : scope === 'versus'
        ? versusMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 2, gameConfig, playerOrder: [1, 0] })
        : soloMatchConfig({ gameMode: 'marathon', seed: 7, gameConfig });
    const bodies: string[] = [];
    const request: BoardRequest = async (_url, init) => {
      bodies.push(init!.body as string);
      return bodies.length === 1 ? respond(503, {}) : respond(201, { accepted: true, rank: 1 });
    };
    expect(await offer(request, { replay: { ...replay, config }, wait: async () => {
      for (const player of config.boards.flatMap((board) => board.players)) player.config = { softDropMultiplier: 20, rotationMode: 'srs' };
    } })).toMatchObject({ result: { accepted: true } });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(JSON.parse(bodies[0])).toMatchObject({ rotationMode: 'stable' });
    expect(isAccountScoreSubmission(JSON.parse(bodies[0]))).toBe(true);
  });

  it('does not silently replace mixed local replay preferences with the first player mode', async () => {
    const config = coopMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 2 });
    config.boards[0].players[0].config = { softDropMultiplier: 20, rotationMode: 'stable' };
    const request = vi.fn<BoardRequest>();
    expect(await offer(request, { replay: { ...replay, config } }))
      .toMatchObject({ result: { reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID' } });
    expect(request).not.toHaveBeenCalled();
  });

  it('submits the completed control label for solo and local teams', async () => {
    vi.stubGlobal('CompressionStream', undefined);
    const payloads: unknown[] = [];
    const request: BoardRequest = async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected uncompressed score submission');
      payloads.push(JSON.parse(init.body));
      return respond(201, { accepted: true, rank: 1 });
    };
    await offer(request, { controlType: 'gamepad' });
    await offer(request, {
      controlType: 'touch',
      replay: { ...replay, config: coopMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 2 }) },
    });
    await offer(request);
    expect(payloads).toMatchObject([
      { controlType: 'gamepad' },
      { controlType: 'touch', matchMode: 'coop' },
      { controlType: 'unknown' },
    ]);
    for (const payload of payloads) expect(isAccountScoreSubmission(payload)).toBe(true);
  });

  it('retains the original run control label across retries', async () => {
    vi.stubGlobal('CompressionStream', undefined);
    const bodies: string[] = [];
    const options: SubmitOptions = {
      account: account(), claim, replay, shards, controlType: 'keyboard',
      request: async (_url, init) => {
        if (typeof init?.body !== 'string') throw new Error('Expected uncompressed score submission');
        bodies.push(init.body);
        return bodies.length === 1 ? respond(503, {}) : respond(201, { accepted: true, rank: 1 });
      },
      wait: async () => { options.controlType = 'gamepad'; },
    };
    expect(await submitScore(options)).toMatchObject({ state: 'result', result: { accepted: true } });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBe(bodies[1]);
    expect(JSON.parse(bodies[1]!)).toMatchObject({ controlType: 'keyboard' });
  });

  it('serializes a local team without losing seats or trusting arbitrary configuration', async () => {
    const config = coopMatchConfig({
      gameMode: 'marathon', seed: 7, playerCount: 3, extended: true, playerOrder: [2, 0, 1],
    });
    let payload: unknown;
    const request: BoardRequest = async (_url, init) => {
      const body = init?.body as Blob;
      payload = JSON.parse(await new Response(body.stream().pipeThrough(new DecompressionStream('gzip'))).text());
      return respond(201, { accepted: true, rank: 1 });
    };
    const frames: MatchReplay['frames'] = [
      { tick: 3, playerId: 'p3', actions: ['hardDrop'] },
      { tick: 4, playerId: 'p1', actions: ['hardDrop'] },
    ];
    await submitScore({ account: account(), claim, replay: { ...replay, config, frames }, shards, request });
    expect(payload).toMatchObject({
      matchMode: 'coop', playerCount: 3, extended: true, playerOrder: [2, 0, 1], frames,
    });
    expect(payload).not.toHaveProperty('config');
    expect(isAccountScoreSubmission(payload)).toBe(true);
  });

  it.each([2, 3, 4, 5])('serializes all %i versus seats and frames without account or scoring-player fields', async (playerCount) => {
    vi.stubGlobal('CompressionStream', undefined);
    const playerOrder = Array.from({ length: playerCount }, (_, index) => playerCount - index - 1);
    const config = versusMatchConfig({ gameMode: 'marathon', seed: 7, playerCount, playerOrder });
    const frames: MatchReplay['frames'] = config.boards.map((board) => ({
      tick: 3, playerId: board.players[0].id, actions: ['rotateCcw', 'hardDrop'],
    }));
    const request = vi.fn<BoardRequest>(async (_url, init) => {
      const payload = JSON.parse(init!.body as string);
      expect(payload).toMatchObject({ matchMode: 'versus', playerCount, playerOrder, frames, claim });
      for (const field of ['playerId', 'name', 'config', 'extended', 'bots', 'powers', 'scoringPlayerId', 'replayTicks']) {
        expect(payload).not.toHaveProperty(field);
      }
      expect(isAccountScoreSubmission(payload)).toBe(true);
      return respond(201, { accepted: true, rank: 1 });
    });
    expect(await offer(request, { replay: { ...replay, config, frames } })).toMatchObject({ result: { accepted: true } });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects nonstandard or mixed settings on any versus board', async () => {
    const request = vi.fn<BoardRequest>();
    for (const position of [0, 1]) {
      for (const settings of [{ softDropMultiplier: 30 }, { softDropMultiplier: 20, rotationMode: 'stable' as const }]) {
        const config = versusMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 2, playerOrder: [1, 0] });
        config.boards[position].players[0].config = settings;
        expect(await offer(request, { replay: { ...replay, config } }))
          .toMatchObject({ result: { code: 'SCORE_PAYLOAD_INVALID' } });
      }
      for (const invalid of [{ dimensions: EXTENDED_BOARD }, { clearDelayTicks: 0 }]) {
        const config = versusMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 2 });
        Object.assign(config.boards[position], invalid);
        expect(await offer(request, { replay: { ...replay, config } }))
          .toMatchObject({ result: 'dimensions' in invalid ? { reason: 'ineligible' } : { code: 'SCORE_PAYLOAD_INVALID' } });
      }
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('does not upload bot-assisted matches, including War and Team War', async () => {
    const request = vi.fn<BoardRequest>();
    const options = { gameMode: 'marathon' as const, seed: 7, playerCount: 2 };
    const botCoop = coopMatchConfig(options);
    botCoop.boards[0].players[1].bot = { kind: 'heuristic', difficulty: 'normal' };
    const bots = [{ kind: 'heuristic', difficulty: 'normal' as const }];
    for (const config of [versusMatchConfig({ ...options, bots }), versusMatchConfig({ ...options, war: true, bots }), botCoop,
      localMatchConfig({ ...options, matchMode: 'teamWar', playerCount: 4, bots })]) {
      expect(await submitScore({ account: account(), claim, replay: { ...replay, config }, shards, request })).toMatchObject({ result: { reason: 'ineligible' } });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('reports the rank the server gave it', async () => {
    const request: BoardRequest = async () => respond(201, { accepted: true, rank: 4 });

    const result = await submitScore({
      account: account(),
      claim,
      replay,
      shards,
      request,
    });
    expect(result).toEqual({ state: 'result', result: { accepted: true, rank: 4 }, attempt: 1 });
  });

  it('sends the run compressed and describes it as such', async () => {
    const seen: RequestInit[] = [];
    const request: BoardRequest = async (_url, init) => {
      seen.push(init ?? {});
      return respond(200, { accepted: false, rank: null, reason: 'ineligible' });
    };

    await submitScore({ account: account(), claim, replay, shards, request });

    const headers = seen[0]?.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');
    expect(headers['content-encoding']).toBe('gzip');
  });

  it('resolves rather than throwing when there is no network', async () => {
    const request: BoardRequest = async () => Promise.reject(new Error('offline'));

    await expect(
      offer(request),
    ).resolves.toEqual({ state: 'unknown', code: 'SCORE_NETWORK', attempt: 4 });
  });

  it('moves on when a shard is busy rather than reporting a refusal', async () => {
    const request = vi.fn<BoardRequest>()
      .mockResolvedValueOnce(respond(429, {}))
      .mockResolvedValueOnce(respond(201, { accepted: true, rank: 9 }));

    const result = await submitScore({
      account: account(),
      claim,
      replay,
      shards,
      request,
      random: () => 0,
      wait: async () => {},
    });
    expect(result).toEqual({ state: 'result', result: { accepted: true, rank: 9 }, attempt: 2 });
    expect(new Set(request.mock.calls.map(([url]) => url)).size).toBe(2);
  });
});

describe('bounded score retries', () => {
  it('stays on the original shard after ambiguous legacy errors even if a later retry is rate limited', async () => {
    const request = vi.fn<BoardRequest>()
      .mockResolvedValueOnce(respond(503, { accepted: false, rank: null, reason: 'busy' }))
      .mockResolvedValueOnce(respond(429, { accepted: false, rank: null, reason: 'tooManyRequests' }))
      .mockResolvedValueOnce(respond(200, { accepted: false, rank: null, reason: 'busy', code: 'SCORE_QUEUE_BUSY' }))
      .mockResolvedValueOnce(respond(201, { accepted: true, rank: 1 }));
    expect(await offer(request)).toMatchObject({ result: { accepted: true }, attempt: 4 });
    expect(new Set(request.mock.calls.map(([url]) => url)).size).toBe(1);
  });

  it('keeps the original identity and uncompressed body across retries and name edits', async () => {
    vi.stubGlobal('CompressionStream', undefined);
    const originalClaim = { ...claim };
    const request = vi.fn<BoardRequest>()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(respond(201, { accepted: true, rank: 1 }));
    await offer(request, { claim: originalClaim, wait: async () => {
      setConnectivity('online', 'ChangedTag');
      originalClaim.score = 999_999;
    } });
    const bodies = request.mock.calls.map(([, init]) => JSON.parse(init!.body as string));
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[1]).toMatchObject({ claim });
    expect(bodies[1]).not.toHaveProperty('name');
    expect(bodies[1]).not.toHaveProperty('playerId');
  });

  it('succeeds on the fourth attempt with one frozen payload and 5/10/20 second waits', async () => {
    const request = vi.fn<BoardRequest>()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(respond(503, { accepted: false, rank: null, reason: 'busy', code: 'SCORE_STORE_UNAVAILABLE' }))
      .mockResolvedValueOnce(respond(200, {}))
      .mockResolvedValueOnce(respond(201, { accepted: true, rank: 1 }));
    const wait = vi.fn(async () => {});
    const progress = vi.fn();
    expect(await offer(request, { wait, onProgress: progress })).toMatchObject({ state: 'result', result: { accepted: true }, attempt: 4 });
    expect(request).toHaveBeenCalledTimes(4);
    expect(wait.mock.calls.map((call) => (call as unknown[])[0])).toEqual([5_000, 10_000, 20_000]);
    expect(new Set(request.mock.calls.map(([url]) => url)).size).toBe(1);
    expect(new Set(request.mock.calls.map(([, init]) => init?.body)).size).toBe(1);
    expect(progress.mock.calls.filter(([status]) => status.retryInMs !== undefined)).toHaveLength(3);
  });

  it('caps failover across many shards at four total requests', async () => {
    const request = vi.fn<BoardRequest>().mockResolvedValue(respond(200, { accepted: false, rank: null, reason: 'busy', code: 'SCORE_QUEUE_BUSY' }));
    const many = Array.from({ length: 8 }, (_, id) => ({ id, url: `http://s${id}`, accepting: true }));
    expect(await offer(request, { shards: many })).toMatchObject({ result: { code: 'SCORE_QUEUE_BUSY' }, attempt: 4 });
    expect(request).toHaveBeenCalledTimes(4);
    expect(new Set(request.mock.calls.map(([url]) => url)).size).toBe(4);
  });

  it.each(['invalid', 'notBetter', 'belowCutoff', 'ineligible', 'duplicate'] as const)('does not retry terminal %s results', async (reason) => {
    const request = vi.fn<BoardRequest>().mockResolvedValue(respond(200, { accepted: false, rank: null, reason }));
    expect(await offer(request)).toMatchObject({ result: { reason }, attempt: 1 });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not retry a verification timeout, which every shard would repeat', async () => {
    const request = vi.fn<BoardRequest>()
      .mockResolvedValueOnce(respond(200, { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_VERIFY_TIMEOUT' }));
    expect(await offer(request)).toMatchObject({ state: 'result', result: { code: 'SCORE_VERIFY_TIMEOUT' }, attempt: 1 });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('uploads during a deployment handover', () => {
  // An open tab's map still names the old app; its sibling has since become the shard's active owner.
  const handover: Shard[] = [{
    id: 2, url: 'http://s2-b', accepting: true, instances: [
      { instance: 'a', url: 'http://s2-a', partition: 's2', namespace: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' },
      { instance: 'b', url: 'http://s2-b', partition: 's2', namespace: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' },
    ],
  }];
  const health = (instance: string, state: string) => respond(200, {
    ok: true, shard: 2, version: 'build', accepting: state === 'ready', rooms: 0,
    protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION,
    ready: state === 'ready', state, instance, partition: 's2', generation: `build.${instance}`,
  });
  const posts = (request: ReturnType<typeof vi.fn<BoardRequest>>) =>
    request.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url);

  it('retries a draining app\'s refusal on the shard\'s new active app with the same payload', async () => {
    vi.stubGlobal('CompressionStream', undefined);
    const request = vi.fn<BoardRequest>(async (url) => {
      if (url === 'http://s2-b/health') return health('b', 'handoff');
      if (url === 'http://s2-a/health') return health('a', 'ready');
      return url.startsWith('http://s2-b')
        ? respond(503, { accepted: false, rank: null, reason: 'busy', code: 'SCORE_SERVICE_UNAVAILABLE', retryAfterMs: 5_000 })
        : respond(201, { accepted: true, rank: 1 });
    });
    expect(await offer(request, { shards: handover })).toMatchObject({ state: 'result', result: { accepted: true }, attempt: 2 });
    expect(posts(request)).toEqual(['http://s2-b/account/scores', 'http://s2-a/account/scores']);
    const bodies = request.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => init!.body);
    expect(bodies[1]).toBe(bodies[0]);
  });

  it('reaches the active app after the old one stopped answering', async () => {
    const request = vi.fn<BoardRequest>(async (url) => {
      if (url.startsWith('http://s2-b')) throw new TypeError('Failed to fetch');
      if (url === 'http://s2-a/health') return health('a', 'ready');
      return respond(201, { accepted: true, rank: 2 });
    });
    expect(await offer(request, { shards: handover })).toMatchObject({ state: 'result', result: { accepted: true, rank: 2 }, attempt: 2 });
    expect(posts(request)).toEqual(['http://s2-b/account/scores', 'http://s2-a/account/scores']);
  });

  it('polls background verification on the app that accepted the retry', async () => {
    const request = vi.fn<BoardRequest>(async (url, init) => {
      if (url === 'http://s2-b/health') return health('b', 'drained');
      if (url === 'http://s2-a/health') return health('a', 'ready');
      if (url.startsWith('http://s2-b')) return respond(503, { accepted: false, rank: null, reason: 'busy', code: 'SCORE_SERVICE_UNAVAILABLE' });
      return init?.method === 'POST'
        ? respond(202, { accepted: false, rank: null, verification: { id: 'abcdefghijklmnopqrstuv', pollAfterMs: 1_500 } })
        : respond(200, { accepted: true, rank: 3 });
    });
    expect(await offer(request, { shards: handover })).toMatchObject({ result: { accepted: true, rank: 3 }, attempt: 2 });
    expect(request.mock.calls.at(-1)![0]).toBe('http://s2-a/account/scores/verification?id=abcdefghijklmnopqrstuv');
  });

  it('keeps retrying the mapped app when no sibling reports itself active', async () => {
    let uploads = 0;
    const request = vi.fn<BoardRequest>(async (url) => {
      if (url.endsWith('/health')) return health(url.includes('s2-a') ? 'a' : 'b', 'warming');
      return ++uploads < 2
        ? respond(503, { accepted: false, rank: null, reason: 'busy', code: 'SCORE_SERVICE_UNAVAILABLE' })
        : respond(201, { accepted: true, rank: 1 });
    });
    expect(await offer(request, { shards: handover })).toMatchObject({ result: { accepted: true }, attempt: 2 });
    expect(new Set(posts(request))).toEqual(new Set(['http://s2-b/account/scores']));
  });
});

describe('background verification', () => {
  const pending = (id = 'abcdefghijklmnopqrstuv', pollAfterMs = 1_500) =>
    ({ accepted: false, rank: null, verification: { id, pollAfterMs } });

  it('asks to continue in the background, then polls the same shard until the final result', async () => {
    const request = vi.fn<BoardRequest>()
      .mockResolvedValueOnce(respond(202, pending()))
      .mockResolvedValueOnce(respond(200, pending('abcdefghijklmnopqrstuv', 2_000)))
      .mockResolvedValueOnce(respond(200, { accepted: true, rank: 3 }));
    const wait = vi.fn(async (_milliseconds: number, _signal: AbortSignal) => {});
    const progress = vi.fn();
    expect(await offer(request, { wait, onProgress: progress }))
      .toEqual({ state: 'result', result: { accepted: true, rank: 3 }, attempt: 1 });
    const [upload, ...polls] = request.mock.calls;
    expect((upload![1]!.headers as Record<string, string>).prefer).toBe('respond-async');
    const origin = upload![0].replace('/account/scores', '');
    expect(polls.map(([url, init]) => [url, init?.method])).toEqual([
      [`${origin}/account/scores/verification?id=abcdefghijklmnopqrstuv`, 'GET'],
      [`${origin}/account/scores/verification?id=abcdefghijklmnopqrstuv`, 'GET'],
    ]);
    expect(polls[0]![1]).toMatchObject({ credentials: 'include', headers: { [ACCOUNT_SESSION_HEADER]: 'frozen-session-123456' } });
    expect(wait.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([1_500, 2_000]);
    expect(progress.mock.calls.map(([status]) => status.state)).toEqual(['submitting', 'verifying']);
  });

  it('reports a rejection reached in the background without retrying it', async () => {
    const request = vi.fn<BoardRequest>()
      .mockResolvedValueOnce(respond(202, pending()))
      .mockResolvedValueOnce(respond(200, { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_REPLAY_INVALID' }));
    expect(await offer(request)).toMatchObject({ state: 'result', result: { code: 'SCORE_REPLAY_INVALID' }, attempt: 1 });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('resubmits the same run to the same shard when the job is forgotten', async () => {
    vi.stubGlobal('CompressionStream', undefined);
    const request = vi.fn<BoardRequest>()
      .mockResolvedValueOnce(respond(202, pending()))
      .mockResolvedValueOnce(respond(404, { error: 'not found' }))
      .mockResolvedValueOnce(respond(201, { accepted: true, rank: 1 }));
    expect(await offer(request)).toMatchObject({ state: 'result', result: { accepted: true }, attempt: 2 });
    const uploads = request.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(uploads).toHaveLength(2);
    expect(uploads[1]![0]).toBe(uploads[0]![0]);
    expect(uploads[0]![1]!.body).toBe(uploads[1]![1]!.body);
  });

  it('tolerates a few failed status reads, then gives up as uncertain', async () => {
    const recovering = vi.fn<BoardRequest>()
      .mockResolvedValueOnce(respond(202, pending()))
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(respond(503, { error: 'unavailable' }))
      .mockResolvedValueOnce(respond(200, { accepted: true, rank: 2 }));
    expect(await offer(recovering)).toMatchObject({ result: { accepted: true, rank: 2 }, attempt: 1 });

    const failing = vi.fn<BoardRequest>(async (_url, init) => init?.method === 'POST'
      ? respond(202, pending()) : respond(503, { error: 'unavailable' }));
    expect(await offer(failing)).toEqual({ state: 'unknown', code: 'SCORE_SERVICE_UNAVAILABLE', attempt: 4 });
    expect(new Set(failing.mock.calls.map(([url]) => url.split('/account')[0]))).toHaveProperty('size', 1);
  });

  it('stops polling once the run is cancelled', async () => {
    const controller = new AbortController();
    const request = vi.fn<BoardRequest>().mockResolvedValueOnce(respond(202, pending()));
    const wait = vi.fn(async (_milliseconds: number, signal: AbortSignal) => {
      controller.abort();
      signal.throwIfAborted();
    });
    expect(await offer(request, { wait, signal: controller.signal })).toEqual({ state: 'cancelled' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects a pending result that also carries a decision', () => {
    expect(isSubmitResult(pending())).toBe(true);
    expect(isSubmitResult({ ...pending(), reason: 'invalid' })).toBe(false);
    expect(isSubmitResult({ ...pending(), accepted: true })).toBe(false);
    expect(isSubmitResult(pending('short'))).toBe(false);
  });
});

describe('score retry codes', () => {
  it('honors both JSON cooldowns and Retry-After headers', async () => {
    const request = vi.fn<BoardRequest>()
      .mockResolvedValueOnce({ ...respond(429, { accepted: false, rank: null, reason: 'tooManyRequests', retryAfterMs: 20_000 }), headers: new Headers({ 'retry-after': '30' }) })
      .mockResolvedValueOnce(respond(201, { accepted: true, rank: 1 }));
    const wait = vi.fn(async (_milliseconds: number, _signal: AbortSignal) => {});
    await offer(request, { wait });
    expect(wait).toHaveBeenCalledWith(30_000, expect.any(AbortSignal));
  });

  it('does not retry sooner when the server requests an unsupported long wait', async () => {
    const request = vi.fn<BoardRequest>().mockResolvedValue(respond(429, { accepted: false, rank: null, reason: 'tooManyRequests', retryAfterMs: 120_000 }));
    const wait = vi.fn(async () => {});
    await offer(request, { wait });
    expect(request).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'SCORE_FORBIDDEN'], [413, 'SCORE_PAYLOAD_TOO_LARGE'], [415, 'SCORE_BAD_CONTENT_TYPE'],
  ])('does not retry HTTP %i even when the response is not JSON', async (status, code) => {
    const request = vi.fn<BoardRequest>().mockResolvedValue({ ok: false, status: status as number, json: async () => { throw new Error('HTML'); } });
    expect(await offer(request)).toMatchObject({ result: { code }, attempt: 1 });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('retains uncertainty after four invalid responses or request timeouts', async () => {
    const malformed = vi.fn<BoardRequest>().mockResolvedValue(respond(200, { accepted: true }));
    expect(await offer(malformed)).toEqual({ state: 'unknown', code: 'SCORE_RESPONSE_INVALID', attempt: 4 });
    const timeout = vi.fn<BoardRequest>().mockRejectedValue(new DOMException('Timed out', 'TimeoutError'));
    expect(await offer(timeout)).toEqual({ state: 'unknown', code: 'SCORE_REQUEST_TIMEOUT', attempt: 4 });
    expect(malformed).toHaveBeenCalledTimes(4);
    expect(timeout).toHaveBeenCalledTimes(4);
  });

  it('cancels the actual backoff timer on Offline and never revives it', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('CompressionStream', undefined);
    const request = vi.fn<BoardRequest>().mockRejectedValue(new Error('network'));
    const progress = vi.fn();
    const result = submitScore({ account: account(), claim, replay, shards, request, onProgress: progress });
    await vi.waitFor(() => expect(progress).toHaveBeenCalledWith(expect.objectContaining({ retryInMs: expect.any(Number) })));
    setConnectivity('offline', '');
    expect(await result).toEqual({ state: 'cancelled' });
    setConnectivity('online', 'AdaGuest');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('ignores a late response after an in-flight request is revoked', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const request = vi.fn<BoardRequest>(async () => {
      await held;
      return respond(201, { accepted: true, rank: 1 });
    });
    const result = offer(request);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    setConnectivity('offline', '');
    setConnectivity('online', 'AdaGuest');
    release();
    expect(await result).toEqual({ state: 'cancelled' });
  });

  it('rejects invalid local payloads before sending anything', async () => {
    const request = vi.fn<BoardRequest>();
    expect(await offer(request, { replay: { ...replay, totalTicks: 0 } })).toMatchObject({ result: { code: 'SCORE_PAYLOAD_INVALID' } });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('ranked run tickets', () => {
  const solo = { kind: 'ordinary', gameMode: 'marathon', matchMode: 'solo', playerCount: 1 } as const;
  const ticket = `v1.${'a'.repeat(40)}.${'b'.repeat(43)}`;
  const grant = { ticket, seed: 12, issuedAt: 1_000, expiresAt: 2_000 };

  function ask(request: BoardRequest, signal?: AbortSignal) {
    return requestRunTicket(solo, { account: account(), permission: getConnectivity(), shards, random: () => 0, request, ...(signal ? { signal } : {}) });
  }

  it('asks the account session for a signed start and fails over between shards', async () => {
    const request = vi.fn<BoardRequest>()
      .mockResolvedValueOnce(respond(503, {}))
      .mockResolvedValueOnce(respond(201, grant));
    expect(await ask(request)).toEqual(grant);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.map(([url]) => url).sort()).toEqual(['http://s0/account/run-tickets', 'http://s1/account/run-tickets']);
    const init = request.mock.calls[1]![1];
    expect(init).toMatchObject({ method: 'POST', credentials: 'include', headers: { 'X-Neonfall-Session': 'frozen-session-123456' } });
    expect(JSON.parse(init!.body as string)).toEqual(solo);
  });

  it.each([400, 401, 403, 409])('stops at a definite %i refusal', async (status) => {
    const request = vi.fn<BoardRequest>().mockResolvedValue(respond(status, {}));
    expect(await ask(request)).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed grants, Offline and cancelled requests', async () => {
    expect(await ask(vi.fn<BoardRequest>().mockResolvedValue(respond(201, { ...grant, seed: 0 })))).toBeNull();
    const cancelled = new AbortController();
    cancelled.abort();
    expect(await ask(vi.fn<BoardRequest>().mockResolvedValue(respond(201, grant)), cancelled.signal)).toBeNull();
    const permission = getConnectivity();
    setConnectivity('offline', '');
    const request = vi.fn<BoardRequest>().mockResolvedValue(respond(201, grant));
    expect(await requestRunTicket(solo, { account: account(), permission, shards, request })).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('stops waiting for a shard map that never arrives once the start is given up', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<never>(() => {})));
    const abandoned = new AbortController();
    const request = vi.fn<BoardRequest>();
    const pending = requestRunTicket(solo, { account: account(), permission: getConnectivity(), request, signal: abandoned.signal });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    abandoned.abort();
    expect(await pending).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('carries the ticket in the upload', async () => {
    vi.stubGlobal('CompressionStream', undefined);
    const request = vi.fn<BoardRequest>().mockResolvedValue(respond(201, { accepted: true, rank: 1 }));
    await offer(request, { ticket });
    expect(JSON.parse(request.mock.calls[0]![1]!.body as string)).toMatchObject({ ticket, seed: 7 });
  });
});

describe('deleting the account', () => {
  const remove = (request: BoardRequest, signal?: AbortSignal) => deleteAccount({
    account: account(), permission: getConnectivity(), shards, random: () => 0, request, ...(signal ? { signal } : {}),
  });

  it('sends only the account session, with no body, and fails over past an unreachable shard', async () => {
    const request = vi.fn<BoardRequest>()
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(respond(200, { deleted: { scores: 3, daily: 1 } }));
    expect(await remove(request)).toEqual({ state: 'deleted', scores: 3, daily: 1 });
    expect(request.mock.calls.map(([url]) => url).sort()).toEqual(['http://s0/account/delete', 'http://s1/account/delete']);
    const init = request.mock.calls[1]![1]!;
    expect(init).toMatchObject({ method: 'POST', credentials: 'include', headers: { 'X-Neonfall-Session': 'frozen-session-123456' } });
    expect(init.body).toBeUndefined();
  });

  it('stops at a signed-out, registered or rate-limited answer and rejects malformed replies', async () => {
    expect(await remove(vi.fn<BoardRequest>().mockResolvedValue(respond(401, {})))).toEqual({ state: 'signedOut' });
    expect(await remove(vi.fn<BoardRequest>().mockResolvedValue(respond(409, {})))).toEqual({ state: 'registered' });
    const limited = vi.fn<BoardRequest>().mockResolvedValue({ ...respond(429, {}), headers: new Headers({ 'retry-after': '12' }) });
    expect(await remove(limited)).toEqual({ state: 'rateLimited', retryAfterMs: 12_000 });
    expect(limited).toHaveBeenCalledTimes(1);
    expect(await remove(vi.fn<BoardRequest>().mockResolvedValue(respond(200, { deleted: { scores: -1, daily: 0 } }))))
      .toEqual({ state: 'unavailable' });
    expect(await remove(vi.fn<BoardRequest>().mockResolvedValue(respond(503, {})))).toEqual({ state: 'unavailable' });
  });

  it('sends nothing Offline, signed out or cancelled', async () => {
    const request = vi.fn<BoardRequest>().mockResolvedValue(respond(200, { deleted: { scores: 0, daily: 0 } }));
    const cancelled = new AbortController();
    cancelled.abort();
    expect(await remove(request, cancelled.signal)).toEqual({ state: 'cancelled' });
    const expired = new AccountIdentity({ sessionId: 'expired-session-12345', expiresAt: Date.now() - 1, leaderboardName: 'AlexM' }, getConnectivity());
    expect(await deleteAccount({ account: expired, permission: getConnectivity(), shards, request })).toEqual({ state: 'signedOut' });
    const permission = getConnectivity();
    setConnectivity('offline', '');
    expect(await deleteAccount({ account: account(), permission, shards, request })).toEqual({ state: 'cancelled' });
    expect(request).not.toHaveBeenCalled();
  });
});
