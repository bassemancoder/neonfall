import { describe, expect, it } from 'vitest';
import {
  applyStandings, autoDispatch, createBracket, createManualMatches, createRoundRobin, DEFAULT_PARTY_SETTINGS, entrantSize,
  isPartyJoined, isPartyView, matchRooms, matchSeats, PARTY_BREAKS, parsePartyCommand, parsePartyEventRequest, parsePartyGroup,
  parsePartySettings, partyChampion, partyEntrants, partyGameWinner, partyGamesFor, partyMatchMode, rankTeamResults,
  recordPartyGame, resolvePartyEvent, roundRobinAllowed, sidesPerGame, sortStandings, winsRequired,
  type PartyEntrant, type PartyEventState, type PartyGameRecord, type PartyMatch, type PartySettings, type PartyStanding,
  type PartyTeamResult,
} from './party';

const SOLO: PartySettings = { ...DEFAULT_PARTY_SETTINGS };
const PAIRS: PartySettings = { teams: 'pairs', game: 'teamWar', gameMode: 'marathon', playersPerGame: 4, cpu: 'normal' };
const COOP: PartySettings = { teams: 'coop', game: 'coop', gameMode: 'ultra', playersPerGame: 3, cpu: 'hard' };

/** A deterministic stand-in for Math.random, cycling through fixed fractions. */
function sequence(...values: number[]): () => number {
  let index = 0;
  return () => values[index++ % values.length]!;
}

function event(format: PartyEventState['format'], entrants: PartyEntrant[], matches: PartyMatch[]): PartyEventState {
  return { id: 'e1', format, schedule: 'parallel', bestOf: 1, breakSeconds: 20, status: 'running', entrants, matches };
}

function game(winner: number | null, seats: PartyGameRecord['seats'] = []): PartyGameRecord {
  return { winner, seats };
}

