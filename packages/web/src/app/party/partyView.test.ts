import { describe, expect, it } from 'vitest';
import {
  createBracket, createManualMatches, createRoundRobin, DEFAULT_PARTY_SETTINGS,
  type PartyEntrant, type PartyMatch, type PartySettings, type PartyView,
} from '@neonfall/core/net/party';
import { cpuFill, entrantName, livePartyGames, myPartyGame, partyBreak, partyRoomProgress, stages, stageTitle } from './partyView';

type PartyEvent = NonNullable<PartyView['event']>;

const SOLO: PartySettings = { ...DEFAULT_PARTY_SETTINGS, gameMode: 'blitz' };
const PAIRS: PartySettings = { teams: 'pairs', game: 'teamWar', gameMode: 'marathon', playersPerGame: 4, cpu: 'normal' };
const COOP: PartySettings = { teams: 'coop', game: 'coop', gameMode: 'blitz', playersPerGame: 3, cpu: 'easy' };

const names = ['Anon-10000', 'Anon-10001', 'Anon-10002', 'Anon-10003', 'Anon-10004'];

function view(settings: PartySettings, event: PartyEvent | null, you = 'm1'): PartyView {
  return {
    code: 'ABCDEF', revision: 3, serverNow: 50_000, you, host: 'm1',
    members: names.map((name, index) => ({ id: `m${index + 1}`, name, online: true, ...(index === 0 ? { host: true } : {}) })),
    settings, event, standings: [], feedback: [],
  };
}

function event(format: PartyEvent['format'], entrants: PartyEntrant[], matches: PartyMatch[], extra: Partial<PartyEvent> = {}): PartyEvent {
  return {
    id: 'e1', format, schedule: 'parallel', bestOf: 3, breakSeconds: 20, status: 'running', entrants, matches,
    rooms: {}, nextGameAt: {}, ...extra,
  };
}

const playing = (entry: PartyMatch): PartyMatch => ({ ...entry, status: 'playing' });

