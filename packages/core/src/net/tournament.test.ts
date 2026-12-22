import { describe, expect, it } from 'vitest';
import {
  TOURNAMENT_EMPTY, TOURNAMENT_GAME_TICKS, TOURNAMENT_MAX_GAMES, TOURNAMENT_MIN_RATING, TOURNAMENT_REGISTRATION_MS,
  TOURNAMENT_BETWEEN_GAMES_MS,
  bracketChampion, bracketSize, createBracket, eloExpected, eloFactor, eloUpdate, entrantMatch, findMatch, forfeitMatch,
  isBracketFinished, isTournamentDate, isTournamentReplay, isWatchableRound, nextTournament, parseTournamentId, recordGame, replaceMatch,
  resolveBracket,
  scheduledStatus, seedEntrants, seedPlacement, tournamentGameWinner, tournamentId, tournamentMatchReplay, tournamentReplayRecording,
  tournamentTime, tournamentsAround,
  type TournamentBracket, type TournamentMatch,
} from './tournament';
import { localMatchConfig, Match, MatchReplayRecorder, matchFingerprint, playMatchReplay, type MatchConfig } from '../game';
import { DEFAULT_GAME_CONFIG } from '../engine/types';
import { scoreScopeFor } from './leaderboard';

function play(bracket: TournamentBracket, id: string, winner: 0 | 1): TournamentBracket {
  let match = findMatch(bracket, id)!;
  expect(match.status).toBe('ready');
  match = recordGame(recordGame(match, { winner, scores: [10, 5] }), { winner, scores: [10, 5] });
  return replaceMatch(bracket, match);
}

describe('tournament schedule', () => {
  it('places all six slots on the UTC date in chronological order', () => {
    expect(tournamentTime('2026-09-28', 'est22').startsAt).toBe(Date.parse('2026-09-28T03:00:00Z'));
    expect(tournamentTime('2026-09-28', 'jst').startsAt).toBe(Date.parse('2026-09-28T09:00:00Z'));
    expect(tournamentTime('2026-09-28', 'jst22').startsAt).toBe(Date.parse('2026-09-28T13:00:00Z'));
    expect(tournamentTime('2026-09-28', 'utc').startsAt).toBe(Date.parse('2026-09-28T18:00:00Z'));
    expect(tournamentTime('2026-09-28', 'utc22').startsAt).toBe(Date.parse('2026-09-28T22:00:00Z'));
    expect(tournamentTime('2026-09-28', 'est').startsAt).toBe(Date.parse('2026-09-28T23:00:00Z'));
    const summer = tournamentTime('2026-07-01', 'est');
    expect(summer.startsAt).toBe(Date.parse('2026-07-01T23:00:00Z'));
    expect(summer.registrationOpensAt).toBe(summer.startsAt - TOURNAMENT_REGISTRATION_MS);
  });

  it('switches to the next slot exactly at the start instant', () => {
    const start = Date.parse('2026-09-28T09:00:00Z');
    expect(nextTournament(start - 1).id).toBe('tournament:2026-09-28:jst');
    expect(nextTournament(start).id).toBe('tournament:2026-09-28:jst22');
    expect(nextTournament(Date.parse('2026-09-28T23:00:00Z')).id).toBe('tournament:2026-09-29:est22');
    expect(nextTournament(Date.parse('2026-12-31T23:30:00Z')).id).toBe('tournament:2027-01-01:est22');
  });

  it('lists running and upcoming tournaments in order', () => {
    const now = Date.parse('2026-09-28T10:00:00Z');
    const times = tournamentsAround(now);
    const ids = times.map((time) => time.id);
    expect(ids[0]).toBe('tournament:2026-09-28:jst');
    expect(ids).toContain('tournament:2026-09-29:jst');
    expect(ids).not.toContain('tournament:2026-09-27:est');
    const starts = times.map((time) => time.startsAt);
    expect(starts).toEqual([...starts].sort((left, right) => left - right));
  });

  it('opens registration 15 minutes before the start and closes it at the start', () => {
    const time = tournamentTime('2026-09-28', 'utc');
    expect(time.registrationOpensAt).toBe(Date.parse('2026-09-28T17:45:00Z'));
    expect(TOURNAMENT_BETWEEN_GAMES_MS).toBe(10_000);
    expect(scheduledStatus(time, time.registrationOpensAt - 1)).toBe('scheduled');
    expect(scheduledStatus(time, time.registrationOpensAt)).toBe('registration');
    expect(scheduledStatus(time, time.startsAt - 1)).toBe('registration');
    expect(scheduledStatus(time, time.startsAt)).toBe('scheduled');
  });

  it('parses only canonical tournament ids', () => {
    expect(parseTournamentId(tournamentId('2026-09-28', 'est'))).toEqual({ date: '2026-09-28', slot: 'est' });
    for (const bad of ['tournament:2026-02-30:est', 'tournament:2026-09-28:pst', 'daily:2026-09-28:ultra', 'tournament:2026-09-28:est:x', 7]) {
      expect(parseTournamentId(bad)).toBeNull();
    }
    expect(isTournamentDate('2028-02-29')).toBe(true);
    expect(isTournamentDate('2027-02-29')).toBe(false);
  });
});