describe('party settings coherence', () => {
  it('offers each team choice only its own match types', () => {
    expect(partyGamesFor('solo')).toEqual(['versus', 'war', 'powers', 'tactics']);
    expect(partyGamesFor('pairs')).toEqual(['teamWar']);
    expect(partyGamesFor('coop')).toEqual(['coop', 'coopWide']);
    for (const teams of ['solo', 'pairs', 'coop'] as const) {
      for (const game of ['versus', 'war', 'powers', 'tactics', 'teamWar', 'coop', 'coopWide'] as const) {
        const settings = { teams, game, gameMode: 'marathon', playersPerGame: teams === 'pairs' ? 4 : 2, cpu: 'easy',
          ...(game === 'tactics' ? { tacticsLength: 'quick' } : {}) };
        expect(parsePartySettings(settings) !== null, `${teams} ${game}`).toBe(partyGamesFor(teams).includes(game));
      }
    }
  });

  it('maps every match type to the room match mode it plays', () => {
    const modes = (['versus', 'war', 'powers', 'tactics', 'teamWar', 'coop', 'coopWide'] as const)
      .map((game) => partyMatchMode({ ...SOLO, game }));
    expect(modes).toEqual(['versus', 'versusWar', 'versusWar', 'tactics', 'teamWar', 'coop', 'coop']);
  });

  it('bounds players per game: 2-6 alone or per co-op team, exactly 4 for Team War pairs', () => {
    for (const players of [1, 2, 6, 7, 2.5]) {
      expect(parsePartySettings({ ...SOLO, playersPerGame: players }) !== null).toBe(players >= 2 && players <= 6 && Number.isInteger(players));
      expect(parsePartySettings({ ...COOP, playersPerGame: players }) !== null).toBe(players >= 2 && players <= 6 && Number.isInteger(players));
    }
    expect(parsePartySettings({ ...PAIRS, playersPerGame: 2 })).toBeNull();
    expect(parsePartySettings(PAIRS)).toEqual(PAIRS);
  });

  it('allows Team War only its four modes, and every room mode for the rest, Sprint included in co-op', () => {
    for (const gameMode of ['marathon', 'cosmic', 'architect']) expect(parsePartySettings({ ...PAIRS, gameMode })).not.toBeNull();
    for (const gameMode of ['sprint', 'ultra', 'blitz']) expect(parsePartySettings({ ...PAIRS, gameMode })).toBeNull();
    expect(parsePartySettings({ ...PAIRS, gameMode: 'chill', chillLevel: 4 })).toMatchObject({ chillLevel: 4 });
    for (const gameMode of ['marathon', 'sprint', 'ultra', 'blitz', 'cosmic', 'architect']) {
      expect(parsePartySettings({ ...SOLO, game: 'powers', gameMode })).not.toBeNull();
      expect(parsePartySettings({ ...COOP, game: 'coopWide', gameMode })).not.toBeNull();
    }
    expect(parsePartySettings({ ...SOLO, gameMode: 'daily' })).toBeNull();
  });

  it('requires a valid Chill level only with Chill, and a length only with Tactics', () => {
    expect(parsePartySettings({ ...SOLO, gameMode: 'chill' })).toBeNull();
    expect(parsePartySettings({ ...SOLO, gameMode: 'chill', chillLevel: 21 })).toBeNull();
    expect(parsePartySettings({ ...SOLO, gameMode: 'chill', chillLevel: 20 })).toMatchObject({ chillLevel: 20 });
    expect(parsePartySettings({ ...SOLO, chillLevel: 3 })).toBeNull();
    expect(parsePartySettings({ ...SOLO, game: 'tactics' })).toBeNull();
    expect(parsePartySettings({ ...SOLO, game: 'tactics', tacticsLength: 'long', gameMode: 'sprint' }))
      .toEqual({ teams: 'solo', game: 'tactics', gameMode: 'marathon', playersPerGame: 2, tacticsLength: 'long', cpu: 'normal' });
  });

  it('rejects unknown teams, CPU tiers and shapes, and drops unknown fields', () => {
    expect(parsePartySettings({ ...SOLO, teams: 'trios' })).toBeNull();
    expect(parsePartySettings({ ...SOLO, cpu: 'expert' })).toBeNull();
    expect(parsePartySettings(null)).toBeNull();
    expect(parsePartySettings([SOLO])).toBeNull();
    expect(parsePartySettings({ ...SOLO, seed: 42 })).toEqual(SOLO);
  });

  it('counts entrant members and sides per game for each team choice', () => {
    expect([entrantSize(SOLO), entrantSize(PAIRS), entrantSize(COOP)]).toEqual([1, 2, 3]);
    expect(sidesPerGame({ ...SOLO, playersPerGame: 5 }, 'bracket')).toBe(5);
    expect(sidesPerGame({ ...SOLO, playersPerGame: 5 }, 'roundRobin')).toBe(2);
    expect(sidesPerGame(PAIRS, 'bracket')).toBe(2);
    expect(sidesPerGame(COOP, 'bracket')).toBe(2);
  });

  it('allows round robin only head to head: 2 per game alone, or any team size', () => {
    expect(roundRobinAllowed(SOLO)).toBe(true);
    expect(roundRobinAllowed({ ...SOLO, playersPerGame: 3 })).toBe(false);
    expect(roundRobinAllowed(PAIRS)).toBe(true);
    expect(roundRobinAllowed({ ...COOP, playersPerGame: 6 })).toBe(true);
  });
});