describe('party view helpers', () => {
  it('finds the member’s own game, and nothing once the event stops running', () => {
    const entrants = ['m1', 'm2', 'm3', 'm4'].map((member) => ({ members: [member] }));
    const matches = createRoundRobin(4).slice(0, 2).map(playing);
    const running = event('roundRobin', entrants, matches, { rooms: { [matches[0]!.id]: ['ROOMAA'], [matches[1]!.id]: ['ROOMBB'] } });
    const seatedIn = (member: string) => myPartyGame(view(SOLO, running, member));
    const [first, second] = matches;
    for (const [entry, room] of [[first!, 'ROOMAA'], [second!, 'ROOMBB']] as const) {
      for (const side of entry.sides) expect(seatedIn(`m${side! + 1}`)).toEqual({ matchId: entry.id, roomCode: room });
    }
    expect(seatedIn('m5')).toBeNull();
    expect(myPartyGame(view(SOLO, { ...running, status: 'finished' }))).toBeNull();
    // A match without an open room yet has no game to join.
    expect(myPartyGame(view(SOLO, { ...running, rooms: {} }))).toBeNull();
    expect(myPartyGame(null)).toBeNull();
  });

  it('seats co-op members in their own team’s well', () => {
    const entrants: PartyEntrant[] = [];
    const [attack] = createManualMatches([['m1', 'm2'], ['m3', 'm4', 'm5']], COOP, entrants);
    const running = event('manual', entrants, [playing(attack!)], { rooms: { m0: ['WELLAA', 'WELLBB'] } });
    expect(myPartyGame(view(COOP, running, 'm2'))).toEqual({ matchId: 'm0', roomCode: 'WELLAA' });
    expect(myPartyGame(view(COOP, running, 'm5'))).toEqual({ matchId: 'm0', roomCode: 'WELLBB' });
    expect(livePartyGames(view(COOP, running))).toEqual([
      { matchId: 'm0', roomCode: 'WELLAA', side: 0 },
      { matchId: 'm0', roomCode: 'WELLBB', side: 1 },
    ]);
    // Short teams are topped up with CPUs in their own well.
    expect(cpuFill(view(COOP, running), running, attack!)).toBe(1);
  });

  it('lists only open rooms of playing matches for watching', () => {
    const entrants = ['m1', 'm2', 'm3', 'm4'].map((member) => ({ members: [member] }));
    const [first, second] = createBracket(4, 2);
    const running = event('bracket', entrants, [playing(first!), { ...second!, status: 'done' }], {
      rooms: { [first!.id]: ['ROOMAA'], [second!.id]: ['ROOMBB'] },
    });
    expect(livePartyGames(view(SOLO, running))).toEqual([{ matchId: first!.id, roomCode: 'ROOMAA', side: null }]);
    expect(livePartyGames(view(SOLO, null))).toEqual([]);
  });

  it('names entrants, filling a lone Team War member’s partner with a CPU', () => {
    const entrants: PartyEntrant[] = [{ members: ['m1', 'm2'] }, { members: ['m3'] }];
    const pairs = event('bracket', entrants, createBracket(2, 2));
    expect(entrantName(view(PAIRS, pairs), pairs, 0)).toBe('Anon-10000 + Anon-10001');
    expect(entrantName(view(PAIRS, pairs), pairs, 1)).toBe('Anon-10002 + CPU');
    expect(entrantName(view(PAIRS, pairs), pairs, null)).toBeNull();
    expect(entrantName(view(SOLO, pairs), pairs, 1)).toBe('Anon-10002');
    // A member who left keeps a placeholder rather than vanishing from the bracket.
    expect(entrantName(view(SOLO, event('bracket', [{ members: ['m9'] }], [])), event('bracket', [{ members: ['m9'] }], []), 0)).toBe('—');
  });

  it('titles bracket stages up to the final, and numbers rounds and manual games', () => {
    const entrants = Array.from({ length: 8 }, (_, index) => ({ members: [`m${index + 1}`] }));
    const bracket = event('bracket', entrants, createBracket(8, 2));
    expect(stages(bracket).map((entry) => [entry.stage, entry.matches.length])).toEqual([[0, 4], [1, 2], [2, 1]]);
    expect([0, 1, 2].map((stage) => stageTitle(bracket, stage))).toEqual([
      { key: 'round', number: 1 }, { key: 'round', number: 2 }, { key: 'final', number: 3 },
    ]);
    expect(stageTitle(event('roundRobin', entrants, createRoundRobin(4)), 2)).toEqual({ key: 'round', number: 3 });
    expect(stageTitle(event('manual', entrants, []), 0)).toEqual({ key: 'game', number: 1 });
  });

  it('counts the CPUs that fill a free-for-all game', () => {
    const settings = { ...SOLO, playersPerGame: 4 };
    const entrants = [{ members: ['m1'] }, { members: ['m2'] }, { members: ['m3'] }];
    const [game] = createBracket(3, 4);
    expect(cpuFill(view(settings, null), event('bracket', entrants, [game!]), game!)).toBe(1);
  });

  it('shows a series as tournament progress, on this device’s clock', () => {
    const entrants = [{ members: ['m1'] }, { members: ['m2'] }];
    const [game] = createBracket(2, 2);
    const live = { ...playing(game!), wins: [1, 0] };
    const running = event('bracket', entrants, [live], { rooms: { [live.id]: ['ROOMAA'] }, nextGameAt: { [live.id]: 60_000 } });
    expect(partyRoomProgress(view(SOLO, running), 'ROOMAA', 2_000)).toEqual({
      tournamentId: 'ABCDEF', matchId: live.id, round: 1, rounds: 1, bestOf: 3, wins: [1, 0], games: 0,
      watchable: true, finished: false, nextGameAt: 58_000,
    });
    expect(partyRoomProgress(view(SOLO, { ...running, nextGameAt: {} }), 'ROOMAA', 0)).not.toHaveProperty('nextGameAt');
    expect(partyRoomProgress(view(SOLO, { ...running, matches: [{ ...live, status: 'done' }] }), 'ROOMAA', 0)?.finished).toBe(true);
    expect(partyRoomProgress(view(SOLO, { ...running, status: 'cancelled' }), 'ROOMAA', 0)?.finished).toBe(true);
    expect(partyRoomProgress(view(SOLO, running), 'OTHERR', 0)).toBeNull();
    expect(partyRoomProgress(view(SOLO, running), null, 0)).toBeNull();
  });

  it('shows the viewer their own break first, and anyone without a game the party’s break', () => {
    const entrants = ['m1', 'm2', 'm3', 'm4'].map((member) => ({ members: [member] }));
    const [first, second] = createRoundRobin(4);
    const resting = { ...playing(first!), wins: [1, 0], games: [{ winner: 0, seats: [] }] };
    const waiting = { ...second!, status: 'ready' as const };
    const event_ = event('roundRobin', entrants, [resting, waiting], { nextGameAt: { [resting.id]: 70_000, [waiting.id]: 80_000 } });
    const [restingMember] = resting.sides.map((side) => `m${side! + 1}`);
    const [waitingMember] = waiting.sides.map((side) => `m${side! + 1}`);
    expect(partyBreak(view(SOLO, event_, restingMember))).toEqual({ match: resting, nextGameAt: 70_000, mine: true });
    expect(partyBreak(view(SOLO, event_, waitingMember))).toEqual({ match: waiting, nextGameAt: 80_000, mine: true });
    // A member with no match sees the first break; a member playing right now sees none.
    expect(partyBreak(view(SOLO, event_, 'm5'))).toMatchObject({ match: { id: resting.id }, mine: false });
    const busy = event('roundRobin', entrants, [resting, playing(second!)], {
      nextGameAt: { [resting.id]: 70_000 }, rooms: { [second!.id]: ['ROOMAA'] },
    });
    expect(partyBreak(view(SOLO, busy, waitingMember))).toBeNull();
    expect(partyBreak(view(SOLO, { ...event_, status: 'finished' }, restingMember))).toBeNull();
    expect(partyBreak(view(SOLO, event('roundRobin', entrants, [waiting]), waitingMember))).toBeNull();
  });
});
