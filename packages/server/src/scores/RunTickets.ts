import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { TICK_MS } from '@neonfall/core/host';
import {
  isRunTicket, isRunTicketRequest, maxTicksFor, parseDailyChallengeId,
  type DailyScoreSubmission, type RankedGameModeId, type RunTicketGrant, type RunTicketRequest, type ScoreSubmission,
} from '@neonfall/core/net';
import { RateLimiter } from '../rateLimit';

/** Covers clock skew between the issuing and receiving shards. */
const CLOCK_TOLERANCE_MS = 2_000;
const RATE_TOLERANCE = 0.02;
const USED_LIMIT = 20_000;

export type RunTicketClaims = RunTicketRequest & {
  v: 1;
  sub: string;
  seed?: number;
  iat: number;
  exp: number;
  jti: string;
};

export interface RunTicketOptions {
  key: Uint8Array;
  now: () => number;
  randomInt: (maximum: number) => number;
  /** Rejects runs without a ticket; off while older browsers may still be uploading. */
  required: boolean;
}

/** The server picks each ranked local run's seed and signs when it started. */
export class RunTickets {
  readonly required: boolean;
  private readonly options: RunTicketOptions;
  private readonly owners: RateLimiter;
  private readonly used = new Map<string, { fingerprint: string; expiresAt: number }>();

  constructor(options: RunTicketOptions) {
    this.options = options;
    this.required = options.required;
    this.owners = new RateLimiter({ capacity: 30, refillMs: 2_000, now: options.now });
  }

  /** Null when this account is asking faster than any restart loop needs. */
  issue(ownerId: string, request: RunTicketRequest): RunTicketGrant | null {
    if (!this.owners.take(ownerId)) return null;
    const issuedAt = this.options.now();
    const gameMode = gameModeOf(request);
    const expiresAt = issuedAt + Math.ceil(maxTicksFor(gameMode) * TICK_MS) + allowanceMs(gameMode);
    const seed = request.kind === 'ordinary' ? 1 + this.options.randomInt(0x7fffffff) : undefined;
    const claims: RunTicketClaims = {
      ...request, v: 1, sub: this.subject(ownerId), ...(seed === undefined ? {} : { seed }),
      iat: issuedAt, exp: expiresAt, jti: randomBytes(16).toString('base64url'),
    };
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return { ticket: `v1.${body}.${this.sign(body)}`, ...(seed === undefined ? {} : { seed }), issuedAt, expiresAt };
  }

  read(ticket: unknown, ownerId: string): RunTicketClaims | null {
    if (!isRunTicket(ticket)) return null;
    const [, body = '', signature = ''] = ticket.split('.');
    const expected = Buffer.from(this.sign(body));
    const actual = Buffer.from(signature);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    let claims: unknown;
    try { claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
    return isClaims(claims) && claims.sub === this.subject(ownerId) ? claims : null;
  }

  /** One ticket, one run: only retries of the same replay may present it again. */
  claim(claims: RunTicketClaims, fingerprint: string): boolean {
    const used = this.used.get(claims.jti);
    if (used) return used.fingerprint === fingerprint;
    if (this.used.size >= USED_LIMIT) this.sweep();
    const oldest = this.used.size >= USED_LIMIT ? this.used.keys().next().value : undefined;
    if (oldest !== undefined) this.used.delete(oldest);
    this.used.set(claims.jti, { fingerprint, expiresAt: claims.exp });
    return true;
  }

  /** Not faster than the replay could be played, nor far slower than playing it with pauses. */
  timely(claims: RunTicketClaims, replayTicks: number, receivedAt: number): boolean {
    const played = replayTicks * TICK_MS;
    return receivedAt >= claims.iat + played * (1 - RATE_TOLERANCE) - CLOCK_TOLERANCE_MS &&
      receivedAt <= Math.min(claims.exp, claims.iat + played + allowanceMs(gameModeOf(claims)));
  }

  sweep(): void {
    const now = this.options.now();
    for (const [jti, used] of this.used) if (used.expiresAt < now) this.used.delete(jti);
    this.owners.sweep();
  }

  private sign(body: string): string {
    return createHmac('sha256', this.options.key).update(`v1.${body}`).digest('base64url');
  }

  /** Claims are readable by the page, which must not learn the private owner ID. */
  private subject(ownerId: string): string {
    return createHmac('sha256', this.options.key).update(`sub:${ownerId}`).digest('base64url');
  }
}

export function ticketMatchesRun(claims: RunTicketClaims, submission: ScoreSubmission): boolean {
  return claims.kind === 'ordinary' && claims.gameMode === submission.gameMode &&
    claims.matchMode === (submission.matchMode ?? 'solo') &&
    claims.playerCount === ('playerCount' in submission ? submission.playerCount : 1) &&
    claims.extended === (submission.matchMode === 'coop' ? submission.extended : undefined) &&
    claims.powers === (submission.matchMode === 'versusWar' ? submission.powers : undefined) &&
    (claims.blockGeometry ?? 'planar') === (submission.blockGeometry ?? 'planar') &&
    claims.seed === submission.seed;
}

export function ticketMatchesDaily(claims: RunTicketClaims, submission: DailyScoreSubmission): boolean {
  return claims.kind === 'daily' && claims.challengeId === submission.challengeId;
}

/** Pauses, the countdown and upload retries all happen within this much real time. */
function allowanceMs(gameMode: RankedGameModeId): number {
  return gameMode === 'sprint' || gameMode === 'ultra' || gameMode === 'blitz' ? 10 * 60_000 : 20 * 60_000;
}

function gameModeOf(request: RunTicketRequest): RankedGameModeId {
  return request.kind === 'ordinary' ? request.gameMode : parseDailyChallengeId(request.challengeId)!.mode;
}

function isClaims(value: unknown): value is RunTicketClaims {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { v, sub, seed, iat, exp, jti, ...request } = value as Record<string, unknown>;
  if (v !== 1 || typeof sub !== 'string' || typeof jti !== 'string' || !isTime(iat) || !isTime(exp) || exp <= iat) return false;
  if (!isRunTicketRequest(request)) return false;
  return request.kind === 'ordinary'
    ? typeof seed === 'number' && Number.isInteger(seed) && seed >= 1 && seed <= 0x7fffffff
    : seed === undefined;
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