describe('party requests', () => {
  it('accepts every format, schedule and best of, and groups only for manual events', () => {
    for (const format of ['manual', 'bracket', 'roundRobin'] as const) {
      for (const schedule of ['sequential', 'parallel'] as const) {
        for (const bestOf of [1, 3, 5] as const) {
          expect(parsePartyEventRequest({ format, schedule, bestOf }, SOLO)).toEqual({ format, schedule, bestOf });
        }
      }
    }
    expect(parsePartyEventRequest({ format: 'manual', schedule: 'parallel', bestOf: 2 }, SOLO)).toBeNull();
    expect(parsePartyEventRequest({ format: 'swiss', schedule: 'parallel', bestOf: 1 }, SOLO)).toBeNull();
    expect(parsePartyEventRequest({ format: 'bracket', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2']] }, SOLO)).toBeNull();
    expect(parsePartyEventRequest({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2']] }, SOLO))
      .toEqual({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2']] });
    // The host picks the lobby break between games from a fixed list; omitting it takes the default.
    for (const breakSeconds of PARTY_BREAKS) {
      expect(parsePartyEventRequest({ format: 'bracket', schedule: 'parallel', bestOf: 3, breakSeconds }, SOLO))
        .toEqual({ format: 'bracket', schedule: 'parallel', bestOf: 3, breakSeconds });
    }
    for (const breakSeconds of [0, 7, 120, '20', null]) {
      expect(parsePartyEventRequest({ format: 'bracket', schedule: 'parallel', bestOf: 3, breakSeconds }, SOLO)).toBeNull();
    }
  });

  it('checks group sizes and duplicates; a co-op team may be a single member', () => {
    expect(parsePartyGroup(['m1'], SOLO)).toBeNull();
    expect(parsePartyGroup(['m1'], COOP)).toEqual(['m1']);
    expect(parsePartyGroup(['m1', 'm1'], SOLO)).toBeNull();
    expect(parsePartyGroup(['m1', 'm2', 'm3'], SOLO)).toBeNull();
    expect(parsePartyGroup(['m1', 'm2', 'm3'], COOP)).toEqual(['m1', 'm2', 'm3']);
    expect(parsePartyGroup(['m1', 'm2', 'm3', 'm4', 'm5'], PAIRS)).toBeNull();
    expect(parsePartyGroup(['m1', ''], SOLO)).toBeNull();
    expect(parsePartyGroup(['m1', 'x'.repeat(17)], SOLO)).toBeNull();
  });

  it('parses every host and member command and rejects malformed ones', () => {
    expect(parsePartyCommand({ type: 'settings', settings: COOP }, SOLO)).toEqual({ type: 'settings', settings: COOP });
    expect(parsePartyCommand({ type: 'settings', settings: { ...COOP, game: 'war' } }, SOLO)).toBeNull();
    expect(parsePartyCommand({ type: 'start', event: { format: 'bracket', schedule: 'sequential', bestOf: 3 } }, SOLO))
      .toEqual({ type: 'start', event: { format: 'bracket', schedule: 'sequential', bestOf: 3 } });
    expect(parsePartyCommand({ type: 'addGame', group: ['m1', 'm2'] }, SOLO)).toEqual({ type: 'addGame', group: ['m1', 'm2'] });
    expect(parsePartyCommand({ type: 'cancel' }, SOLO)).toEqual({ type: 'cancel' });
    expect(parsePartyCommand({ type: 'kick', member: 'm2' }, SOLO)).toEqual({ type: 'kick', member: 'm2' });
    expect(parsePartyCommand({ type: 'say', preset: 'hello' }, SOLO)).toEqual({ type: 'say', preset: 'hello' });
    expect(parsePartyCommand({ type: 'kick', member: 7 }, SOLO)).toBeNull();
    expect(parsePartyCommand({ type: 'say', preset: 'x'.repeat(33) }, SOLO)).toBeNull();
    expect(parsePartyCommand({ type: 'promote', member: 'm2' }, SOLO)).toBeNull();
    expect(parsePartyCommand('cancel', SOLO)).toBeNull();
  });
});

describe('party entrants and dispatch', () => {
  const members = ['m1', 'm2', 'm3', 'm4', 'm5'];

  it('keeps every member exactly once, alone, in pairs (odd one with a CPU) or in balanced co-op teams', () => {
    const random = sequence(0.1, 0.7, 0.4, 0.9, 0.2);
    const solo = partyEntrants(members, SOLO, random);
    expect(solo.every((entrant) => entrant.members.length === 1)).toBe(true);
    const pairs = partyEntrants(members, PAIRS, random);
    expect(pairs.map((entrant) => entrant.members.length)).toEqual([2, 2, 1]);
    const coop = partyEntrants(members, { ...COOP, playersPerGame: 2 }, random);
    expect(coop.map((entrant) => entrant.members.length).sort()).toEqual([1, 2, 2]);
    for (const entrants of [solo, pairs, coop]) {
      expect(entrants.flatMap((entrant) => entrant.members).sort()).toEqual(members);
    }
    // Four players in teams of three make two teams of two, not a team of three and a lone player.
    expect(partyEntrants(['a', 'b', 'c', 'd'], COOP, random).map((entrant) => entrant.members.length)).toEqual([2, 2]);
  });

  it('shuffles with the supplied random source only', () => {
    expect(partyEntrants(members, SOLO, sequence(0.5))).toEqual(partyEntrants(members, SOLO, sequence(0.5)));
    expect(partyEntrants(members, SOLO, sequence(0)).map((entrant) => entrant.members[0]))
      .not.toEqual(partyEntrants(members, SOLO, sequence(0.99)).map((entrant) => entrant.members[0]));
  });

  it('auto dispatch fills as few balanced games as the seat count allows', () => {
    const groups = autoDispatch(members, { ...SOLO, playersPerGame: 2 }, sequence(0.3));
    expect(groups.map((group) => group.length).sort()).toEqual([1, 2, 2]);
    expect(autoDispatch(members, { ...SOLO, playersPerGame: 6 }, sequence(0.3)).map((group) => group.length)).toEqual([5]);
    expect(autoDispatch(members, PAIRS, sequence(0.3)).map((group) => group.length)).toEqual([3, 2]);
    expect(autoDispatch([], SOLO, sequence(0.3))).toEqual([]);
  });
});

describe('party event structures', () => {
  it('builds a two-sided bracket with byes for odd entrants', () => {
    const four = createBracket(4, 2);
    expect(four.map((entry) => [entry.id, entry.sides, entry.feeders])).toEqual([
      ['b0-0', [0, 1], undefined], ['b0-1', [2, 3], undefined], ['b1-0', [null, null], ['b0-0', 'b0-1']],
    ]);
    const three = createBracket(3, 2);
    expect(three.map((entry) => entry.sides)).toEqual([[0, 1], [2], [null, null]]);
  });

  it('builds a bracket for any number of sides per game, where only the winner advances', () => {
    const seven = createBracket(7, 3);
    expect(seven.filter((entry) => entry.stage === 0).map((entry) => entry.sides.length)).toEqual([3, 2, 2]);
    expect(seven.at(-1)).toMatchObject({ stage: 1, feeders: ['b0-0', 'b0-1', 'b0-2'] });
    expect(createBracket(2, 6)).toHaveLength(1);
    expect(createBracket(13, 6).filter((entry) => entry.stage === 0)).toHaveLength(3);
  });

  it('plays every pair once in round robin, nobody twice in a round', () => {
    for (const entrants of [2, 3, 4, 5, 8]) {
      const matches = createRoundRobin(entrants);
      const pairs = matches.map((entry) => [...entry.sides].sort().join('-'));
      expect(new Set(pairs).size).toBe(pairs.length);
      expect(matches).toHaveLength((entrants * (entrants - 1)) / 2);
      for (const round of new Set(matches.map((entry) => entry.stage))) {
        const seen = matches.filter((entry) => entry.stage === round).flatMap((entry) => entry.sides);
        expect(new Set(seen).size).toBe(seen.length);
      }
    }
  });

  it('turns manual groups into games, Team War groups into pairs and co-op teams into one score attack', () => {
    const solo: PartyEntrant[] = [];
    expect(createManualMatches([['a', 'b', 'c'], ['d', 'e']], { ...SOLO, playersPerGame: 3 }, solo).map((entry) => entry.sides))
      .toEqual([[0, 1, 2], [3, 4]]);
    expect(solo.map((entrant) => entrant.members)).toEqual([['a'], ['b'], ['c'], ['d'], ['e']]);
    const pairs: PartyEntrant[] = [];
    expect(createManualMatches([['a', 'b', 'c', 'd'], ['e', 'f', 'g']], PAIRS, pairs).map((entry) => entry.sides)).toEqual([[0, 1], [2, 3]]);
    expect(pairs.map((entrant) => entrant.members)).toEqual([['a', 'b'], ['c', 'd'], ['e', 'f'], ['g']]);
    const coop: PartyEntrant[] = [];
    const scoreAttack = createManualMatches([['a', 'b'], ['c'], ['d', 'e', 'f']], COOP, coop, 4);
    expect(scoreAttack).toEqual([expect.objectContaining({ id: 'm4', stage: 4, sides: [0, 1, 2], wins: [0, 0, 0] })]);
    expect(coop.map((entrant) => entrant.members)).toEqual([['a', 'b'], ['c'], ['d', 'e', 'f']]);
  });
});

describe('party game rooms', () => {
  const entrants: PartyEntrant[] = [{ members: ['a'] }, { members: ['b'] }, { members: ['c', 'd'] }, { members: ['e'] }];

  it('puts every side in one room and fills the remaining seats with CPUs', () => {
    const current = createManualMatches([['a', 'b']], { ...SOLO, playersPerGame: 4 }, [])[0]!;
    const rooms = matchRooms({ entrants }, current, { ...SOLO, playersPerGame: 4 });
    expect(rooms).toEqual([[
      { member: 'a', side: 0 }, { member: 'b', side: 1 }, { member: null, side: null }, { member: null, side: null },
    ]]);
  });

  it('seats Team War pairs in order, a missing partner as a CPU on that team', () => {
    const current: PartyMatch = { ...createRoundRobin(2)[0]!, sides: [2, 3] };
    expect(matchSeats({ entrants }, current, PAIRS)).toEqual([
      { member: 'c', side: 0 }, { member: 'd', side: 0 }, { member: 'e', side: 1 }, { member: null, side: 1 },
    ]);
  });

  it('gives each co-op team its own room of team-size seats, skipping undecided sides', () => {
    const current: PartyMatch = { ...createRoundRobin(2)[0]!, sides: [2, null, 3] };
    expect(matchRooms({ entrants }, current, COOP)).toEqual([
      [{ member: 'c', side: 0 }, { member: 'd', side: 0 }, { member: null, side: 0 }],
      [{ member: 'e', side: 2 }, { member: null, side: 2 }, { member: null, side: 2 }],
    ]);
    expect(matchSeats({ entrants }, current, COOP)).toHaveLength(6);
  });
});

describe('party results', () => {
  const team = (score: number, extra: Partial<PartyTeamResult> = {}): PartyTeamResult =>
    ({ score, lines: 0, goalReached: false, elapsedTicks: 0, ...extra });

  it('ranks co-op teams by score, ties sharing a place', () => {
    expect(rankTeamResults([team(300), team(900), team(300)], false)).toEqual([2, 1, 2]);
  });

  it('ranks Sprint teams by time when they reached the goal, then lines, then score', () => {
    const results = [
      team(5, { goalReached: true, elapsedTicks: 4000 }), team(9, { lines: 30 }), team(1, { goalReached: true, elapsedTicks: 3000 }),
      team(80, { lines: 30 }), team(99, { lines: 10 }),
    ];
    expect(rankTeamResults(results, true)).toEqual([2, 4, 1, 3, 5]);
  });

  it('awards a game to the side of the best-placed human; a CPU never wins and equal places draw', () => {
    expect(partyGameWinner([
      { member: null, side: null, rank: 1, score: 900 }, { member: 'a', side: 0, rank: 3, score: 1 },
      { member: 'b', side: 1, rank: 2, score: 2 },
    ])).toBe(1);
    expect(partyGameWinner([{ member: 'a', side: 0, rank: 1, score: 1 }, { member: 'b', side: 1, rank: 1, score: 1 }])).toBeNull();
    expect(partyGameWinner([{ member: null, side: 0, rank: 1, score: 1 }])).toBeNull();
    // Team War: a team wins on its best-placed member.
    expect(partyGameWinner([
      { member: 'a', side: 0, rank: 2, score: 0 }, { member: 'b', side: 0, rank: 2, score: 0 },
      { member: 'c', side: 1, rank: 1, score: 0 }, { member: null, side: 1, rank: 1, score: 0 },
    ])).toBe(1);
  });

  it('ends a series at the majority of best-of wins, replaying draws', () => {
    expect([1, 3, 5].map((bestOf) => winsRequired(bestOf as 1 | 3 | 5))).toEqual([1, 2, 3]);
    let current: PartyMatch = { ...createRoundRobin(2)[0]! };
    current = recordPartyGame(current, game(0), 3);
    current = recordPartyGame(current, game(null), 3);
    expect(current).toMatchObject({ status: 'pending', wins: [1, 0] });
    current = recordPartyGame(current, game(0), 3);
    expect(current).toMatchObject({ status: 'done', winner: 0, wins: [2, 0] });
    expect(current.games).toHaveLength(3);
  });

  it('needs the majority even with three sides, then caps at twice the best of on wins and score', () => {
    let three: PartyMatch = { ...createBracket(3, 3)[0]! };
    for (const winner of [0, 1, 2]) three = recordPartyGame(three, game(winner), 3);
    expect(three).toMatchObject({ status: 'pending', wins: [1, 1, 1] });
    three = recordPartyGame(three, game(2), 3);
    expect(three).toMatchObject({ status: 'done', winner: 2 });

    let capped: PartyMatch = { ...createRoundRobin(2)[0]! };
    const scored = (side0: number, side1: number) => game(null, [
      { member: 'a', side: 0, rank: 1, score: side0 }, { member: 'b', side: 1, rank: 1, score: side1 },
    ]);
    capped = recordPartyGame(capped, scored(10, 50), 1);
    expect(capped.status).toBe('pending');
    capped = recordPartyGame(capped, scored(10, 50), 1);
    expect(capped).toMatchObject({ status: 'done', winner: 1, wins: [0, 0] });
  });

  it('moves bracket winners forward, settles byes and names the champion', () => {
    const state = event('bracket', [0, 1, 2].map((index) => ({ members: [`m${index}`] })), createBracket(3, 2));
    expect(resolvePartyEvent(state)).toBe(true);
    expect(state.matches.map((entry) => [entry.status, entry.bye ?? false])).toEqual([
      ['ready', false], ['done', true], ['pending', false],
    ]);
    expect(state.matches[2]!.sides).toEqual([null, 2]);
    state.matches[0] = recordPartyGame(state.matches[0]!, game(1), 1);
    resolvePartyEvent(state);
    expect(state.matches[2]).toMatchObject({ status: 'ready', sides: [1, 2] });
    expect(partyChampion(state)).toBeNull();
    state.matches[2] = recordPartyGame(state.matches[2]!, game(0), 1);
    resolvePartyEvent(state);
    expect(state.status).toBe('finished');
    expect(partyChampion(state)).toBe(1);
  });

  it('finishes round robin and manual events without a champion', () => {
    const state = event('roundRobin', [{ members: ['a'] }, { members: ['b'] }], createRoundRobin(2));
    resolvePartyEvent(state);
    state.matches[0] = recordPartyGame(state.matches[0]!, game(0), 1);
    resolvePartyEvent(state);
    expect(state.status).toBe('finished');
    expect(partyChampion(state)).toBeNull();
    expect(resolvePartyEvent(state)).toBe(false);
  });

  it('a cancelled event never becomes finished', () => {
    const state = event('manual', [], []);
    state.status = 'cancelled';
    resolvePartyEvent(state);
    expect(state.status).toBe('cancelled');
  });
});

describe('party standings', () => {
  it('counts every decided game: a win for the winning side, a loss for other humans, own score added', () => {
    const standings = new Map<string, PartyStanding>();
    const current: PartyMatch = {
      ...createRoundRobin(2)[0]!, status: 'done', winner: 0, games: [
        game(0, [{ member: 'a', side: 0, rank: 1, score: 100 }, { member: 'b', side: 1, rank: 2, score: 40 },
          { member: null, side: null, rank: 3, score: 900 }]),
        game(null, [{ member: 'a', side: 0, rank: 1, score: 5 }, { member: 'b', side: 1, rank: 1, score: 5 }]),
        game(1, [{ member: 'a', side: 0, rank: 2, score: 10 }, { member: 'b', side: 1, rank: 1, score: 70 }]),
      ],
    };
    applyStandings(standings, current);
    expect(Object.fromEntries(standings)).toEqual({
      a: { member: 'a', games: 2, wins: 1, losses: 1, score: 110 },
      b: { member: 'b', games: 2, wins: 1, losses: 1, score: 110 },
    });
  });

  it('credits both teammates, each with their own score (co-op: the team score)', () => {
    const standings = new Map<string, PartyStanding>();
    applyStandings(standings, {
      ...createRoundRobin(2)[0]!, games: [game(1, [
        { member: 'a', side: 0, rank: 2, score: 300 }, { member: 'b', side: 0, rank: 2, score: 300 },
        { member: 'c', side: 1, rank: 1, score: 500 }, { member: null, side: 1, rank: 1, score: 500 },
      ])],
    });
    expect([...standings.values()].map((row) => [row.member, row.wins, row.losses, row.score]))
      .toEqual([['a', 0, 1, 300], ['b', 0, 1, 300], ['c', 1, 0, 500]]);
  });

  it('sorts by wins, then score, then fewer losses, then member id', () => {
    const row = (member: string, wins: number, score: number, losses = 0): PartyStanding => ({ member, games: wins + losses, wins, losses, score });
    expect(sortStandings([row('d', 1, 50, 2), row('a', 2, 10), row('c', 1, 50, 1), row('b', 1, 80), row('e', 1, 50, 1)])
      .map((entry) => entry.member)).toEqual(['a', 'b', 'c', 'e', 'd']);
  });
});

describe('party view shapes', () => {
  const view = {
    code: 'ABCDEF', revision: 1, serverNow: 5, you: 'm1', host: 'm1', members: [{ id: 'm1', name: 'Anon-12345', online: true }],
    settings: SOLO, event: null, standings: [], feedback: [],
  };

  it('accepts a poll reply and a join reply, and refuses incoherent settings', () => {
    expect(isPartyView(view)).toBe(true);
    expect(isPartyJoined({ code: 'ABCDEF', token: 'token', view })).toBe(true);
    expect(isPartyView({ ...view, settings: { ...SOLO, game: 'coop' } })).toBe(false);
    expect(isPartyView({ ...view, members: [{ id: 'm1' }] })).toBe(false);
    expect(isPartyJoined({ code: 'ABCDEF', view })).toBe(false);
  });
});
