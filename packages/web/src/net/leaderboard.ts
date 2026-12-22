import { EXTENDED_BOARD, STANDARD_BOARD } from '@neonfall/core/engine/constants';
import type { GameModeId } from '@neonfall/core/engine/modes';
import { SOFT_DROP_MULTIPLIER } from '@neonfall/core/engine/timing';
import { LOCAL_PLAYER_ID, type MatchReplay } from '@neonfall/core/game';
import {
  ACCOUNT_SESSION_HEADER,
  isRankedGameModeId,
  leaderboardSupportsMode,
  isAccountScoreSubmission,
  isRunTicketGrant,
  isSubmitResult,
  isRetryableScoreCode,
  SCORE_MAX_ATTEMPTS,
  scoreFailureCode,
  scoreRetryDelay,
  scoreRulesVersionFor,
  scoreScopeFor,
  type LeaderboardPage,
  type ControlType,
  type LeaderboardScope,
  type ScoreClaim,
  type ScoreFailureCode,
  type AccountScoreSubmission,
  type RunTicketGrant,
  type RunTicketRequest,
  type ScoreSubmissionOutcome,
  type ScoreSubmissionStatus,
  type ScoreVerificationPending,
  type SubmitResult,
} from '@neonfall/core/net';
import { validateAccountDeleted, validateLeaderboardPage, validateRunTicketGrant, validateSubmitResult } from '@neonfall/contract/validators';
import { loadShards, preferredShards, readyShardEndpoints, type Shard } from './shards';
import { backendRequest, onlinePermission, requireOnline, type NetworkPermission } from './connectivity';
import { AccountRequired, type AccountIdentity } from './account';

/** Nothing here may keep a player waiting, so every call gives up on its own. */
const TIMEOUT_MS = 8000;

/** Upload progress, including the browser-only wait while a shard verifies in the background. */
export type ScoreUploadProgress = ScoreSubmissionStatus | { state: 'verifying'; attempt?: number };

/** At the shard's 1.5 s pace this outlasts a full verification queue of 60 s replays. */
export const MAX_VERIFICATION_POLLS = 240;
const VERIFICATION_POLL_FAILURES = 4;
const VERIFICATION_PATH = '/account/scores/verification';

/** The shard no longer knows the job, for example after a restart; the same run is resubmitted. */
class VerificationLost extends Error {
  constructor() {
    super('Score verification job was lost');
    this.name = 'VerificationLost';
  }
}

/** How long a ranked start waits for the server before offering an unranked game. */
export const RUN_TICKET_TIMEOUT_MS = 5_000;

/** Just enough of a fetch response to be faked in tests. */
interface BoardResponse {
  ok: boolean;
  status: number;
  headers?: Pick<Headers, 'get'>;
  json: () => Promise<unknown>;
}

export type BoardRequest = (url: string, init?: RequestInit) => Promise<BoardResponse>;

export interface BoardOptions {
  shards?: readonly Shard[];
  request?: BoardRequest;
  random?: () => number;
  playerId?: string;
  account?: AccountIdentity;
  signal?: AbortSignal;
}

function defaultRequest(url: string, init?: RequestInit): Promise<BoardResponse> {
  return fetch(url, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  }) as Promise<BoardResponse>;
}

async function shardsToTry(options: BoardOptions, permission: NetworkPermission): Promise<Shard[]> {
  const shards = options.shards ?? (await loadShards(permission));
  requireOnline(permission);
  return preferredShards(shards, permission, options.random);
}

/**
 * The boards are shared, so any shard can answer. Returns null rather than throwing when
 * none of them can be reached: an offline player still gets to play.
 */
export async function fetchLeaderboard(
  gameMode: GameModeId,
  scope: LeaderboardScope,
  options: BoardOptions = {},
): Promise<LeaderboardPage | null> {
  if (!leaderboardSupportsMode(scope, gameMode)) return null;
  return fetchScoreResource(`/leaderboard?mode=${gameMode}&scope=${scope}`, (value): value is LeaderboardPage => {
    if (!validateLeaderboardPage(value)) return false;
    return value.gameMode === gameMode && value.scope === scope &&
      value.entries.every((entry) => entry.replayId === undefined || entry.rank === 1);
  }, options);
}

