import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  AccountDeleted, CreatedRoom, DailyCatalog, HealthStatus, HttpError, ProfileView, RunTicketGrant, SubmitResult as ContractSubmitResult,
} from '@neonfall/contract/types';
import type { AccountAuth } from '../auth/http';
import { AuthenticationRequired, type AccountPrincipal } from '../auth/session';
import { DAILY_REPLAY_MAX_BYTES, isDailyReplayId, isRankedGameModeId, leaderboardSupportsMode } from '@neonfall/core/net';
import { isAccountScoreSubmission, isDailyDate, isDailyMode, isDailyScoreSubmission, isGuestPlayerId, isLeaderboardScope, isRunTicketRequest, NETWORK_PROTOCOL_VERSION, SCORE_VERIFICATION_ID, type PublicRoomPage, type ScoreSubmission, type SubmitResult } from '@neonfall/core/net';
import { isRoomPlayerLimit, MAX_ROOM_PLAYERS, MIN_NETWORK_PROTOCOL_VERSION } from '@neonfall/core/net/protocol';
import { clientIp } from '../net/clientIp';
import type { RoomRegistry } from '../rooms/RoomRegistry';
import type { Leaderboard } from '../scores/Leaderboard';
import type { DailyChallenges } from '../scores/daily/DailyChallenges';
import type { RunTickets } from '../scores/RunTickets';
import type { ScoreVerifications } from '../scores/ScoreVerifications';
import type { TournamentService } from '../tournaments/TournamentService';
import type { PartyResult, PartyService } from '../parties/PartyService';
import { ACCOUNT_SESSION_HEADER, isRoomCode, normalizeRoomCode, shardOf } from '@neonfall/core/net';
import { parsePartyCommand, PARTY_TOKEN_HEADER } from '@neonfall/core/net/party';
import type { ProfileStore } from '../profiles/ProfileStore';
import { isTournamentMatchId, isTournamentRegistration, parseTournamentId } from '@neonfall/core/net';
import type { CountryLookup } from '../scores/geo';
import type { RateLimiter } from '../rateLimit';
import { logScoreFailure } from '../scores/diagnostics';
import { errorFields, log } from '../log';
import { logRunTicketIssued } from '../telemetry';
import { ScoreStoreUnavailable } from '../scores/store/ScoreStore';
import { readJsonBody } from './body';
import {
  type HandoverCoordinator, isValidResumeStatusRequest, type HandoverAction, type ResumeStatusRequest,
} from '../handover/HandoverCoordinator';

export interface RouterDeps {
  registry: RoomRegistry;
  leaderboard: Leaderboard;
  daily?: DailyChallenges;
  tournaments?: TournamentService;
  parties?: PartyService;
  /** Party polls (about one a second per member); defaults to `reads`. */
  partyRequests?: RateLimiter;
  profiles?: ProfileStore;
  countries: CountryLookup;
  submissions: RateLimiter;
  reads: RateLimiter;
  /** Lobby polling (two reads every 3 seconds per open lobby); defaults to `reads`. */
  tournamentReads?: RateLimiter;
  roomCreations: RateLimiter;
  /** Keyed by private owner ID, so one account cannot repeat the 172-document sweep rapidly. */
  scoreDeletions?: RateLimiter;
  shardId: number;
  version: string;
  accepting: boolean;
  allowedOrigins: readonly string[];
  trustProxy?: boolean;
  auth?: AccountAuth;
  tickets?: RunTickets;
  /** Background score verification for uploads sent with `Prefer: respond-async`. */
  verifications?: ScoreVerifications;
  handover?: HandoverCoordinator;
  trackWork?: <T>(work: Promise<T>) => Promise<T>;
  diagnose?: typeof logScoreFailure;
}

export type Router = (request: IncomingMessage, response: ServerResponse) => void;

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function jsonError(response: ServerResponse, status: number, message: string): void {
  const body: HttpError = { error: message };
  json(response, status, body);
}

