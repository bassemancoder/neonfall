import { describe, expect, it } from 'vitest';
import { localMatchConfig, Match, type LocalMatchRequest, type MatchConfig } from '@neonfall/core/game';
import { chillCategory, makeChillRecord, newChillAttemptId, parseChillRecord } from './chillStats';
import { hudFromMatch } from '../store';

function terminal(config: MatchConfig) {
  const snapshot = new Match(config).snapshot();
  snapshot.tick = 200;
  snapshot.finished = true;
  snapshot.outcome.finished = true;
  snapshot.boards.forEach((board, index) => {
    Object.assign(board.stats, { score: 1000 + index, lines: 10 + index, piecesPlaced: 30 + index, elapsedTicks: 100 + index });
  });
  return hudFromMatch(snapshot);
}

describe('Chill result ownership', () => {
  const base = { gameMode: 'chill' as const, chillLevel: 5, seed: 1, playerCount: 4 };

  it('persists the sole fifth human in a reordered CPU-assisted match and rejects records above capacity', () => {
    const config = localMatchConfig({ ...base, matchMode: 'versus', playerCount: 5, playerOrder: [4, 0, 1, 2, 3],
      bots: Array.from({ length: 4 }, () => ({ difficulty: 'easy' as const })) });
    const state = terminal(config);
    const record = makeChillRecord(config, state, { source: 'local' }, 'five', 123)!;
    expect(record).toMatchObject({ playerCount: 5, botCount: 4, seat: 4, score: state.boards[0]!.score });
    expect(parseChillRecord(record)).toEqual(record);
    expect(parseChillRecord({ ...record, playerCount: 6 })).toMatchObject({ playerCount: 6 });
    expect(parseChillRecord({ ...record, playerCount: 7 })).toBeNull();
    expect(makeChillRecord(config, state, { source: 'online', playerId: 'p5' }, 'five', 123)?.seat).toBe(4);
  });

  it.each([
    { matchMode: 'solo', playerCount: 1, category: 'solo' },
    { matchMode: 'coop', category: 'coop' },
    { matchMode: 'coop', extended: true, category: 'coopExtended' },
    { matchMode: 'versus', category: 'versus' },
    { matchMode: 'versusWar', category: 'versusWar' },
    { matchMode: 'versusWar', powers: true, category: 'versusWarPowers' },
    { matchMode: 'teamWar', category: 'teamWar' },
  ] as const)('groups $category by actual game type and owns canonical P1', (options) => {
    const config = localMatchConfig({ ...base, ...options, playerOrder: [2, 3, 1, 0] });
    const state = terminal(config);
    const record = makeChillRecord(config, state, { source: 'local' }, 'attempt', 123)!;
    const ownerBoard = state.boards.find((board) => board.players.some((player) => player.playerId === 'p1'))!;
    expect(record).toMatchObject({ category: options.category, level: 5, seat: 0, score: ownerBoard.score,
      lines: ownerBoard.lines, piecesPlaced: ownerBoard.piecesPlaced, elapsedTicks: ownerBoard.elapsedTicks, matchTicks: 200 });
    expect(record.team).toBe(options.matchMode === 'teamWar' ? 'B' : null);
    expect(chillCategory(config)).toBe(options.category);
  });

  it.each(['coop', 'versus', 'versusWar', 'teamWar'] as const)('uses the first human when P1 is a CPU in %s', (matchMode) => {
    const config = localMatchConfig({ ...base, matchMode, playerOrder: [3, 2, 1, 0],
      bots: [{ difficulty: 'easy' }, { difficulty: 'normal' }, null, { difficulty: 'hard' }] });
    const state = terminal(config);
    const record = makeChillRecord(config, state, { source: 'local' }, 'attempt', 123)!;
    expect(record.seat).toBe(2);
    expect(record.botCount).toBe(3);
    expect(record.score).toBe(state.boards.find((board) => board.players.some((player) => player.playerId === 'p3'))!.score);
    expect(config.boards.flatMap((board) => board.players).map((player) => player.seat)).toEqual([3, 2, 1, 0]);
  });

  it('uses the online owned team, never the host, winner or a spectator fallback', () => {
    const config = localMatchConfig({ ...base, matchMode: 'teamWar' });
    const state = terminal(config);
    state.outcome!.winnerTeamId = 'b1';
    expect(makeChillRecord(config, state, { source: 'online', playerId: 'p4' }, 'ignored', 123))
      .toMatchObject({ id: `online:${config.matchId}:p4`, team: 'B', seat: 3, score: 1001 });
    for (const playerId of [null, 'watcher', 'missing']) {
      expect(makeChillRecord(config, state, { source: 'online', playerId }, 'attempt', 123)).toBeNull();
    }
  });

  it.each(['p1', 'p3', 'p4'])('retains human ownership and match-wide substitution metadata for %s', (playerId) => {
    const config = localMatchConfig({ ...base, matchMode: 'teamWar' });
    const state = terminal(config);
    state.boards.flatMap((board) => board.players).find((player) => player.playerId === playerId)!.botAssisted = true;
    const record = makeChillRecord(config, state, { source: 'online', playerId: 'p4' }, 'ignored', 123)!;
    expect(record).toMatchObject({ seat: 3, team: 'B', score: 1001, botCount: 0, substituteAssisted: true });
    expect(parseChillRecord(record)).toEqual(record);
    expect(parseChillRecord({ ...record, substituteAssisted: 'yes' })).toBeNull();
    const { substituteAssisted: _assisted, ...legacy } = record;
    expect(parseChillRecord(legacy)).toEqual(legacy);
  });

  it('rejects bot-only, unfinished, stale and ordinary matches', () => {
    const request: LocalMatchRequest = { ...base, matchMode: 'versus' };
    const config = localMatchConfig(request);
    const state = terminal(config);
    for (const changed of [{ finished: false }, { matchId: 'old' }, { gameMode: 'marathon' as const }, { outcome: null }]) {
      expect(makeChillRecord(config, { ...state, ...changed }, { source: 'local' }, 'attempt', 123)).toBeNull();
    }
    const bots = localMatchConfig({ ...request, bots: Array.from({ length: 4 }, () => ({ difficulty: 'easy' as const })) });
    expect(makeChillRecord(bots, terminal(bots), { source: 'local' }, 'attempt', 123)).toBeNull();
    const { chillLevel: _chillLevel, ...ordinaryRequest } = request;
    const ordinary = localMatchConfig({ ...ordinaryRequest, gameMode: 'marathon' });
    expect(makeChillRecord(ordinary, terminal(ordinary), { source: 'local' }, 'attempt', 123)).toBeNull();
  });

  it('keeps repeated local seeds distinct and omits extra fields from persisted summaries', () => {
    const config = localMatchConfig({ ...base, matchMode: 'solo', playerCount: 1 });
    const state = terminal(config);
    const first = makeChillRecord(config, state, { source: 'local' }, newChillAttemptId(), 123)!;
    const second = makeChillRecord(config, state, { source: 'local' }, newChillAttemptId(), 123)!;
    expect(first.id).not.toBe(second.id);
    expect(parseChillRecord({ ...first, privateField: 'never keep' })).toEqual(first);
    for (const invalid of [{ level: 0 }, { score: Infinity }, { elapsedTicks: 201 }, { botCount: 1 }, { team: 'A' }, { at: Number.MAX_SAFE_INTEGER }]) {
      expect(parseChillRecord({ ...first, ...invalid })).toBeNull();
    }
  });
});