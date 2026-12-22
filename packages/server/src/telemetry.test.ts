import { describe, expect, it } from 'vitest';
import { localMatchConfig, type MatchMode } from '@neonfall/core/game';
import { captureLogs } from './log';
import { logRunTicketIssued, matchTypeOf, playerTags, trackSubmission, type SubmittedRun } from './telemetry';

const KEY = new Uint8Array(32).fill(9);
const RUN: SubmittedRun = {
  source: 'local', gameMode: 'marathon', scope: 'solo', playerId: 'acct:private-owner', controlType: 'keyboard',
  blockGeometry: 'planar', playerCount: 1,
};

describe('telemetry', () => {
  it('names every real-time match type', () => {
    const local = (matchMode: MatchMode, options: { playerCount?: number; extended?: boolean; powers?: boolean } = {}) =>
      localMatchConfig({ gameMode: 'marathon', seed: 1, matchMode, playerCount: options.playerCount ?? 2, ...options });
    expect(matchTypeOf(local('solo', { playerCount: 1 }))).toBe('solo');
    expect(matchTypeOf(local('coop'))).toBe('coop');
    expect(matchTypeOf(local('coop', { extended: true }))).toBe('coopWide');
    expect(matchTypeOf(local('versus'))).toBe('versus');
    expect(matchTypeOf(local('versusWar'))).toBe('war');
    expect(matchTypeOf(local('versusWar', { powers: true }))).toBe('powers');
    expect(matchTypeOf(local('teamWar', { playerCount: 4 }))).toBe('teamWar');
  });

  it('turns client ids into distinct sorted pseudonyms and drops missing ones', () => {
    const logs = captureLogs('info', KEY);
    try {
      const tags = playerTags(['guest-a', undefined, 'acct:owner', 'guest-a']);
      expect(tags).toHaveLength(2);
      expect(tags).toEqual([...tags].sort());
      expect(tags.every((tag) => /^[0-9a-f]{12}$/.test(tag))).toBe(true);
    } finally {
      logs.restore();
    }
    expect(playerTags(['guest-a'])).toEqual([]);
  });

  it('logs the settled outcome of a submission, or unavailable when it throws', async () => {
    const logs = captureLogs('info', KEY);
    try {
      await trackSubmission(RUN, Promise.resolve({ accepted: true, rank: 3 }));
      await trackSubmission(RUN, Promise.resolve({ accepted: false, rank: null, reason: 'invalid', code: 'SCORE_TICKET_TIMING' }));
      await trackSubmission(null, Promise.resolve({ accepted: false, rank: null }));
      const failing = Promise.reject(new Error('store down'));
      expect(trackSubmission(RUN, failing)).toBe(failing);
      await expect(failing).rejects.toThrow('store down');
      expect(logs.records.map(({ outcome, code }) => ({ outcome, code }))).toEqual([
        { outcome: 'accepted', code: undefined },
        { outcome: 'invalid', code: 'SCORE_TICKET_TIMING' },
        { outcome: 'unavailable', code: undefined },
      ]);
      expect(JSON.stringify(logs.records)).not.toContain('private-owner');
    } finally {
      logs.restore();
    }
  });

  it('describes ranked starts without the owner id', () => {
    const logs = captureLogs('info', KEY);
    try {
      logRunTicketIssued({ kind: 'ordinary', gameMode: 'sprint', matchMode: 'coop', playerCount: 2, extended: true }, 'acct:private-owner');
      logRunTicketIssued({ kind: 'ordinary', gameMode: 'marathon', matchMode: 'versusWar', playerCount: 2, powers: true }, 'acct:private-owner');
      logRunTicketIssued({ kind: 'daily', challengeId: 'daily:2026-10-04:ultra' }, 'acct:private-owner');
      expect(logs.records).toEqual([
        expect.objectContaining({ event: 'runTicketIssued', kind: 'ordinary', gameMode: 'sprint', matchType: 'coopWide' }),
        expect.objectContaining({ kind: 'ordinary', gameMode: 'marathon', matchType: 'powers' }),
        expect.objectContaining({ kind: 'daily', gameMode: 'ultra', matchType: 'solo' }),
      ]);
      expect(JSON.stringify(logs.records)).not.toContain('private-owner');
    } finally {
      logs.restore();
    }
  });
});