describe('tournament seeding and brackets', () => {
  it('seeds by rating, then experience, then registration order', () => {
    const seeded = seedEntrants([
      { name: 'a', rating: 1500, ratedMatches: 0, registeredAt: 1 },
      { name: 'b', rating: 1600, ratedMatches: 3, registeredAt: 2 },
      { name: 'c', rating: 1500, ratedMatches: 4, registeredAt: 3 },
      { name: 'd', rating: 1500, ratedMatches: 0, registeredAt: 0 },
    ]);
    expect(seeded.map((entrant) => entrant.name)).toEqual(['b', 'c', 'd', 'a']);
  });

  it('uses standard placement so the top two seeds can only meet in the final', () => {
    expect(seedPlacement(2)).toEqual([1, 2]);
    expect(seedPlacement(4)).toEqual([1, 4, 2, 3]);
    expect(seedPlacement(8)).toEqual([1, 8, 4, 5, 2, 7, 3, 6]);
    const sixteen = seedPlacement(16);
    expect(new Set(sixteen).size).toBe(16);
    for (let index = 0; index < 16; index += 2) expect(sixteen[index]! + sixteen[index + 1]!).toBe(17);
    expect(sixteen.indexOf(1) < 8).not.toBe(sixteen.indexOf(2) < 8);
  });

  it.each([
    [2, 2, 1, 0], [3, 4, 2, 1], [5, 8, 3, 3], [16, 16, 4, 0], [33, 64, 6, 31], [64, 64, 6, 0],
  ])('builds a %i-player bracket of size %i with %i rounds and %i byes', (entrants, size, rounds, byes) => {
    expect(bracketSize(entrants)).toBe(size);
    const bracket = createBracket(entrants);
    expect(bracket.rounds).toBe(rounds);
    expect(bracket.matches).toHaveLength(size - 1);
    const first = bracket.matches.filter((match) => match.round === 1);
    expect(first.filter((match) => match.end === 'bye')).toHaveLength(byes);
    expect(first.some((match) => match.players.every((player) => player === TOURNAMENT_EMPTY))).toBe(false);
    const byeWinners = first.filter((match) => match.end === 'bye').map((match) => match.players[match.winner!]);
    expect(byeWinners.sort((left, right) => left! - right!)).toEqual(Array.from({ length: byes }, (_, index) => index));
    const placed = first.flatMap((match) => match.players).filter((player) => player !== TOURNAMENT_EMPTY);
    expect(new Set(placed).size).toBe(entrants);
  });

  it('rejects brackets outside 2-64 entrants', () => {
    for (const entrants of [0, 1, 65, 2.5]) expect(() => createBracket(entrants)).toThrow();
  });

  it('advances winners, fills later rounds and names the champion', () => {
    let bracket = createBracket(4);
    expect(findMatch(bracket, 'r2m0')!.players).toEqual([null, null]);
    bracket = play(bracket, 'r1m0', 0);
    expect(findMatch(bracket, 'r2m0')!.players).toEqual([0, null]);
    bracket = play(bracket, 'r1m1', 1);
    expect(findMatch(bracket, 'r2m0')!.status).toBe('ready');
    expect(findMatch(bracket, 'r2m0')!.players).toEqual([0, 2]);
    expect(isBracketFinished(bracket)).toBe(false);
    bracket = play(bracket, 'r2m0', 1);
    expect(isBracketFinished(bracket)).toBe(true);
    expect(bracketChampion(bracket)).toBe(2);
    expect(entrantMatch(bracket, 0)!.id).toBe('r2m0');
  });

  it('gives the other finalist a bye when both players of a semifinal no-show, and no champion when nobody remains', () => {
    let bracket = createBracket(4);
    bracket = replaceMatch(bracket, forfeitMatch(findMatch(bracket, 'r1m0')!, [0, 1]));
    expect(findMatch(bracket, 'r2m0')!.players[0]).toBe(TOURNAMENT_EMPTY);
    bracket = play(bracket, 'r1m1', 0);
    expect(findMatch(bracket, 'r2m0')!.end).toBe('bye');
    expect(bracketChampion(bracket)).toBe(1);

    let empty = createBracket(2);
    empty = replaceMatch(empty, forfeitMatch(findMatch(empty, 'r1m0')!, [0, 1]));
    expect(isBracketFinished(empty)).toBe(true);
    expect(bracketChampion(empty)).toBeNull();
  });

  it('marks only the semifinal and final rounds as watchable', () => {
    expect(isWatchableRound(1, 1)).toBe(true);
    expect(isWatchableRound(1, 2)).toBe(true);
    expect(isWatchableRound(1, 3)).toBe(false);
    expect(isWatchableRound(2, 3)).toBe(true);
    expect(isWatchableRound(4, 6)).toBe(false);
    expect(isWatchableRound(5, 6)).toBe(true);
  });
});

