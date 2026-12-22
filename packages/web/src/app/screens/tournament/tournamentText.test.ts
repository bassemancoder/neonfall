import { afterEach, describe, expect, it } from 'vitest';
import { setLanguage } from '@/i18n';
import { tournamentTime, type TournamentCatalog, type TournamentMe, type TournamentSummary } from '@neonfall/core/net';
import {
  autoJoinCode, entrySummary, formatClock, formatCountdown, formatWait, meText, pickTournament, roundLabel, tournamentLocation,
} from './tournamentText';
import { startTickSound } from './useStartTicks';

const time = tournamentTime('2026-09-28', 'utc');
const summary = (patch: Partial<TournamentSummary> = {}): TournamentSummary => ({
  id: time.id, slot: 'utc', date: time.date, startsAt: time.startsAt, registrationOpensAt: time.registrationOpensAt,
  status: 'scheduled', entrants: 0, maxEntrants: 64, hostShard: 0, rounds: 0, currentRound: 0, live: [], ...patch,
});
const catalog = (...tournaments: TournamentSummary[]): TournamentCatalog => ({ serverNow: 0, tournaments });

afterEach(() => setLanguage('en'));

describe('tournament text', () => {
  it('formats waits in minutes and hours', () => {
    expect(formatWait(0)).toBe('under a minute');
    expect(formatWait(9 * 60_000 + 1)).toBe('10 min');
    expect(formatWait(125 * 60_000)).toBe('2 h 5 min');
  });

  it('names the configured Azure tournament regions', () => {
    expect(tournamentLocation('canadacentral', 0)).toBe('Canada Central');
    expect(tournamentLocation('westeurope', 1)).toBe('West Europe');
    expect(tournamentLocation('southeastasia', 2)).toBe('Southeast Asia');
    expect(tournamentLocation(undefined, 2)).toBe('Shard 2');
  });

  it('ticks once per second through the last ten seconds, then plays Go at the start', () => {
    const sounds: Array<string | null> = [];
    let previous: number | null = null;
    for (const secondsLeft of [12, 11, 10, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0, -1, null]) {
      sounds.push(startTickSound(previous, secondsLeft));
      previous = secondsLeft;
    }
    expect(sounds.filter((sound) => sound === 'countdownTick')).toHaveLength(10);
    expect(sounds.slice(0, 3)).toEqual([null, null, 'countdownTick']);
    expect(sounds.slice(-3)).toEqual(['countdownGo', null, null]);
    // Opening the lobby after the start never plays Go.
    expect(startTickSound(null, 0)).toBeNull();
  });

  it('counts the lobby down in seconds below an hour', () => {
    expect(formatCountdown(-5)).toBe('0 s');
    expect(formatCountdown(42_001)).toBe('43 s');
    expect(formatCountdown(2 * 60_000 + 5_000)).toBe('2 min 05 s');
    expect(formatCountdown(59 * 60_000 + 58_500)).toBe('59 min 59 s');
    expect(formatCountdown(61 * 60_000)).toBe('1 h 1 min');
    setLanguage('ja');
    expect(formatCountdown(2 * 60_000 + 5_000)).toBe('2分05秒');
  });

  it('counts down to the fixed schedule without a catalog and prefers live tournaments with one', () => {
    const now = time.startsAt - 10 * 60_000;
    const clock = formatClock(time.startsAt);
    expect(entrySummary(null, now)).toEqual({ text: `Next tournament at ${clock} in 10 min`, live: false });
    expect(entrySummary(catalog(summary({ status: 'registration', entrants: 23 })), now).text)
      .toBe(`Next tournament at ${clock} in 10 min · Registration open: 23 of 64 players`);
    expect(entrySummary(null, time.startsAt - 122 * 60_000).text).toBe(`Next tournament at ${clock} in 2 h 2 min`);
    const running = summary({ status: 'running', rounds: 4, currentRound: 2 });
    expect(entrySummary(catalog(running), now)).toEqual({ text: 'Tournament live: round 2 of 4', live: true });
    const live = [{ matchId: 'r4m0', round: 4, roomCode: 'ABCDEF', names: ['Ada', 'Bo'] }];
    expect(entrySummary(catalog({ ...running, live }), now).text).toBe('Final live: watch now');
    expect(entrySummary(catalog({ ...running, live: [{ ...live[0]!, round: 3 }] }), now).text).toBe('Semifinals live: watch now');
    setLanguage('fr');
    expect(entrySummary(null, now).text).toBe(`Prochain tournoi à ${clock}, dans 10 min`);
  });

  it('picks a running tournament, then open registration, then the next one', () => {
    const later = summary({ id: 'tournament:2026-09-28:est', startsAt: time.startsAt + 5 * 3_600_000 });
    expect(pickTournament(catalog(summary(), later), time.startsAt - 1)!.id).toBe(time.id);
    expect(pickTournament(catalog(summary({ status: 'finished' }), later), time.startsAt + 1)!.id).toBe(later.id);
    expect(pickTournament(catalog(later, summary({ status: 'running' })), 0)!.status).toBe('running');
    expect(pickTournament(null, 0)).toBeNull();
  });

  it('names the semifinal and final rounds', () => {
    expect(roundLabel(1, 4)).toBe('Round 1');
    expect(roundLabel(3, 4)).toBe('Semifinals');
    expect(roundLabel(4, 4)).toBe('Final');
    expect(roundLabel(1, 1)).toBe('Final');
  });

  it('describes the player state and joins a ready match only once', () => {
    const me: TournamentMe = {
      tournamentId: time.id, serverNow: 0, state: 'ready', rating: 1500, ratedMatches: 0,
      roomCode: 'ABCDEF', opponent: { name: 'Bo', rating: 1620 },
    };
    expect(meText(me)).toBe('Your match against Bo (1620) is ready.');
    expect(meText({ ...me, state: 'eliminated', round: 2 })).toBe('You were knocked out in round 2.');
    expect(meText({ ...me, state: 'notRegistered' })).toBeNull();
    expect(autoJoinCode(me, null, new Set())).toBe('ABCDEF');
    expect(autoJoinCode(me, 'ABCDEF', new Set())).toBeNull();
    expect(autoJoinCode(me, null, new Set(['ABCDEF']))).toBeNull();
    expect(autoJoinCode({ ...me, state: 'waiting' }, null, new Set())).toBeNull();
    // A restarted host reopens the same match in a new room, which is joined even after leaving the old one.
    expect(autoJoinCode({ ...me, roomCode: 'AXYZ12' }, null, new Set(['ABCDEF']))).toBe('AXYZ12');
  });
});
