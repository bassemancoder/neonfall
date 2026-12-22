import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Match, localMatchConfig, soloMatchConfig, type MatchReplayFrame } from '@neonfall/core/game';
import { TICK_MS } from '@neonfall/core/host';
import {
  DAILY_RULES_VERSION, SCORE_RULES_VERSION, dailyMatchRequest,
  type DailyChallenge, type DailyScoreSubmission, type SoloScoreSubmission,
} from '@neonfall/core/net';
import { googleOwnerId } from '../auth/session';
import { DailyChallenges } from './daily/DailyChallenges';
import { MemoryDailyScoreStore } from './daily/DailyScoreStore';
import { Leaderboard } from './Leaderboard';
import { RunTickets, ticketMatchesRun, type RunTicketClaims } from './RunTickets';
import { MemoryScoreStore } from './store/ScoreStore';
import { VerificationQueue } from './verify';

const OWNER = googleOwnerId('ticket-player');
const START = Date.parse('2026-09-15T12:00:00Z');
const SOLO = { kind: 'ordinary', gameMode: 'marathon', matchMode: 'solo', playerCount: 1 } as const;

function tickets(options: { required?: boolean; now?: () => number; key?: Uint8Array } = {}) {
  let seed = 41;
  return new RunTickets({
    key: options.key ?? randomBytes(32), now: options.now ?? (() => START), randomInt: () => seed++, required: options.required ?? false,
  });
}

function frames(seed: number, spacing: number, config = soloMatchConfig({ gameMode: 'marathon', seed, gameConfig: { softDropMultiplier: 20 } })) {
  const match = new Match(config);
  const recorded: MatchReplayFrame[] = [];
  for (let tick = 1; tick <= 1_800 && !match.finished; tick++) {
    if (tick % spacing === 0) {
      recorded.push({ tick, playerId: 'p1', actions: ['moveLeft', 'hardDrop'] });
      match.enqueue('p1', ['moveLeft', 'hardDrop']);
    }
    match.advance();
  }
  const snapshot = match.snapshot();
  return { frames: recorded, totalTicks: snapshot.tick, stats: snapshot.boards[0].stats };
}

function soloRun(seed: number, ticket?: string, spacing = 20): SoloScoreSubmission {
  const run = frames(seed, spacing);
  return {
    rulesVersion: SCORE_RULES_VERSION, playerId: OWNER, name: 'AdaLove', gameMode: 'marathon', seed, softDropMultiplier: 20,
    claim: { score: run.stats.score, lines: run.stats.lines, elapsedTicks: run.stats.elapsedTicks },
    frames: run.frames, totalTicks: run.totalTicks, ...(ticket ? { ticket } : {}),
  };
}

function leaderboard(service: RunTickets) {
  return new Leaderboard({ store: new MemoryScoreStore(), queue: new VerificationQueue(4), now: () => START, cacheMs: 0, budgetMs: 10_000, tickets: service });
}

const played = (submission: { totalTicks: number }) => Math.ceil(submission.totalTicks * TICK_MS);