describe('tournament series', () => {
  const ready = (): TournamentMatch => findMatch(createBracket(2), 'r1m0')!;

  it('needs two game wins and replays draws', () => {
    let match = recordGame(ready(), { winner: 0, scores: [5, 1] });
    match = recordGame(match, { winner: null, scores: [3, 3] });
    expect(match.status).toBe('playing');
    match = recordGame(match, { winner: 1, scores: [1, 9] });
    expect(match.wins).toEqual([1, 1]);
    match = recordGame(match, { winner: 1, scores: [0, 4] });
    expect(match).toMatchObject({ status: 'done', winner: 1, end: 'played' });
    expect(recordGame(match, { winner: 0, scores: [1, 0] })).toBe(match);
  });

  it('keeps each game\'s private lines through later games and bracket resolution, and older games without them', () => {
    let match = recordGame(ready(), { winner: 0, scores: [5, 1] });
    match = recordGame(match, { winner: 0, scores: [6, 2], lines: [12, 3] });
    expect(match.games).toEqual([{ winner: 0, scores: [5, 1] }, { winner: 0, scores: [6, 2], lines: [12, 3] }]);
    const bracket = resolveBracket({ ...createBracket(2), matches: [match] });
    expect(findMatch(bracket, 'r1m0')!.games[1]!.lines).toEqual([12, 3]);
  });

  it('settles a series stuck on draws by wins, then total score, then seed', () => {
    let drawn = ready();
    for (let game = 0; game < TOURNAMENT_MAX_GAMES; game++) drawn = recordGame(drawn, { winner: null, scores: [game === 0 ? 7 : 1, 1] });
    expect(drawn).toMatchObject({ status: 'done', winner: 0, end: 'cap' });
    let level = ready();
    for (let game = 0; game < TOURNAMENT_MAX_GAMES; game++) level = recordGame(level, { winner: null, scores: [2, 2] });
    expect(level).toMatchObject({ status: 'done', winner: 0, end: 'cap' });
  });

  it('awards walkovers and double no-shows', () => {
    expect(forfeitMatch(ready(), [0])).toMatchObject({ status: 'done', winner: 1, end: 'walkover' });
    expect(forfeitMatch(ready(), [1])).toMatchObject({ status: 'done', winner: 0, end: 'walkover' });
    expect(forfeitMatch(ready(), [0, 1])).toMatchObject({ status: 'done', winner: null, end: 'noShow' });
    const done = forfeitMatch(ready(), [1]);
    expect(forfeitMatch(done, [0])).toBe(done);
  });

  it('decides a game by survival, then elimination tick, then score at the cap', () => {
    const alive = { survived: true, elapsedTicks: TOURNAMENT_GAME_TICKS, score: 10 };
    const dead = { survived: false, elapsedTicks: 900, score: 5000 };
    expect(tournamentGameWinner(alive, dead)).toBe(0);
    expect(tournamentGameWinner(dead, alive)).toBe(1);
    expect(tournamentGameWinner(dead, { ...dead, elapsedTicks: 901 })).toBe(1);
    expect(tournamentGameWinner(dead, { ...dead, score: 1 })).toBeNull();
    expect(tournamentGameWinner(alive, { ...alive, score: 11 })).toBe(1);
    expect(tournamentGameWinner(alive, { ...alive })).toBeNull();
  });
});