export async function fetchScoreResource<Value>(
  path: string,
  validate: (value: unknown) => value is Value,
  options: BoardOptions = {},
): Promise<Value | null> {
  const request = options.request ?? defaultRequest;
  const permission = onlinePermission();
  const account = options.account;
  if (!permission || options.signal?.aborted) return null;
  let shards: Shard[];
  try { shards = await shardsToTry(options, permission); } catch { return null; }

  for (const shard of shards) {
    if (permission.signal.aborted || options.signal?.aborted) return null;
    try {
      account?.require();
      const response = await backendRequest(permission, (signal) => request(
        `${shard.url}${account ? '/account' : ''}${path}`,
        {
          cache: 'no-store',
          signal: AbortSignal.any([signal, ...(account ? [account.signal] : []), ...(options.signal ? [options.signal] : [])]),
          ...(account ? { credentials: 'include', headers: { [ACCOUNT_SESSION_HEADER]: account.sessionId } } :
            { credentials: 'omit', ...(options.playerId ? { headers: { 'x-device-id': options.playerId } } : {}) }),
        },
      ));
      if (account && [401, 403, 404].includes(response.status)) return null;
      if (!response.ok) continue;

      const body: unknown = await response.json();
      requireOnline(permission);
      account?.require();
      if (options.signal?.aborted) return null;
      if (validate(body)) return body;
    } catch {
      if (account?.signal.aborted || (account && account.expiresAt <= Date.now())) return null;
      continue;
    }
  }

  return null;
}

export interface RunTicketOptions extends Pick<BoardOptions, 'shards' | 'request' | 'random'> {
  account: AccountIdentity;
  permission: NetworkPermission;
  signal?: AbortSignal;
}