describe('ranked run tickets', () => {
  it('signs a server-chosen seed that only its owner can present', () => {
    const service = tickets();
    const grant = service.issue(OWNER, SOLO)!;
    expect(grant).toMatchObject({ seed: 42, issuedAt: START });
    expect(grant.expiresAt).toBe(START + Math.ceil(216_000 * TICK_MS) + 20 * 60_000);
    const claims = service.read(grant.ticket, OWNER);
    expect(claims).toMatchObject({ ...SOLO, v: 1, seed: 42, iat: START, exp: grant.expiresAt });
    expect(Buffer.from(grant.ticket.split('.')[1]!, 'base64url').toString()).not.toContain(OWNER);
    expect(service.read(grant.ticket, googleOwnerId('someone-else'))).toBeNull();
    expect(tickets().read(grant.ticket, OWNER)).toBeNull();

    const [prefix, body, signature] = grant.ticket.split('.') as [string, string, string];
    const forged = Buffer.from(JSON.stringify({ ...service.read(grant.ticket, OWNER), seed: 7 })).toString('base64url');
    for (const tampered of [`${prefix}.${forged}.${signature}`, `${prefix}.${body}.${'A'.repeat(43)}`, `v2.${body}.${signature}`, `${prefix}.${body}`]) {
      expect(service.read(tampered, OWNER)).toBeNull();
    }
  });

  it('gives Daily tickets no seed and short modes a shorter allowance', () => {
    const service = tickets();
    const daily = service.issue(OWNER, { kind: 'daily', challengeId: 'daily:2026-09-15:ultra' })!;
    expect(daily.seed).toBeUndefined();
    expect(daily.expiresAt).toBe(START + Math.ceil(7_800 * TICK_MS) + 10 * 60_000);
    expect(service.issue(OWNER, { ...SOLO, gameMode: 'blitz' })!.expiresAt).toBe(START + Math.ceil(4_200 * TICK_MS) + 10 * 60_000);
  });

  it('limits how quickly one account can collect tickets', () => {
    let now = START;
    const service = tickets({ now: () => now });
    for (let index = 0; index < 30; index++) expect(service.issue(OWNER, SOLO)).not.toBeNull();
    expect(service.issue(OWNER, SOLO)).toBeNull();
    expect(service.issue(googleOwnerId('other'), SOLO)).not.toBeNull();
    now += 2_000;
    expect(service.issue(OWNER, SOLO)).not.toBeNull();
  });

  it('lets a ticket start one run, retried as often as needed', () => {
    const service = tickets();
    const claims = service.read(service.issue(OWNER, SOLO)!.ticket, OWNER)!;
    expect(service.claim(claims, 'run-a')).toBe(true);
    expect(service.claim(claims, 'run-a')).toBe(true);
    expect(service.claim(claims, 'run-b')).toBe(false);
  });

  it('accepts replays arriving no faster than real play and not long after it', () => {
    const service = tickets();
    const claims = service.read(service.issue(OWNER, SOLO)!.ticket, OWNER)!;
    const ticks = 3_600;
    const minimum = START + ticks * TICK_MS * 0.98 - 2_000;
    const maximum = START + ticks * TICK_MS + 20 * 60_000;
    expect(service.timely(claims, ticks, Math.ceil(minimum))).toBe(true);
    expect(service.timely(claims, ticks, Math.floor(minimum) - 1)).toBe(false);
    expect(service.timely(claims, ticks, Math.floor(maximum))).toBe(true);
    expect(service.timely(claims, ticks, Math.floor(maximum) + 1)).toBe(false);
  });

  it('matches an ordinary ticket to the exact run it started', () => {
    const service = tickets();
    const claims = service.read(service.issue(OWNER, SOLO)!.ticket, OWNER) as RunTicketClaims;
    const run = soloRun(42);
    expect(ticketMatchesRun(claims, run)).toBe(true);
    expect(ticketMatchesRun(claims, { ...run, seed: 43 })).toBe(false);
    expect(ticketMatchesRun(claims, { ...run, gameMode: 'sprint' })).toBe(false);
    expect(ticketMatchesRun(claims, {
      ...run, matchMode: 'coop', playerCount: 2, extended: false, playerOrder: [0, 1],
    })).toBe(false);
    const projectedGrant = service.issue(OWNER, { ...SOLO, blockGeometry: 'projected3d' })!;
    const projectedClaims = service.read(projectedGrant.ticket, OWNER) as RunTicketClaims;
    const projectedRun = { ...run, seed: projectedGrant.seed!, blockGeometry: 'projected3d' as const };
    expect(ticketMatchesRun(projectedClaims, projectedRun)).toBe(true);
    expect(ticketMatchesRun(projectedClaims, run)).toBe(false);
    expect(ticketMatchesRun(claims, projectedRun)).toBe(false);
  });

  describe('on ordinary uploads', () => {
    it('ranks a ticketed run received after its real length', async () => {
      const service = tickets();
      const grant = service.issue(OWNER, SOLO)!;
      const run = soloRun(grant.seed!, grant.ticket);
      expect(await leaderboard(service).submit(run, 'CA', START + played(run) + 3_000)).toEqual({ accepted: true, rank: 1 });
    });

    it('accepts unticketed runs until tickets are required', async () => {
      expect(await leaderboard(tickets()).submit(soloRun(7), 'CA')).toEqual({ accepted: true, rank: 1 });
      expect(await leaderboard(tickets({ required: true })).submit(soloRun(7), 'CA')).toEqual({
        accepted: false, rank: null, reason: 'invalid', code: 'SCORE_TICKET_REQUIRED',
      });
    });

    it('rejects a ticket for another seed, owner or ticket service', async () => {
      const service = tickets();
      const grant = service.issue(OWNER, SOLO)!;
      const invalid = { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_TICKET_INVALID' };
      const board = leaderboard(service);
      const later = START + 60_000;
      expect(await board.submit(soloRun(grant.seed! + 1, grant.ticket), 'CA', later)).toEqual(invalid);
      expect(await board.submit({ ...soloRun(grant.seed!, grant.ticket), playerId: googleOwnerId('thief') }, 'CA', later)).toEqual(invalid);
      expect(await leaderboard(tickets()).submit(soloRun(grant.seed!, grant.ticket), 'CA', later)).toEqual(invalid);
    });

    it('rejects runs uploaded faster than they could be played or long afterwards', async () => {
      const service = tickets();
      const grant = service.issue(OWNER, SOLO)!;
      const run = soloRun(grant.seed!, grant.ticket);
      const timing = { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_TICKET_TIMING' };
      expect(await leaderboard(service).submit(run, 'CA', START)).toEqual(timing);
      expect(await leaderboard(service).submit(run, 'CA', START + played(run) + 20 * 60_000 + 1)).toEqual(timing);
      expect(await leaderboard(service).submit(run, 'CA', grant.expiresAt + 1)).toEqual(timing);
    });

    it('lets one ticket rank only one run', async () => {
      const service = tickets();
      const grant = service.issue(OWNER, SOLO)!;
      const board = leaderboard(service);
      const first = soloRun(grant.seed!, grant.ticket);
      const second = soloRun(grant.seed!, grant.ticket, 25);
      const later = START + 60_000;
      expect(await board.submit(first, 'CA', later)).toEqual({ accepted: true, rank: 1 });
      expect(await board.submit(first, 'CA', later)).toEqual({ accepted: true, rank: 1 });
      expect(await board.submit(second, 'CA', later)).toEqual({ accepted: false, rank: null, reason: 'invalid', code: 'SCORE_TICKET_INVALID' });
    });
  });

  describe('on Daily uploads', () => {
    function daily(service: RunTickets, now: () => number) {
      return new DailyChallenges({
        store: new MemoryDailyScoreStore(now), queue: new VerificationQueue(4), now, randomInt: () => 41, budgetMs: 2_000, cacheMs: 0, tickets: service,
      });
    }

    function dailyRun(challenge: DailyChallenge, ticket?: string): DailyScoreSubmission {
      const run = frames(challenge.seed, 20, localMatchConfig({ ...dailyMatchRequest(challenge), gameConfig: { softDropMultiplier: 20 } }));
      return {
        rulesVersion: DAILY_RULES_VERSION, challengeId: challenge.id, softDropMultiplier: 20, rotationMode: 'srs',
        claim: { score: run.stats.score, lines: run.stats.lines, elapsedTicks: run.stats.elapsedTicks },
        frames: run.frames, totalTicks: run.totalTicks, ...(ticket ? { ticket } : {}),
      };
    }

    const principal = { ownerId: OWNER, leaderboardName: 'AdaLove' };

    it('ranks ticketed attempts and rejects missing, foreign or hurried ones', async () => {
      const now = () => START;
      const required = tickets({ required: true, now });
      const service = daily(required, now);
      const challenge = (await service.catalog()).challenges.find((candidate) => candidate.mode === 'ultra')!;
      const grant = required.issue(OWNER, { kind: 'daily', challengeId: challenge.id })!;
      const run = dailyRun(challenge, grant.ticket);
      expect(await service.submit(dailyRun(challenge), principal, 'CA')).toEqual({
        accepted: false, rank: null, reason: 'invalid', code: 'SCORE_TICKET_REQUIRED',
      });
      expect(await service.submit(run, principal, 'CA', START)).toEqual({
        accepted: false, rank: null, reason: 'invalid', code: 'SCORE_TICKET_TIMING',
      });
      const marathon = (await service.catalog()).challenges.find((candidate) => candidate.mode === 'marathon')!;
      expect(await service.submit({ ...dailyRun(marathon), ticket: grant.ticket }, principal, 'CA', START + 60_000)).toEqual({
        accepted: false, rank: null, reason: 'invalid', code: 'SCORE_TICKET_INVALID',
      });
      expect(await service.submit(run, principal, 'CA', START + played(run) + 3_000)).toEqual({ accepted: true, rank: 1 });
    });
  });
});
