import { describe, expect, it } from 'vitest';
import { localMatchConfig, type LocalMatchRequest } from '../game';
import { DAILY_RULES_VERSION, dailyChallengeId, dailyMatchRequest, dailyWindow, type DailyChallenge } from './dailyChallenge';
import { isRunTicket, isScoreSubmission, SCORE_RULES_VERSION } from './leaderboard';
import { isRunTicketGrant, isRunTicketRequest, runTicketRequestFor, type RunTicketRequest } from './runTicket';

const TICKET = `v1.${'a'.repeat(40)}.${'b'.repeat(43)}`;

function config(request: Partial<LocalMatchRequest>) {
  return localMatchConfig({ matchMode: 'solo', gameMode: 'marathon', seed: 7, playerCount: 1, ...request });
}

describe('run tickets', () => {
  it.each([
    { matchMode: 'coop', extended: false }, { matchMode: 'coop', extended: true },
    { matchMode: 'versus' }, { matchMode: 'versusWar', powers: false }, { matchMode: 'versusWar', powers: true },
  ] as const)('admits six-player $matchMode tickets without changing ownership or rules', (variant) => {
    const request = runTicketRequestFor(config({ ...variant, playerCount: 6 }))!;
    expect(request).toMatchObject({ playerCount: 6 });
    expect(isRunTicketRequest(request)).toBe(true);
    expect(isRunTicketRequest({ ...request, playerCount: 7 })).toBe(false);
  });

  it.each([
    [config({}), { kind: 'ordinary', gameMode: 'marathon', matchMode: 'solo', playerCount: 1 }],
    [config({ matchMode: 'coop', playerCount: 2, extended: false }), { kind: 'ordinary', gameMode: 'marathon', matchMode: 'coop', playerCount: 2, extended: false }],
    [config({ matchMode: 'coop', playerCount: 3, extended: true }), { kind: 'ordinary', gameMode: 'marathon', matchMode: 'coop', playerCount: 3, extended: true }],
    [config({ matchMode: 'versus', gameMode: 'sprint', playerCount: 2 }), { kind: 'ordinary', gameMode: 'sprint', matchMode: 'versus', playerCount: 2 }],
    [config({ matchMode: 'versusWar', gameMode: 'ultra', playerCount: 4, powers: true }), { kind: 'ordinary', gameMode: 'ultra', matchMode: 'versusWar', playerCount: 4, powers: true }],
    [config({ matchMode: 'teamWar', playerCount: 4 }), { kind: 'ordinary', gameMode: 'marathon', matchMode: 'teamWar', playerCount: 4 }],
    [config({ matchMode: 'coop', playerCount: 1 }), { kind: 'ordinary', gameMode: 'marathon', matchMode: 'solo', playerCount: 1 }],
  ])('describes every rankable local match', (match, expected) => {
    expect(runTicketRequestFor(match)).toEqual(expected);
    expect(isRunTicketRequest(expected)).toBe(true);
  });

  it('describes a Daily run by its challenge alone', () => {
    const window = dailyWindow(Date.parse('2026-09-22T12:00:00Z'));
    const challenge: DailyChallenge = { ...window, id: dailyChallengeId(window.date, 'ultra'), mode: 'ultra', seed: 99, rulesVersion: DAILY_RULES_VERSION };
    expect(runTicketRequestFor(localMatchConfig(dailyMatchRequest(challenge)))).toEqual({ kind: 'daily', challengeId: challenge.id });
  });

  it('refuses matches that could never rank', () => {
    expect(runTicketRequestFor(config({ gameMode: 'chill', chillLevel: 5 }))).toBeNull();
    expect(runTicketRequestFor(config({ matchMode: 'versus', playerCount: 2, bots: [null, { difficulty: 'normal' }] }))).toBeNull();
  });

  it.each<unknown>([
    { kind: 'ordinary', gameMode: 'marathon', matchMode: 'solo', playerCount: 2 },
    { kind: 'ordinary', gameMode: 'marathon', matchMode: 'coop', playerCount: 2 },
    { kind: 'ordinary', gameMode: 'marathon', matchMode: 'versus', playerCount: 2, extended: false },
    { kind: 'ordinary', gameMode: 'marathon', matchMode: 'versusWar', playerCount: 2 },
    { kind: 'ordinary', gameMode: 'marathon', matchMode: 'teamWar', playerCount: 3 },
    { kind: 'ordinary', gameMode: 'sprint', matchMode: 'teamWar', playerCount: 4 },
    { kind: 'ordinary', gameMode: 'chill', matchMode: 'solo', playerCount: 1 },
    { kind: 'daily', challengeId: 'daily:2026-02-30:ultra' },
    { kind: 'other' }, null, [], 'marathon',
  ])('rejects the malformed request %j', (request) => {
    expect(isRunTicketRequest(request)).toBe(false);
  });

  it('strips undeclared fields from ticket requests', () => {
    const ordinary = { kind: 'ordinary', gameMode: 'marathon', matchMode: 'solo', playerCount: 1, seed: 4 };
    expect(isRunTicketRequest(ordinary)).toBe(true);
    expect(ordinary).not.toHaveProperty('seed');
    const daily = { kind: 'daily', challengeId: dailyChallengeId('2026-09-22', 'ultra'), gameMode: 'ultra' };
    expect(isRunTicketRequest(daily)).toBe(true);
    expect(daily).not.toHaveProperty('gameMode');
  });

  it('accepts only grants shaped for their request', () => {
    const ordinary: RunTicketRequest = { kind: 'ordinary', gameMode: 'marathon', matchMode: 'solo', playerCount: 1 };
    const daily: RunTicketRequest = { kind: 'daily', challengeId: dailyChallengeId('2026-09-22', 'ultra') };
    const grant = { ticket: TICKET, seed: 12, issuedAt: 1_000, expiresAt: 2_000 };
    expect(isRunTicketGrant(grant, ordinary)).toBe(true);
    expect(isRunTicketGrant(grant, daily)).toBe(false);
    expect(isRunTicketGrant({ ticket: TICKET, issuedAt: 1_000, expiresAt: 2_000 }, daily)).toBe(true);
    for (const invalid of [
      { ...grant, seed: 0 }, { ...grant, seed: 0x80000000 }, { ...grant, expiresAt: 1_000 },
      { ...grant, ticket: 'v2.abc.def' },
    ]) expect(isRunTicketGrant(invalid, ordinary)).toBe(false);
    const withExtra = { ...grant, extra: true };
    expect(isRunTicketGrant(withExtra, ordinary)).toBe(true);
    expect(withExtra).not.toHaveProperty('extra');
  });

  it('checks the ticket format carried by uploads', () => {
    expect(isRunTicket(TICKET)).toBe(true);
    for (const invalid of [`v2.${'a'.repeat(40)}.${'b'.repeat(43)}`, `v1.${'a'.repeat(40)}.${'b'.repeat(42)}`, `v1..${'b'.repeat(43)}`,
      `v1.${'a'.repeat(2_000)}.${'b'.repeat(43)}`, `v1.a+b.${'b'.repeat(43)}`, 7]) expect(isRunTicket(invalid)).toBe(false);
    const submission = {
      rulesVersion: SCORE_RULES_VERSION, playerId: 'acct:owner', name: 'Ada', gameMode: 'marathon', seed: 3,
      softDropMultiplier: 20, claim: { score: 1, lines: 0, elapsedTicks: 60 }, frames: [], totalTicks: 60,
    };
    expect(isScoreSubmission({ ...submission, ticket: TICKET })).toBe(true);
    expect(isScoreSubmission({ ...submission, ticket: 'forged' })).toBe(false);
  });
});
