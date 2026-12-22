import { afterEach, describe, expect, it } from 'vitest';
import { localMatchConfig, type LocalMatchRequest } from '@neonfall/core/game';
import { DAILY_RULES_VERSION, dailyMatchRequest, dailyWindow, type DailyChallenge } from '@neonfall/core/net';
import { AccountIdentity } from '@/net/account';
import { getConnectivity, setConnectivity } from '@/net/connectivity';
import type { ScoreRun } from './useScoreSubmission';
import { hostedLeaderboardEligibility, leaderboardEligibility, resultLeaderboardEligibility, runLeaderboardEligibility } from './leaderboardEligibility';

const account = { online: true, signedIn: true };
const request: LocalMatchRequest = { gameMode: 'marathon', matchMode: 'solo', playerCount: 1, seed: 42 };

describe('leaderboard eligibility indicators', () => {
  afterEach(() => setConnectivity('offline', ''));

  it.each([false, true].flatMap((online) => [false, true].map((signedIn) => ({ online, signedIn }))))(
    'applies ordinary Architect eligibility for Online=$online signedIn=$signedIn',
    (identity) => {
      const config = localMatchConfig({ ...request, gameMode: 'architect' });
      const expected = leaderboardEligibility(localMatchConfig(request), identity);
      expect(leaderboardEligibility(config, identity)).toEqual(expected);
      const run: ScoreRun = {
        id: 1, eligible: false, ranked: false, permission: null, account: null, purpose: { kind: 'ordinary' },
      };
      const paused = runLeaderboardEligibility(config, run);
      expect(paused?.eligible).toBe(false);
      expect(resultLeaderboardEligibility(paused, { state: 'idle' })?.eligible).toBe(false);
    },
  );

  it('keeps guest and Offline starts frozen and downgrades a revoked captured account', () => {
    const config = localMatchConfig(request);
    const offline: ScoreRun = { id: 1, eligible: true, ranked: false, permission: null, account: null, purpose: { kind: 'ordinary' } };
    setConnectivity('online', 'PlayerOne');
    const permission = getConnectivity();
    const guest: ScoreRun = { ...offline, permission };
    const identity = new AccountIdentity({ sessionId: 'indicator-session-123', expiresAt: Date.now() + 60_000, leaderboardName: 'Alex M.' }, permission);
    const ranked: ScoreRun = { ...guest, ranked: true, account: identity };
    expect(runLeaderboardEligibility(config, offline)?.eligible).toBe(false);
    expect(runLeaderboardEligibility(config, guest)?.eligible).toBe(false);
    expect(runLeaderboardEligibility(config, ranked)?.eligible).toBe(true);
    identity.revoke();
    expect(runLeaderboardEligibility(config, ranked)?.eligible).toBe(false);
    setConnectivity('offline', '');
    setConnectivity('online', 'PlayerOne');
    expect(runLeaderboardEligibility(config, ranked)?.eligible).toBe(false);
    expect(runLeaderboardEligibility(config, null)).toBeNull();
  });

  it('explains an unranked game chosen after the ranked start could not be reached', () => {
    const config = localMatchConfig(request);
    setConnectivity('online', 'PlayerOne');
    const permission = getConnectivity();
    const identity = new AccountIdentity({ sessionId: 'ticketless-session-12', expiresAt: Date.now() + 60_000, leaderboardName: 'Alex M.' }, permission);
    const run: ScoreRun = {
      id: 1, eligible: true, ranked: false, startUnavailable: true, permission, account: identity, purpose: { kind: 'ordinary' },
    };
    const reason = 'Unranked: the leaderboard server could not be reached when this game started.';
    expect(runLeaderboardEligibility(config, run)).toEqual({ eligible: false, description: reason });
    expect(resultLeaderboardEligibility(null, { state: 'noTicket' })).toEqual({ eligible: false, description: reason });
  });

  it.each(['marathon', 'sprint', 'ultra', 'blitz', 'cosmic', 'architect'] as const)('uses canonical human-only competitive eligibility in %s', (gameMode) => {
    for (const matchMode of ['solo', 'coop', 'versus', 'versusWar'] as const) {
      for (const extended of [false, true]) {
        const config = localMatchConfig({ ...request, gameMode, matchMode, playerCount: matchMode === 'solo' ? 1 : 3,
          extended: gameMode === 'architect' ? extended && matchMode === 'coop' : extended,
          powers: matchMode === 'versusWar' && extended, playerOrder: [2, 0, 1] });
        const view = leaderboardEligibility(config, account);
        expect(view.eligible).toBe(true);
        if (matchMode === 'versus' || matchMode === 'versusWar') expect(view.description).toContain("P1's result");
        if (matchMode === 'coop') expect(view.description).toContain('team result');
      }
    }
  });

  it('normalizes one-player setups before looking at hidden bot and match settings', () => {
    const config = localMatchConfig({ ...request, matchMode: 'versusWar', powers: true, bots: [{ difficulty: 'ace' }] });
    expect(config.matchMode).toBe('solo');
    expect(leaderboardEligibility(config, account).eligible).toBe(true);
  });

  it('ranks a solo Marathon whatever seed it resolved to', () => {
    expect(leaderboardEligibility(localMatchConfig({ ...request, seed: 2147483647 }), account).eligible).toBe(true);
  });

  it.each(['marathon', 'cosmic', 'architect'] as const)('ranks the P1 team in %s Team War but not unsupported objectives', (gameMode) => {
    const config = localMatchConfig({ ...request, gameMode, matchMode: 'teamWar', playerCount: 4, playerOrder: [2, 3, 0, 1] });
    expect(leaderboardEligibility(config, account)).toMatchObject({ eligible: true, description: expect.stringContaining("P1's team result") });
    for (const gameMode of ['sprint', 'ultra', 'blitz'] as const) {
      expect(leaderboardEligibility({ ...config, gameMode }, account).eligible).toBe(false);
    }
  });

  it('excludes Practice, Chill and CPU games even for accounts', () => {
    for (const config of [
      localMatchConfig({ ...request, gameMode: 'chill', chillLevel: 5 }),
      localMatchConfig({ ...request, gameMode: 'chill', chillLevel: 5, matchMode: 'coop', playerCount: 2 }),
      localMatchConfig({ ...request, matchMode: 'versusWar', playerCount: 2, bots: [null, { difficulty: 'normal' }] }),
      localMatchConfig({ ...request, matchMode: 'teamWar', playerCount: 4, bots: [null, null, null, { difficulty: 'normal' }] }),
      localMatchConfig({ ...request, matchMode: 'coop', playerCount: 2, bots: [null, { difficulty: 'normal' }] }),
    ]) expect(leaderboardEligibility(config, account).eligible).toBe(false);
  });

  it.each(['cosmic', 'architect'] as const)('requires the ordinary account and Online lease for %s while excluding CPUs', (gameMode) => {
    const config = localMatchConfig({ ...request, gameMode });
    expect(leaderboardEligibility(config, account).eligible).toBe(true);
    expect(leaderboardEligibility(config, { ...account, signedIn: false }).eligible).toBe(false);
    expect(leaderboardEligibility(config, { ...account, online: false }).eligible).toBe(false);
    expect(leaderboardEligibility(config, { ...account, revoked: true }).eligible).toBe(false);
    const assisted = localMatchConfig({ ...request, gameMode, matchMode: 'teamWar', playerCount: 4,
      bots: [null, null, null, { difficulty: 'normal' }] });
    expect(leaderboardEligibility(assisted, account).eligible).toBe(false);
  });

  it('requires account and Online permission and never restores revoked run eligibility', () => {
    const config = localMatchConfig(request);
    expect(leaderboardEligibility(config, { ...account, signedIn: false }).description).toContain('sign in');
    expect(leaderboardEligibility(config, { ...account, online: false }).description).toContain('Online mode');
    expect(leaderboardEligibility(config, { ...account, revoked: true }).eligible).toBe(false);
  });

  it('keeps Daily separate from ordinary scope and respects its closed attempt', () => {
    const challenge: DailyChallenge = { id: 'daily:2026-09-18:ultra', mode: 'ultra', seed: 42,
      ...dailyWindow(Date.parse('2026-09-18T12:00:00Z')), rulesVersion: DAILY_RULES_VERSION };
    const config = localMatchConfig(dailyMatchRequest(challenge));
    expect(leaderboardEligibility(config, account).eligible).toBe(false);
    expect(leaderboardEligibility(config, { ...account, daily: true }).eligible).toBe(true);
    expect(leaderboardEligibility(config, { ...account, daily: true, closed: true }).eligible).toBe(false);
  });

  it('does not confuse final delivery, placement and potential eligibility', () => {
    const eligible = leaderboardEligibility(localMatchConfig(request), account);
    const closed = leaderboardEligibility(localMatchConfig(request), { ...account, revoked: true });
    expect(resultLeaderboardEligibility(closed, { state: 'result', result: { accepted: true, rank: 1 } })?.description).toBe('Leaderboard score saved.');
    expect(resultLeaderboardEligibility(closed, { state: 'submitting' })?.eligible).toBe(true);
    expect(resultLeaderboardEligibility(null, { state: 'submitting' })).toBeNull();
    for (const reason of ['notBetter', 'belowCutoff'] as const) {
      expect(resultLeaderboardEligibility(eligible, { state: 'result', result: { accepted: false, rank: null, reason } })?.eligible).toBe(true);
    }
    for (const state of ['unknown', 'cancelled'] as const) expect(resultLeaderboardEligibility(eligible, { state })).toBeNull();
    expect(resultLeaderboardEligibility(eligible, { state: 'unavailable' })?.eligible).toBe(false);
    expect(resultLeaderboardEligibility(eligible, { state: 'result', result: { accepted: false, rank: null, reason: 'ineligible' } })?.eligible).toBe(false);
  });

  it('uses room authority for host-account ownership, exclusions and unknown older servers', () => {
    expect(hostedLeaderboardEligibility(undefined)).toBeNull();
    for (const scope of ['solo', 'coopStandard', 'coopWide', 'versus', 'war', 'powers', 'teamWar'] as const) {
      expect(hostedLeaderboardEligibility({ state: 'eligible', scope, recipientId: 'p2' })).toMatchObject({
        eligible: true, description: expect.stringContaining("original host's"),
      });
    }
    for (const reason of ['configuration', 'hostAccount', 'substitute'] as const) {
      expect(hostedLeaderboardEligibility({ state: 'unranked', reason })?.eligible).toBe(false);
    }
  });
});