export function createRouter(deps: RouterDeps): Router {
  /** Empty means "allow any origin", which is the right default for local development. */
  const originAllowed = (origin: string | undefined): boolean =>
    deps.allowedOrigins.length === 0 ||
    (origin !== undefined && deps.allowedOrigins.includes(origin));

  const acceptsMutatingWork = (): boolean => !deps.handover || deps.handover.accepting;

  const runAdmittedWork = (start: () => Promise<void>, onError: (error: unknown) => void): void => {
    const work = deps.trackWork
      ? deps.trackWork(Promise.resolve().then(start))
      : start();
    void work.catch(onError);
  };

  const unavailable = (response: ServerResponse, route: string) => (error: unknown): void => {
    log.error('httpHandlerFailed', { route, ...errorFields(error) });
    // A handler that already started its reply cannot send a second status.
    if (!response.headersSent) jsonError(response, 503, 'unavailable');
  };

  const cors = (request: IncomingMessage, response: ServerResponse): void => {
    const origin = request.headers.origin;
    if (origin && originAllowed(origin)) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
    }
    response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'content-type,content-encoding,x-device-id');
  };

  const leaderboard = async (
    url: URL,
    request: IncomingMessage,
    response: ServerResponse,
    account = false,
    daily = false,
  ): Promise<void> => {
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Vary', 'Origin, X-Device-Id');
    const gameMode = url.searchParams.get('mode') ?? '';
    const scope = url.searchParams.get('scope') ?? 'solo';
    const date = url.searchParams.get('day');
    if (!isRankedGameModeId(gameMode) || !isLeaderboardScope(scope) || (!daily && !leaderboardSupportsMode(scope, gameMode)) ||
      (daily && (!isDailyMode(gameMode) || !isDailyDate(date)))) {
      return jsonError(response, 400, 'bad request');
    }

    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!deps.reads.take(ip)) return jsonError(response, 429, 'too many requests');

    let ownerId: string | undefined;
    if (account) {
      try {
        if (!deps.auth) throw new AuthenticationRequired();
        ownerId = (await deps.auth.verifyRequest(request)).ownerId;
      } catch { return jsonError(response, 401, 'Sign in again to use your account.'); }
    } else {
      const deviceId = request.headers['x-device-id'];
      if (deviceId !== undefined && !isGuestPlayerId(deviceId)) return jsonError(response, 400, 'bad request');
      ownerId = deviceId;
    }
    if (account) response.setHeader('Vary', 'Origin, Cookie, X-Neonfall-Session');
    if (daily) {
      if (!deps.daily) return jsonError(response, 503, 'unavailable');
      if (!isDailyMode(gameMode) || !isDailyDate(date)) return jsonError(response, 400, 'bad request');
      const page = await deps.daily.page(date, gameMode, account ? ownerId : undefined);
      if (!page) return jsonError(response, 404, 'expired challenge');
      return json(response, 200, page);
    }
    const page = await deps.leaderboard.page({ gameMode, scope }, ownerId);
    json(response, 200, page);
  };

  const submit = async (request: IncomingMessage, response: ServerResponse, account = false, daily = false): Promise<void> => {
    response.setHeader('Cache-Control', 'private, no-store');
    const started = performance.now();
    const reply = (status: number, result: SubmitResult, stage: string): void => {
      if (result.code) (deps.diagnose ?? logScoreFailure)({
        code: result.code, stage, version: deps.version,
        elapsedMs: Math.round(performance.now() - started),
      });
      json(response, status, result);
    };
    if (!originAllowed(request.headers.origin)) return reply(403, {
      accepted: false, rank: null, reason: 'invalid', code: 'SCORE_FORBIDDEN',
    }, 'origin');

    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!deps.submissions.take(ip)) {
      return reply(429, {
        accepted: false, rank: null, reason: 'tooManyRequests', code: 'SCORE_RATE_LIMITED',
        retryAfterMs: deps.submissions.retryAfterMs(ip),
      }, 'rateLimit');
    }

    let principal: AccountPrincipal;
    try {
      if (!account || !deps.auth) throw new AuthenticationRequired();
      principal = await deps.auth.verifyRequest(request);
    } catch {
      return reply(401, { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_AUTH_REQUIRED' }, 'authentication');
    }
    const prefersAsync = /(^|[\s,;])respond-async([\s,;]|$)/i.test(String(request.headers.prefer ?? ''));
    const finish = async (work: Promise<SubmitResult>, stage: string): Promise<void> => {
      const verifications = deps.verifications;
      if (!prefersAsync || !verifications) {
        const result = await work;
        return reply(result.accepted ? 201 : 200, result, stage);
      }
      // A 202 ends the tracked request early, so the remaining work is tracked on its own.
      void deps.trackWork?.(work).catch(() => undefined);
      const { pending, result } = await verifications.reply(principal.ownerId, work);
      if (pending) {
        response.setHeader('Preference-Applied', 'respond-async');
        return reply(202, result, stage);
      }
      reply(result.accepted ? 201 : 200, result, stage);
    };
    const body = await readJsonBody(request);
    if (!body.ok) {
      const errors = {
        tooLarge: { status: 413, code: 'SCORE_PAYLOAD_TOO_LARGE' },
        badJson: { status: 400, code: 'SCORE_BAD_JSON' },
        badEncoding: { status: 415, code: 'SCORE_BAD_ENCODING' },
        badType: { status: 415, code: 'SCORE_BAD_CONTENT_TYPE' },
        aborted: { status: 400, code: 'SCORE_BAD_JSON' },
      } as const;
      const failure = errors[body.error];
      return reply(failure.status, { accepted: false, rank: null, reason: 'invalid', code: failure.code }, 'body');
    }
    if (daily) {
      if (!isDailyScoreSubmission(body.value)) return reply(400, {
        accepted: false, rank: null, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID',
      }, 'payload');
      if (!deps.daily) return reply(503, {
        accepted: false, rank: null, reason: 'busy', code: 'SCORE_SERVICE_UNAVAILABLE',
      }, 'daily');
      const receivedAt = deps.daily.now();
      return finish(deps.daily.submit(body.value, principal, deps.countries.of(ip), receivedAt), 'daily');
    }
    if (!isAccountScoreSubmission(body.value)) return reply(400, {
      accepted: false, rank: null, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID',
    }, 'payload');
    const submission: ScoreSubmission = {
      ...body.value, playerId: principal.ownerId, name: principal.leaderboardName,
    };
    return finish(deps.leaderboard.submit(submission, deps.countries.of(ip), undefined, principal.account), 'submission');
  };

  const verificationStatus = async (url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'private, no-store');
    if (!originAllowed(request.headers.origin)) return jsonError(response, 403, 'forbidden');
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!deps.reads.take(ip)) return jsonError(response, 429, 'too many requests');
    let ownerId: string;
    try {
      if (!deps.auth) throw new AuthenticationRequired();
      ownerId = (await deps.auth.verifyRequest(request)).ownerId;
    } catch { return jsonError(response, 401, 'Sign in again to use your account.'); }
    const id = url.searchParams.get('id') ?? '';
    if (!SCORE_VERIFICATION_ID.test(id) || [...url.searchParams.keys()].some((key) => key !== 'id')) {
      return jsonError(response, 400, 'bad request');
    }
    if (!deps.verifications) return jsonError(response, 503, 'unavailable');
    const result = deps.verifications.status(ownerId, id);
    if (!result) return jsonError(response, 404, 'not found');
    json(response, 200, result);
  };

  const issueTicket = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'private, no-store');
    if (!originAllowed(request.headers.origin)) return jsonError(response, 403, 'forbidden');
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!deps.reads.take(ip)) {
      response.setHeader('Retry-After', String(Math.ceil(deps.reads.retryAfterMs(ip) / 1000)));
      return jsonError(response, 429, 'too many requests');
    }
    if (!deps.tickets || !deps.auth) return jsonError(response, 503, 'unavailable');
    let principal: AccountPrincipal;
    try {
      principal = await deps.auth.verifyRequest(request);
    } catch {
      return jsonError(response, 401, 'authentication required');
    }
    const body = await readJsonBody(request);
    if (!body.ok || !isRunTicketRequest(body.value)) return jsonError(response, 400, 'bad request');
    const ticketRequest = body.value;
    if (ticketRequest.kind === 'daily' && !(await deps.daily?.isOpen(ticketRequest.challengeId))) {
      return jsonError(response, 409, 'daily challenge closed');
    }
    const grant = deps.tickets.issue(principal.ownerId, ticketRequest);
    if (!grant) return jsonError(response, 429, 'too many requests');
    logRunTicketIssued(ticketRequest, principal.ownerId);
    const responseBody: RunTicketGrant = grant;
    json(response, 201, responseBody);
  };

  const deleteAccount = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'private, no-store');
    if (!originAllowed(request.headers.origin)) return jsonError(response, 403, 'forbidden');
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!deps.submissions.take(ip)) {
      response.setHeader('Retry-After', String(Math.ceil(deps.submissions.retryAfterMs(ip) / 1000)));
      return jsonError(response, 429, 'too many requests');
    }
    const auth = deps.auth;
    if (!auth) return jsonError(response, 401, 'authentication required');
    let principal: AccountPrincipal;
    try {
      principal = await auth.verifyRequest(request);
    } catch {
      return jsonError(response, 401, 'authentication required');
    }
    if (deps.scoreDeletions && !deps.scoreDeletions.take(principal.ownerId)) {
      response.setHeader('Retry-After', String(Math.ceil(deps.scoreDeletions.retryAfterMs(principal.ownerId) / 1000)));
      return jsonError(response, 429, 'too many requests');
    }
    if (await deps.tournaments?.activeEntry(principal.ownerId)) return jsonError(response, 409, 'registered in a tournament');
    const started = performance.now();
    const scores = await deps.leaderboard.deleteOwner(principal.ownerId);
    const daily = deps.daily ? await deps.daily.deleteOwner(principal.ownerId) : 0;
    const rating = deps.tournaments ? await deps.tournaments.deleteOwner(principal.ownerId) : false;
    await deps.profiles?.delete(principal.account);
    // The tag goes last, so a failed sweep can be retried with the same session.
    const account = await auth.directory.delete(principal.ownerId, principal.account);
    auth.forget(principal.ownerId);
    log.info('accountDeleted', {
      tag: log.tag(principal.ownerId), scores, daily, rating, account,
      durationMs: Math.round(performance.now() - started),
    });
    response.setHeader('Set-Cookie', auth.sessions.clearCookie());
    const body: AccountDeleted = { deleted: { scores, daily } };
    json(response, 200, body);
  };

  const resumeStatus = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'private, no-store');
    if (!originAllowed(request.headers.origin)) return jsonError(response, 403, 'forbidden');
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!deps.reads.take(ip)) {
      response.setHeader('Retry-After', String(Math.ceil(deps.reads.retryAfterMs(ip) / 1000)));
      return jsonError(response, 429, 'too many requests');
    }
    if (request.headers['content-encoding']) return jsonError(response, 415, 'unsupported encoding');
    const body = await readJsonBody(request, 2048);
    if (!body.ok || !isValidResumeStatusRequest(body.value)) return jsonError(response, 400, 'bad request');
    if (deps.handover) {
      const result = await deps.handover.resumeStatus(body.value, request, deps.auth);
      return json(response, 200, result);
    }
    let principal: AccountPrincipal | undefined;
    if (body.value.accountSessionId !== undefined) {
      try {
        if (!deps.auth) throw new AuthenticationRequired();
        principal = await deps.auth.verifyRequest(request);
        if (principal.sessionId !== body.value.accountSessionId) throw new AuthenticationRequired();
      } catch { return json(response, 401, { status: 'unavailable' }); }
    }
    const registry = deps.registry as RoomRegistry & {
      resumeStatus?: (proof: ResumeStatusRequest, principal?: AccountPrincipal) => boolean;
    };
    let available = false;
    try { available = registry.resumeStatus?.(body.value, principal) ?? false; } catch { /* Invalid or stale proof stays unavailable. */ }
    json(response, 200, available ? { status: 'ready' } : { status: 'unavailable' });
  };

  const createRoom = (url: URL, request: IncomingMessage, response: ServerResponse): void => {
    if (!originAllowed(request.headers.origin)) return jsonError(response, 403, 'forbidden');
    const visibility = url.searchParams.get('visibility') ?? 'private';
    if ((visibility !== 'private' && visibility !== 'public') || url.searchParams.getAll('visibility').length > 1) {
      return jsonError(response, 400, 'invalid visibility');
    }
    const rawLimit = url.searchParams.get('playerLimit');
    const playerLimit = rawLimit === null ? MAX_ROOM_PLAYERS : Number(rawLimit);
    if (!isRoomPlayerLimit(playerLimit) || (rawLimit !== null && !/^[2-6]$/.test(rawLimit)) || url.searchParams.getAll('playerLimit').length > 1) {
      return jsonError(response, 400, 'invalid player limit');
    }
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!deps.roomCreations.take(ip)) {
      response.setHeader('Retry-After', String(Math.ceil(deps.roomCreations.retryAfterMs(ip) / 1000)));
      return jsonError(response, 429, 'too many requests');
    }
    if (!(deps.handover?.canCreateRooms(deps.accepting) ?? deps.accepting) || deps.registry.isFull) return jsonError(response, 503, 'busy');
    const room = deps.registry.create(visibility, playerLimit);
    const responseBody: CreatedRoom = { code: room.code, shard: deps.shardId, maxPlayers: room.state().maxPlayers };
    json(response, 201, responseBody);
  };

  const publicRooms = (url: URL, request: IncomingMessage, response: ServerResponse): void => {
    response.setHeader('Cache-Control', 'no-store');
    const rawVersion = url.searchParams.get('protocolVersion');
    if (rawVersion !== null && (!/^\d{1,6}$/.test(rawVersion) || Number(rawVersion) < 1 || url.searchParams.getAll('protocolVersion').length > 1)) {
      return jsonError(response, 400, 'invalid protocol version');
    }
    if (deps.handover && !deps.handover.accepting) return jsonError(response, 503, 'unavailable');
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!deps.reads.take(ip)) {
      response.setHeader('Retry-After', String(Math.ceil(deps.reads.retryAfterMs(ip) / 1000)));
      return jsonError(response, 429, 'too many requests');
    }
    const page: PublicRoomPage = {
      shard: deps.shardId, protocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION,
      rooms: deps.registry.publicRooms(Number(rawVersion ?? MIN_NETWORK_PROTOCOL_VERSION)),
    };
    json(response, 200, page);
  };

  const dailyCatalog = (request: IncomingMessage, response: ServerResponse): void => {
    response.setHeader('Cache-Control', 'no-store');
    if (!acceptsMutatingWork()) return jsonError(response, 503, 'unavailable');
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!deps.reads.take(ip)) return jsonError(response, 429, 'too many requests');
    if (!deps.daily) return jsonError(response, 503, 'unavailable');
    runAdmittedWork(() => deps.daily!.catalog().then((catalog) => {
      const responseBody: DailyCatalog = catalog;
      json(response, 200, responseBody);
    }), unavailable(response, '/daily'));
  };

  const replay = (url: URL, request: IncomingMessage, response: ServerResponse, daily: boolean): void => {
    response.setHeader('Cache-Control', 'no-store');
    const date = url.searchParams.get('day');
    const mode = url.searchParams.get('mode');
    const scope = url.searchParams.get('scope');
    const replayId = url.searchParams.get('replayId');
    const fields = [daily ? 'day' : 'scope', 'mode', 'replayId'];
    if (!isRankedGameModeId(mode) || !isDailyReplayId(replayId) ||
      [...url.searchParams.keys()].some((key) => !fields.includes(key)) ||
      fields.some((key) => url.searchParams.getAll(key).length !== 1)) return jsonError(response, 400, 'bad request');
    const load = daily
      ? isDailyDate(date) && isDailyMode(mode) ? () => deps.daily!.replay(date, mode, replayId) : null
      : isLeaderboardScope(scope) && leaderboardSupportsMode(scope, mode) ? () => deps.leaderboard.replay({ gameMode: mode, scope }, replayId) : null;
    if (!load) return jsonError(response, 400, 'bad request');
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!deps.reads.take(ip)) {
      response.setHeader('Retry-After', String(Math.ceil(deps.reads.retryAfterMs(ip) / 1000)));
      return jsonError(response, 429, 'too many requests');
    }
    if (daily && !deps.daily) return jsonError(response, 503, 'unavailable');
    void load().then((replay) => {
      if (replay === 'changed') return jsonError(response, 409, 'leader changed');
      if (!replay) return jsonError(response, 404, 'replay unavailable');
      const body = JSON.stringify(replay);
      if (Buffer.byteLength(body) > DAILY_REPLAY_MAX_BYTES) throw new Error('Replay response too large');
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(body);
    }).catch(unavailable(response, daily ? '/daily/replay' : '/leaderboard/replay'));
  };

  const principalFor = async (request: IncomingMessage): Promise<AccountPrincipal | null> => {
    try {
      if (!deps.auth) throw new AuthenticationRequired();
      return await deps.auth.verifyRequest(request);
    } catch {
      return null;
    }
  };

  const tournamentLimiter = deps.tournamentReads ?? deps.reads;

  /** Party Mode (prototype): JSON in, the member's view out; the token travels in a header, never the URL. */
  const partyRequest = async (url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'private, no-store');
    const service = deps.parties;
    if (!service) return jsonError(response, 404, 'not found');
    if (!originAllowed(request.headers.origin)) return jsonError(response, 403, 'forbidden');
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    const limiter = deps.partyRequests ?? deps.reads;
    if (!limiter.take(ip)) {
      response.setHeader('Retry-After', String(Math.ceil(limiter.retryAfterMs(ip) / 1000)));
      return jsonError(response, 429, 'too many requests');
    }
    if (request.headers['content-encoding']) return jsonError(response, 415, 'unsupported encoding');
    const body = await readJsonBody(request, 8192);
    if (!body.ok || typeof body.value !== 'object' || body.value === null || Array.isArray(body.value)) return jsonError(response, 400, 'bad request');
    const value = body.value as Record<string, unknown>;
    const code = typeof value.code === 'string' ? normalizeRoomCode(value.code) : '';
    const tokenHeader = request.headers[PARTY_TOKEN_HEADER.toLowerCase()];
    const token = typeof tokenHeader === 'string' && tokenHeader.length <= 128 ? tokenHeader : '';
    const reply = (result: PartyResult<unknown>): void => {
      if (result.ok) json(response, 200, result.value);
      else jsonError(response, result.status, result.message);
    };
    const identity = async () => {
      const deviceId = request.headers['x-device-id'];
      return {
        account: await principalFor(request),
        deviceId: typeof deviceId === 'string' ? deviceId : undefined,
        name: typeof value.name === 'string' ? value.name : undefined,
      };
    };
    switch (url.pathname) {
      case '/parties':
        if (!acceptsMutatingWork()) return jsonError(response, 503, 'unavailable');
        return reply(service.create(await identity()));
      case '/parties/join':
        if (!isRoomCode(code) || shardOf(code) !== deps.shardId) return jsonError(response, 404, 'No party with that code.');
        return reply(service.join(code, await identity()));
      case '/parties/poll':
        return reply(service.poll(code, token));
      case '/parties/leave':
        return reply(service.leave(code, token));
      case '/parties/command': {
        const settings = service.settingsOf(code);
        const command = settings ? parsePartyCommand(value.command, settings) : null;
        if (!command) return jsonError(response, 400, 'bad request');
        return reply(service.command(code, token, command));
      }
      default:
        return jsonError(response, 404, 'not found');
    }
  };
  const tournamentRead = async (url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const account = url.pathname.startsWith('/account/');
    response.setHeader('Cache-Control', account ? 'private, no-store' : 'no-store');
    if (account) response.setHeader('Vary', 'Origin, Cookie, X-Neonfall-Session');
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!tournamentLimiter.take(ip)) {
      response.setHeader('Retry-After', String(Math.ceil(tournamentLimiter.retryAfterMs(ip) / 1000)));
      return jsonError(response, 429, 'too many requests');
    }
    const service = deps.tournaments;
    if (!service) return jsonError(response, 503, 'unavailable');
    const id = url.searchParams.get('id');
    if (url.pathname === '/tournaments/replay') {
      const match = url.searchParams.get('match');
      const game = url.searchParams.get('game') ?? '';
      if ([...url.searchParams.keys()].length !== 3 || ['id', 'match', 'game'].some((key) => url.searchParams.getAll(key).length !== 1) ||
        !parseTournamentId(id) || !isTournamentMatchId(match) || !/^[0-5]$/.test(game)) return jsonError(response, 400, 'bad request');
      const replay = await service.replay(id!, match, Number(game));
      return replay ? json(response, 200, replay) : jsonError(response, 404, 'replay unavailable');
    }
    const needsId = url.pathname === '/tournaments/view' || url.pathname === '/account/tournaments/me';
    if (needsId && (url.searchParams.getAll('id').length !== 1 || !parseTournamentId(id))) return jsonError(response, 400, 'bad request');
    let principal: AccountPrincipal | null = null;
    if (account) {
      principal = await principalFor(request);
      if (!principal) return jsonError(response, 401, 'Sign in again to use your account.');
    }
    switch (url.pathname) {
      case '/tournaments':
        return json(response, 200, await service.catalog());
      case '/tournaments/ranking':
        return json(response, 200, await service.ranking());
      case '/account/tournaments/ranking':
        return json(response, 200, await service.ranking(principal!.ownerId));
      case '/tournaments/view': {
        const view = await service.view(id!);
        return view ? json(response, 200, view) : jsonError(response, 404, 'tournament not visible');
      }
      default: {
        const me = await service.me(id!, principal!);
        if (me === 'notHost') return jsonError(response, 421, 'another shard hosts this tournament');
        if (me === 'notFound') return jsonError(response, 404, 'tournament not visible');
        return json(response, 200, me);
      }
    }
  };

  const tournamentWrite = async (url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'private, no-store');
    if (!originAllowed(request.headers.origin)) return jsonError(response, 403, 'forbidden');
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!tournamentLimiter.take(ip)) {
      response.setHeader('Retry-After', String(Math.ceil(tournamentLimiter.retryAfterMs(ip) / 1000)));
      return jsonError(response, 429, 'too many requests');
    }
    const service = deps.tournaments;
    if (!service) return jsonError(response, 503, 'unavailable');
    const principal = await principalFor(request);
    if (!principal) return jsonError(response, 401, 'authentication required');
    const body = await readJsonBody(request, 2048);
    if (!body.ok || !isTournamentRegistration(body.value)) return jsonError(response, 400, 'bad request');
    const register = url.pathname === '/account/tournaments/register';
    const result = register
      ? await service.register(body.value.tournamentId, principal)
      : await service.unregister(body.value.tournamentId, principal);
    if (result === 'notHost') return jsonError(response, 421, 'another shard hosts this tournament');
    if (result === 'notFound') return jsonError(response, 404, 'tournament not visible');
    if (result === 'closed') return jsonError(response, 409, register ? 'registration is closed' : 'the tournament has started');
    if (result === 'full') return jsonError(response, 409, 'the tournament is full');
    json(response, 200, result);
  };

  const profileRead = async (url: URL, request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Vary', 'Origin, X-Neonfall-Session, Cookie');
    if (!originAllowed(request.headers.origin)) return jsonError(response, 403, 'forbidden');
    if (url.search) return jsonError(response, 400, 'bad request');
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, deps.trustProxy);
    if (!deps.reads.take(ip)) return jsonError(response, 429, 'too many requests');
    let principal: AccountPrincipal;
    try {
      if (!deps.auth) throw new AuthenticationRequired();
      principal = await deps.auth.verifyRequest(request);
    } catch { return jsonError(response, 401, 'authentication required'); }
    if (!deps.profiles) return jsonError(response, 503, 'unavailable');
    const profile = await deps.profiles.read(principal.account);
    const body: ProfileView = {
      gamerTag: principal.leaderboardName, serverNow: Date.now(),
      unlocks: Object.entries(profile?.unlocks ?? {}).map(([id, grant]) => ({ id, ...grant })),
      dailyModes: profile?.progress.dailyModes ?? [],
      dailyStreak: profile?.progress.dailyStreak ?? { lastCompletedDate: null, length: 0 },
      ...(profile?.progress.dailyLines
        ? { dailyLines: { date: profile.progress.dailyLines.date, lines: profile.progress.dailyLines.lines } } : {}),
      ...(profile?.progress.dailyRuns ? { dailyRuns: profile.progress.dailyRuns.total } : {}),
      ...(profile?.progress.totals ? { totals: { ...profile.progress.totals } } : {}),
    };
    json(response, 200, body);
  };

  const getResource = (url: URL, request: IncomingMessage, response: ServerResponse, account: boolean): void => {
    switch (url.pathname) {
      case '/account/profile':
        void profileRead(url, request, response).catch(unavailable(response, url.pathname));
        return;
      case '/account/scores/verification':
        void verificationStatus(url, request, response).catch(unavailable(response, url.pathname));
        return;
      case '/tournaments':
      case '/tournaments/view':
      case '/tournaments/ranking':
      case '/tournaments/replay':
      case '/account/tournaments/ranking':
      case '/account/tournaments/me':
        void tournamentRead(url, request, response).catch(unavailable(response, url.pathname));
        return;
      case '/health': {
        // Browsers time this to pick the closest shard, so it must stay cheap and uncached.
        response.setHeader('Cache-Control', 'no-store');
        const body: HealthStatus = {
          ok: true, shard: deps.shardId, version: deps.version,
          accepting: deps.handover?.canCreateRooms(deps.accepting) ?? deps.accepting,
          rooms: deps.registry.size, protocolVersion: NETWORK_PROTOCOL_VERSION,
          minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION,
          uptimeSeconds: Math.floor(process.uptime()),
          ...(deps.handover ? { ...deps.handover.health, ready: deps.handover.health.ready && deps.accepting } : {}),
        };
        return json(response, 200, body);
      }
      case '/rooms/public':
        return publicRooms(url, request, response);
      case '/daily':
        return dailyCatalog(request, response);
      case '/daily/replay':
      case '/leaderboard/replay':
        return replay(url, request, response, url.pathname === '/daily/replay');
      case '/leaderboard':
      case '/account/leaderboard':
      case '/daily/leaderboard':
      case '/account/daily/leaderboard':
        void leaderboard(url, request, response, account, url.pathname.includes('/daily/'))
          .catch(unavailable(response, url.pathname));
        return;
      default:
        return jsonError(response, 404, 'not found');
    }
  };

  const postResource = (url: URL, request: IncomingMessage, response: ServerResponse, account: boolean): void => {
    const internalPrefix = '/internal/handover/';
    if (url.pathname.startsWith(internalPrefix)) {
      const action = url.pathname.slice(internalPrefix.length);
      if (url.search || request.method !== 'POST' || !deps.handover ||
          !['begin', 'prepare', 'release', 'complete', 'abort'].includes(action)) return jsonError(response, 404, 'not found');
      void deps.handover.handleManagement(action as HandoverAction, request, response)
        .catch(unavailable(response, url.pathname));
      return;
    }
    switch (url.pathname) {
      case '/parties':
      case '/parties/join':
      case '/parties/poll':
      case '/parties/leave':
      case '/parties/command':
        void partyRequest(url, request, response).catch(unavailable(response, url.pathname));
        return;
      case '/account/tournaments/register':
      case '/account/tournaments/unregister':
        if (!acceptsMutatingWork()) {
          response.setHeader('Cache-Control', 'private, no-store');
          return jsonError(response, 503, 'unavailable');
        }
        runAdmittedWork(() => tournamentWrite(url, request, response), unavailable(response, url.pathname));
        return;
      case '/rooms':
        return createRoom(url, request, response);
      case '/rooms/resume-status':
        void resumeStatus(request, response).catch(unavailable(response, url.pathname));
        return;
      case '/account/run-tickets':
        if (!acceptsMutatingWork()) return jsonError(response, 503, 'unavailable');
        runAdmittedWork(() => issueTicket(request, response), unavailable(response, url.pathname));
        return;
      case '/account/delete':
        if (!acceptsMutatingWork()) {
          response.setHeader('Cache-Control', 'private, no-store');
          return jsonError(response, 503, 'unavailable');
        }
        runAdmittedWork(() => deleteAccount(request, response), unavailable(response, url.pathname));
        return;
      case '/scores':
      case '/account/scores':
      case '/daily/scores':
      case '/account/daily/scores':
        if (!acceptsMutatingWork()) {
          response.setHeader('Cache-Control', 'private, no-store');
          const body = {
            accepted: false, rank: null, reason: 'busy', code: 'SCORE_SERVICE_UNAVAILABLE', retryAfterMs: 5_000,
          } satisfies ContractSubmitResult;
          (deps.diagnose ?? logScoreFailure)({ code: body.code, stage: 'handover', version: deps.version });
          return json(response, 503, body);
        }
        runAdmittedWork(() => submit(request, response, account, url.pathname.includes('/daily/')), (error: unknown) => {
          const code = error instanceof ScoreStoreUnavailable ? 'SCORE_STORE_UNAVAILABLE' : 'SCORE_SERVICE_UNAVAILABLE';
          const stage = error instanceof ScoreStoreUnavailable ? error.stage : 'request';
          log.error('httpHandlerFailed', { route: url.pathname, ...errorFields(error) });
          (deps.diagnose ?? logScoreFailure)({ code, stage, version: deps.version });
          if (response.headersSent) return;
          const body: ContractSubmitResult = {
            accepted: false, rank: null, reason: 'busy', code, retryAfterMs: 5_000,
          };
          json(response, 503, body);
        });
        return;
      default:
        return jsonError(response, 404, 'not found');
    }
  };

  return function routeRequest(request, response) {
    let url: URL;
    try {
      url = new URL(request.url ?? '/', 'http://localhost');
    } catch {
      return jsonError(response, 400, 'bad request');
    }
    if (url.pathname.startsWith('/auth/')) {
      if (deps.auth) void deps.auth.handle(request, response, url).catch(unavailable(response, '/auth/*'));
      else jsonError(response, 503, 'Account sign-in is not configured.');
      return;
    }
    cors(request, response);
    const account = url.pathname.startsWith('/account/');
    const partyRoute = url.pathname === '/parties' || url.pathname.startsWith('/parties/');
    if (account || url.pathname === '/rooms/resume-status' || partyRoute) deps.auth?.cors(request, response);
    // Party members poll every second; caching the preflight keeps that from doubling every request.
    if (partyRoute) {
      response.setHeader('Access-Control-Max-Age', '600');
      response.setHeader('Access-Control-Allow-Headers',
        `content-type,content-encoding,x-device-id,${PARTY_TOKEN_HEADER.toLowerCase()},${ACCOUNT_SESSION_HEADER.toLowerCase()}`);
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.method === 'GET') return getResource(url, request, response, account);
    if (request.method === 'POST') return postResource(url, request, response, account);
    jsonError(response, 404, 'not found');
  };
}