describe('tournament ratings', () => {
  it('uses a larger factor for the first ten rated matches', () => {
    expect(eloFactor(0)).toBe(48);
    expect(eloFactor(9)).toBe(48);
    expect(eloFactor(10)).toBe(32);
  });

  it('moves equal ratings by half the factor and conserves points between equal factors', () => {
    expect(eloExpected(1500, 1500)).toBe(0.5);
    expect(eloUpdate({ rating: 1500, ratedMatches: 0 }, { rating: 1500, ratedMatches: 0 })).toEqual({ winner: 1524, loser: 1476 });
    expect(eloUpdate({ rating: 1500, ratedMatches: 20 }, { rating: 1500, ratedMatches: 20 })).toEqual({ winner: 1516, loser: 1484 });
    const upset = eloUpdate({ rating: 1200, ratedMatches: 20 }, { rating: 1800, ratedMatches: 20 });
    expect(upset.winner - 1200).toBe(1800 - upset.loser);
    expect(upset.winner - 1200).toBeGreaterThan(30);
  });

  it('never drops below the rating floor', () => {
    expect(eloUpdate({ rating: 3000, ratedMatches: 0 }, { rating: TOURNAMENT_MIN_RATING, ratedMatches: 0 }).loser).toBe(TOURNAMENT_MIN_RATING);
  });
});

describe('tournament War time cap', () => {
  const config = (timeCapTicks?: number) => localMatchConfig({
    matchMode: 'versusWar', gameMode: 'marathon', seed: 7, playerCount: 2, powers: false,
    ...(timeCapTicks === undefined ? {} : { timeCapTicks }),
  });

  it('ends a capped War match exactly at the cap with both players surviving', () => {
    const match = new Match(config(30));
    let result = match.advance();
    while (!result.snapshot.finished) result = match.advance();
    expect(result.snapshot.tick).toBe(30);
    expect(result.snapshot.outcome.results.every((entry) => entry.survived)).toBe(true);
  });

  it('keeps capped games off the ordinary leaderboards and rejects other modes', () => {
    expect(scoreScopeFor(config(TOURNAMENT_GAME_TICKS))).toBeNull();
    expect(scoreScopeFor(config())).not.toBeNull();
    expect(() => new Match({ ...config(), gameMode: 'ultra', timeCapTicks: 60 })).toThrow();
    expect(() => new Match({ ...localMatchConfig({ matchMode: 'solo', gameMode: 'marathon', seed: 1, playerCount: 1 }), timeCapTicks: 60 })).toThrow();
    expect(() => new Match(config(0))).toThrow();
  });
});