/** Null when no shard could start a ranked run in time; the caller decides what happens next. */
export async function requestRunTicket(ticketRequest: RunTicketRequest, options: RunTicketOptions): Promise<RunTicketGrant | null> {
  const { account, permission } = options;
  const request = options.request ?? defaultRequest;
  // A sleeping shard wakes within its own bounded wait first (WAKE_LIMIT_MS), so the ticket's
  // budget measures only the ticket request, not a cold start. Giving up the start still stops it.
  if (!options.shards) {
    const stop = AbortSignal.any([permission.signal, account.signal, ...(options.signal ? [options.signal] : [])]);
    const stopped = new Promise<false>((resolve) => {
      if (stop.aborted) resolve(false);
      else stop.addEventListener('abort', () => resolve(false), { once: true });
    });
    try {
      if (!await Promise.race([loadShards(permission).then(() => true), stopped])) return null;
    } catch { return null; }
  }
  const signal = AbortSignal.any([
    permission.signal, account.signal, AbortSignal.timeout(RUN_TICKET_TIMEOUT_MS), ...(options.signal ? [options.signal] : []),
  ]);
  try {
    account.require();
    // The shard map has a longer deadline of its own, which must not extend this wait.
    const expired = new Promise<null>((resolve) => {
      if (signal.aborted) resolve(null);
      else signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    for (const shard of (await Promise.race([shardsToTry(options, permission), expired])) ?? []) {
      if (signal.aborted) return null;
      try {
        const response = await backendRequest(permission, (requestSignal) => request(`${shard.url}/account/run-tickets`, {
          method: 'POST', cache: 'no-store', credentials: 'include', signal: AbortSignal.any([signal, requestSignal]),
          headers: { 'content-type': 'application/json', [ACCOUNT_SESSION_HEADER]: account.sessionId },
          body: JSON.stringify(ticketRequest),
        }));
        if (!response.ok) {
          if ([400, 401, 403, 409].includes(response.status)) return null;
          continue;
        }
        const body: unknown = await response.json();
        if (validateRunTicketGrant(body) && isRunTicketGrant(body, ticketRequest)) return body;
      } catch {
        if (signal.aborted) return null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export type AccountDeletion =
  | { state: 'deleted'; scores: number; daily: number }
  | { state: 'signedOut' }
  | { state: 'registered' }
  | { state: 'rateLimited'; retryAfterMs: number }
  | { state: 'unavailable' }
  | { state: 'cancelled' };

export interface DeleteAccountOptions extends Pick<BoardOptions, 'shards' | 'request' | 'random'> {
  account: AccountIdentity;
  permission: NetworkPermission;
  signal?: AbortSignal;
}

/**
 * Deletes the signed-in account: its scores, tournament rating and gamer tag. Deleting twice is
 * harmless, so a network failure simply moves on to the next shard.
 */
export async function deleteAccount(options: DeleteAccountOptions): Promise<AccountDeletion> {
  const { account, permission } = options;
  const request = options.request ?? defaultRequest;
  const signal = AbortSignal.any([permission.signal, account.signal, ...(options.signal ? [options.signal] : [])]);
  if (signal.aborted) return { state: 'cancelled' };
  try { account.require(); } catch { return { state: 'signedOut' }; }
  let shards: Shard[];
  try { shards = await shardsToTry(options, permission); } catch { return signal.aborted ? { state: 'cancelled' } : { state: 'unavailable' }; }
  for (const shard of shards) {
    if (signal.aborted) return { state: 'cancelled' };
    try {
      const response = await backendRequest(permission, (requestSignal) => request(`${shard.url}/account/delete`, {
        method: 'POST', cache: 'no-store', credentials: 'include', signal: AbortSignal.any([signal, requestSignal]),
        headers: { [ACCOUNT_SESSION_HEADER]: account.sessionId },
      }));
      if (response.status === 401) return { state: 'signedOut' };
      if (response.status === 409) return { state: 'registered' };
      if (response.status === 429) {
        const seconds = Number(response.headers?.get('retry-after'));
        return { state: 'rateLimited', retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 30_000 };
      }
      if (response.status === 403) return { state: 'unavailable' };
      if (!response.ok) continue;
      const body: unknown = await response.json();
      return validateAccountDeleted(body) ? { state: 'deleted', ...body.deleted } : { state: 'unavailable' };
    } catch {
      if (signal.aborted) return { state: 'cancelled' };
    }
  }
  return { state: 'unavailable' };
}

/** Browsers that lack CompressionStream simply send the run as it is. */
async function compress(body: string): Promise<{ payload: BodyInit; gzipped: boolean }> {
  if (typeof CompressionStream === 'undefined') return { payload: body, gzipped: false };

  try {
    const stream = new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'));
    return { payload: await new Response(stream).blob(), gzipped: true };
  } catch {
    return { payload: body, gzipped: false };
  }
}

export interface SubmitOptions extends Omit<BoardOptions, 'playerId'> {
  controlType?: ControlType;
  permission?: NetworkPermission;
  claim: ScoreClaim;
  replay: MatchReplay;
  ticket?: string;
  signal?: AbortSignal;
  onProgress?: (status: ScoreUploadProgress) => void;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

function waitForRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, milliseconds);
    const cancel = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
  });
}

function httpFailure(status: number): ScoreFailureCode {
  if (status === 401) return 'SCORE_AUTH_REQUIRED';
  if (status === 429) return 'SCORE_RATE_LIMITED';
  if (status === 408 || status === 504) return 'SCORE_REQUEST_TIMEOUT';
  if ([500, 502, 503].includes(status)) return 'SCORE_SERVICE_UNAVAILABLE';
  if (status === 403) return 'SCORE_FORBIDDEN';
  if (status === 413) return 'SCORE_PAYLOAD_TOO_LARGE';
  if (status === 415) return 'SCORE_BAD_CONTENT_TYPE';
  if (status === 400) return 'SCORE_PAYLOAD_INVALID';
  return status >= 200 && status < 300 ? 'SCORE_RESPONSE_INVALID' : 'SCORE_HTTP_REJECTED';
}

/**
 * Offers a finished run to the boards. Never rejects and never blocks anything: a run
 * that cannot be submitted is simply a run that stays on the device.
 */
export async function submitScore(
  options: SubmitOptions,
): Promise<ScoreSubmissionOutcome> {
  const permission = options.permission ?? onlinePermission();
  const account = options.account;
  if (!permission || permission.signal.aborted || options.signal?.aborted || account?.signal.aborted) return { state: 'cancelled' };
  const authRequired: ScoreSubmissionOutcome = {
    state: 'result', result: { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_AUTH_REQUIRED' },
  };
  if (!account) return authRequired;
  try { account.require(); } catch { return authRequired; }
  const invalid: ScoreSubmissionOutcome = {
    state: 'result', result: { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID' },
  };
  const config = options.replay.config;
  const scope = scoreScopeFor(config);
  if (scope === null || !isRankedGameModeId(config.gameMode)) return { state: 'result', result: { accepted: false, rank: null, reason: 'ineligible' } };
  const board = config.boards[0];
  const players = config.boards.flatMap((candidate) => candidate.players);
  const player = players.find((pilot) => pilot.id === LOCAL_PLAYER_ID)!;
  const softDropMultiplier = player.config?.softDropMultiplier ?? SOFT_DROP_MULTIPLIER;
  const rotationMode = player.config?.rotationMode ?? 'srs';
  if (players.some((pilot) =>
    (pilot.config?.softDropMultiplier ?? SOFT_DROP_MULTIPLIER) !== softDropMultiplier ||
    (pilot.config?.rotationMode ?? 'srs') !== rotationMode,
  )) return invalid;
  const dimensions = board.dimensions ?? STANDARD_BOARD;
  const extended = dimensions.width === EXTENDED_BOARD.width;
  for (const candidate of config.boards) {
    const actual = candidate.dimensions ?? STANDARD_BOARD;
    const expected = scope === 'coopWide' ? EXTENDED_BOARD : STANDARD_BOARD;
    const clearDelayTicks = config.matchMode === 'coop' || config.matchMode === 'teamWar' ? 0 : undefined;
    if (Object.keys(expected).some((key) => actual[key as keyof typeof actual] !== expected[key as keyof typeof expected]) ||
      !!candidate.powers !== (scope === 'powers') || candidate.clearDelayTicks !== clearDelayTicks) return invalid;
  }

  const common = {
    rulesVersion: scoreRulesVersionFor(config.gameMode, scope, config.blockGeometry),
    controlType: options.controlType ?? 'unknown',
    blockGeometry: config.blockGeometry ?? 'planar',
    gameMode: config.gameMode,
    seed: config.seed,
    softDropMultiplier,
    rotationMode,
    claim: options.claim,
    frames: options.replay.frames,
    totalTicks: options.replay.totalTicks,
    ...(options.ticket ? { ticket: options.ticket } : {}),
  };
  const multiplayer = { ...common, playerCount: players.length, playerOrder: players.map((pilot) => pilot.seat) };
  let submission: AccountScoreSubmission;
  switch (config.matchMode) {
    case 'coop': submission = { ...multiplayer, matchMode: 'coop', extended }; break;
    case 'versus': submission = { ...multiplayer, matchMode: 'versus' }; break;
    case 'versusWar': submission = { ...multiplayer, matchMode: 'versusWar', powers: scope === 'powers' }; break;
    case 'teamWar': submission = { ...multiplayer, matchMode: 'teamWar' }; break;
    case 'solo': submission = common; break;
  }
  if (!isAccountScoreSubmission(submission)) return invalid;
  return postAccountScore(options, submission, '/account/scores', isSubmitResult);
}

export async function postAccountScore(
  options: Omit<SubmitOptions, 'claim' | 'replay'>,
  submission: unknown,
  path: '/account/scores' | '/account/daily/scores',
  validate: (value: unknown) => value is SubmitResult,
): Promise<ScoreSubmissionOutcome> {
  const request = options.request ?? defaultRequest;
  const permission = options.permission ?? onlinePermission();
  const account = options.account;
  if (!permission || permission.signal.aborted || options.signal?.aborted || account?.signal.aborted) return { state: 'cancelled' };
  const authRequired: ScoreSubmissionOutcome = {
    state: 'result', result: { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_AUTH_REQUIRED' },
  };
  if (!account) return authRequired;
  try { account.require(); } catch { return authRequired; }
  const signal = AbortSignal.any([permission.signal, account.signal, ...(options.signal ? [options.signal] : [])]);
  const { payload, gzipped } = await compress(JSON.stringify(submission));
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (gzipped) headers['content-encoding'] = 'gzip';
  headers[ACCOUNT_SESSION_HEADER] = account.sessionId;
  // A long replay is verified in the background; the shard answers 202 and this upload polls it.
  headers.prefer = 'respond-async';

  const validateResponse = (value: unknown): value is SubmitResult => validateSubmitResult(value) && validate(value);
  return new AccountScoreUpload({ options, request, permission, account, signal, payload, headers, path,
    validate: validateResponse }).send();
}

interface AccountScoreRequest {
  options: Omit<SubmitOptions, 'claim' | 'replay'>;
  request: BoardRequest;
  permission: NetworkPermission;
  account: AccountIdentity;
  signal: AbortSignal;
  payload: BodyInit;
  headers: Record<string, string>;
  path: '/account/scores' | '/account/daily/scores';
  validate: (value: unknown) => value is SubmitResult;
}

interface ScoreAttempt {
  outcome: ScoreSubmissionOutcome;
  retry?: { code: ScoreFailureCode; afterMs: number };
}

class AccountScoreUpload {
  private readonly context: AccountScoreRequest;
  private shards: Shard[] | undefined;
  private shardIndex = 0;
  private uncertain = false;

  constructor(context: AccountScoreRequest) {
    this.context = context;
  }

  async send(): Promise<ScoreSubmissionOutcome> {
    const { options, signal } = this.context;
    for (let attempt = 1; attempt <= SCORE_MAX_ATTEMPTS; attempt++) {
      if (signal.aborted) return { state: 'cancelled' };
      options.onProgress?.({ state: 'submitting', attempt });
      const { outcome, retry } = await this.sendAttempt(attempt);
      if (!retry) return outcome;
      const delay = scoreRetryDelay(attempt, (options.random ?? Math.random)(), retry.afterMs);
      if (delay === null) return outcome;
      options.onProgress?.({ state: 'submitting', attempt: attempt + 1, retryInMs: delay, code: retry.code });
      try {
        await (options.wait ?? waitForRetry)(delay, signal);
      } catch {
        return signal.aborted ? { state: 'cancelled' } : outcome;
      }
    }
    return { state: 'unknown', code: 'SCORE_NETWORK', attempt: SCORE_MAX_ATTEMPTS };
  }

  private async sendAttempt(attempt: number): Promise<ScoreAttempt> {
    const { options, permission, account, signal, validate } = this.context;
    let afterMs = 0;
    try {
      account.require();
      this.shards ??= await shardsToTry(options, permission);
      if (signal.aborted) return { outcome: { state: 'cancelled' } };
      if (this.shards.length === 0) throw new Error('No score service available');
      const shard = this.shards[this.shardIndex % this.shards.length];
      // A retry asks which of the shard's apps is active, so a deployment's drained app cannot hold the run.
      const target = attempt > 1 ? await this.activeUrl(shard) : shard.url;
      const { response, body } = await this.request(target);
      requireOnline(permission);
      account.require();
      if (signal.aborted) return { outcome: { state: 'cancelled' } };
      let result = parseScoreResponse(response, body, validate);
      if (result.verification) {
        options.onProgress?.({ state: 'verifying', attempt });
        result = await this.awaitVerification(target, result.verification);
        requireOnline(permission);
        account.require();
        if (signal.aborted) return { outcome: { state: 'cancelled' } };
      }
      const code = scoreFailureCode(result);
      if (!code || !isRetryableScoreCode(code)) return { outcome: { state: 'result', result, attempt } };
      afterMs = result.retryAfterMs ?? (code === 'SCORE_RATE_LIMITED' ? 20_000 : 0);
      afterMs = scoreResponseCooldown(response, afterMs);
      const rejectedBeforeSaving = ['SCORE_QUEUE_BUSY', 'SCORE_RATE_LIMITED'].includes(code);
      if (rejectedBeforeSaving && !this.uncertain) this.shardIndex++;
      else this.uncertain = true;
      return {
        outcome: this.uncertain ? { state: 'unknown', code, attempt } : { state: 'result', result, attempt },
        retry: { code, afterMs },
      };
    } catch (error) {
      if (signal.aborted) return { outcome: { state: 'cancelled' } };
      if (error instanceof AccountRequired) return { outcome: { state: 'result', attempt,
        result: { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_AUTH_REQUIRED' } } };
      const code = error instanceof VerificationLost ? 'SCORE_SERVICE_UNAVAILABLE'
        : error instanceof Error && error.name === 'TimeoutError' ? 'SCORE_REQUEST_TIMEOUT' : 'SCORE_NETWORK';
      this.uncertain = true;
      return { outcome: { state: 'unknown', code, attempt }, retry: { code, afterMs } };
    }
  }

  /**
   * Polls the app that accepted the upload. Read failures are tolerated a few times in a row;
   * a forgotten job or persistent failure throws, and the caller resubmits to the same shard.
   */
  private async awaitVerification(target: string, pending: ScoreVerificationPending): Promise<SubmitResult> {
    const { options, signal, validate } = this.context;
    let next = pending;
    let failures = 0;
    for (let poll = 0; poll < MAX_VERIFICATION_POLLS; poll++) {
      await (options.wait ?? waitForRetry)(Math.min(10_000, Math.max(250, next.pollAfterMs)), signal);
      let read: { response: BoardResponse; body: unknown };
      try {
        read = await this.readVerification(target, next.id);
      } catch (error) {
        if (signal.aborted || error instanceof AccountRequired || ++failures >= VERIFICATION_POLL_FAILURES) throw error;
        continue;
      }
      const { response, body } = read;
      if (response.status === 404) throw new VerificationLost();
      if (response.status === 401) return { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_AUTH_REQUIRED' };
      if (!response.ok || !validate(body)) {
        if (++failures >= VERIFICATION_POLL_FAILURES) throw new VerificationLost();
        continue;
      }
      failures = 0;
      if (!body.verification) return body;
      next = body.verification;
    }
    throw new VerificationLost();
  }

  /** Both apps of a shard share its store, so saved-run reconciliation still guards a retry sent to the sibling. */
  private async activeUrl(shard: Shard): Promise<string> {
    const { request, permission, signal } = this.context;
    const ready = await readyShardEndpoints(shard, { permission, signal, request });
    return ready[0]?.url ?? shard.url;
  }

  private readVerification(target: string, id: string): Promise<{ response: BoardResponse; body: unknown }> {
    const { request, permission, account, signal } = this.context;
    return backendRequest(permission, async (requestSignal) => {
      const combined = AbortSignal.any([signal, requestSignal]);
      account.require();
      const response = await request(`${target}${VERIFICATION_PATH}?id=${encodeURIComponent(id)}`, {
        method: 'GET', signal: combined, headers: { [ACCOUNT_SESSION_HEADER]: account.sessionId }, credentials: 'include',
      });
      const body: unknown = await response.json().catch(() => null);
      combined.throwIfAborted();
      return { response, body };
    });
  }

  private request(target: string): Promise<{ response: BoardResponse; body: unknown }> {
    const { request, permission, account, signal, payload, headers, path } = this.context;
    return backendRequest(permission, async (requestSignal) => {
      const combined = AbortSignal.any([signal, requestSignal]);
      account.require();
      const response = await request(`${target}${path}`, {
        method: 'POST', signal: combined, headers, body: payload, credentials: 'include',
      });
      const body: unknown = await response.json().catch(() => null);
      combined.throwIfAborted();
      return { response, body };
    });
  }
}

function parseScoreResponse(
  response: BoardResponse,
  body: unknown,
  validate: (value: unknown) => value is SubmitResult,
): SubmitResult {
  if (validate(body) && (response.ok || !body.accepted)) {
    return !body.code && body.reason === 'busy' && response.status >= 500
      ? { ...body, code: 'SCORE_SERVICE_UNAVAILABLE' } : body;
  }
  return {
    accepted: false, rank: null,
    reason: response.status === 429 ? 'tooManyRequests' : 'invalid',
    code: httpFailure(response.status),
  };
}

function scoreResponseCooldown(response: BoardResponse, retryAfterMs: number): number {
  const retryAfter = response.headers?.get('retry-after');
  if (retryAfter) {
    const delay = Number.isFinite(Number(retryAfter))
      ? Number(retryAfter) * 1_000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(delay)) retryAfterMs = Math.max(retryAfterMs, delay);
  }
  return retryAfterMs;
}