describe('tournament final replays', () => {
  // Built the way a tournament room builds its games: public names and each player's rotation mode.
  function roomConfig(): MatchConfig {
    const config = localMatchConfig({
      matchId: 'game-1', matchMode: 'versusWar', gameMode: 'marathon', seed: 4242, playerCount: 2, powers: false,
      timeCapTicks: 600, gameConfig: DEFAULT_GAME_CONFIG,
    });
    for (const board of config.boards) for (const player of board.players) {
      player.local = false;
      player.name = player.seat === 0 ? 'Ada T.' : 'Grace T.';
      player.config = { ...DEFAULT_GAME_CONFIG, rotationMode: player.seat === 0 ? 'srs' : 'stable' };
    }
    return config;
  }

  function playedGame() {
    const config = roomConfig();
    const match = new Match(config);
    const recorder = new MatchReplayRecorder(config);
    match.setRecorder(recorder);
    for (let tick = 1; !match.snapshot().finished; tick++) {
      if (tick % 6 === 0) match.enqueue('p2', ['hardDrop']);
      if (tick % 9 === 0) match.enqueue('p1', ['moveLeft', 'rotateCw']);
      match.advance();
    }
    return { match, replay: recorder.finish(match.snapshot().tick) };
  }

  it('stores only what rebuilds the exact game, which replays to the same boards', () => {
    const { match, replay } = playedGame();
    const recording = tournamentReplayRecording(replay)!;
    expect(recording).toMatchObject({ seed: 4242, timeCapTicks: 600, totalTicks: match.snapshot().tick });
    expect(recording.players.map((player) => player.rotationMode)).toEqual(['srs', 'stable']);
    expect(JSON.stringify(recording)).not.toContain('Ada');
    const published = {
      tournamentId: tournamentId('2026-09-28', 'jst'), matchId: 'r1m0', round: 1, game: 0, games: 2,
      names: ['Ada T.', 'Grace T.'], winner: 0, scores: [10, 0], ...recording,
    };
    expect(isTournamentReplay(published)).toBe(true);
    const rebuilt = tournamentMatchReplay(published);
    expect(rebuilt.config.boards.map((board) => board.players[0]!.name)).toEqual(['Ada T.', 'Grace T.']);
    expect(matchFingerprint(playMatchReplay(rebuilt))).toBe(matchFingerprint(match));

    for (const broken of [
      { ...published, version: 99 },
      { ...published, game: 2 },
      { ...published, matchId: 'r2m0' },
      { ...published, players: [...published.players, published.players[0]] },
      { ...published, players: [{ rotationMode: 'srs', softDropMultiplier: 5 }, published.players[1]] },
      { ...published, totalTicks: 900 },
      { ...published, frames: [...published.frames].reverse() },
      { ...published, frames: [{ tick: 1, playerId: 'p3', actions: ['hardDrop'] }] },
    ]) expect(isTournamentReplay(broken)).toBe(false);
  });

  it('refuses recordings of games a tournament never plays', () => {
    const { replay } = playedGame();
    const { timeCapTicks: _cap, ...uncapped } = replay.config;
    expect(tournamentReplayRecording({ ...replay, config: uncapped })).toBeNull();
    expect(tournamentReplayRecording({ ...replay, config: { ...replay.config, boards: replay.config.boards.map((board) => ({ ...board, powers: true })) } })).toBeNull();
    expect(tournamentReplayRecording({ ...replay, config: { ...replay.config, gameMode: 'cosmic' } })).toBeNull();
  });
});
