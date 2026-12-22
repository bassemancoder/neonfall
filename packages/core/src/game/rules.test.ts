import { describe, expect, it } from 'vitest';
import { createGameMode, GAME_MODE_IDS, type GameModeId } from '../engine/modes';
import { createClearCounts } from '../engine/types';
import type { BoardSimulation } from './BoardSimulation';
import { Match, supportsMatchGameMode } from './Match';
import { coopMatchConfig, localMatchConfig, versusMatchConfig, type LocalMatchRequest } from './MatchFactory';
import { collectResults, rankByMode } from './rules/MatchRules';
import { CoopRules, createMatchRules, SoloRules, VersusRules } from './rules';

function versus(playerCount: number, gameMode: GameModeId = 'marathon') {
  return new Match(versusMatchConfig({ gameMode, seed: 11, playerCount }));
}

function advance(match: Match, ticks: number): void {
  for (let i = 0; i < ticks; i++) match.advance();
}

function topOut(match: Match, playerId: string): void {
  for (let i = 0; i < 800 && !match.boardForPlayer(playerId)?.finished; i++) {
    match.enqueue(playerId, ['hardDrop']);
    match.advance();
  }
}

describe('rules registry', () => {
  it('maps each match mode to its rules', () => {
    expect(createMatchRules('solo')).toBeInstanceOf(SoloRules);
    expect(createMatchRules('coop')).toBeInstanceOf(CoopRules);
    expect(createMatchRules('versus')).toBeInstanceOf(VersusRules);
    expect(createMatchRules('versusWar')).toBeInstanceOf(VersusRules);
  });

  it('flags war as a versus variant', () => {
    expect((createMatchRules('versusWar') as VersusRules).war).toBe(true);
    expect((createMatchRules('versus') as VersusRules).war).toBe(false);
  });
});

describe('ranking follows the game mode', () => {
  const results = [
    { playerId: 'a', lines: 40, elapsedTicks: 900, score: 100, survived: false },
    { playerId: 'b', lines: 40, elapsedTicks: 600, score: 50, survived: false },
    { playerId: 'c', lines: 12, elapsedTicks: 1200, score: 900, survived: true },
  ].map((partial) => ({
    name: partial.playerId,
    boardId: 'b',
    rank: 0,
    level: 1,
    piecesPlaced: 0,
    attackSent: 0,
    garbageSent: 0,
    garbageReceived: 0,
    status: 'gameOver' as const,
    endReason: null,
    clears: createClearCounts(),
    eliminated: false,
    ...partial,
  }));

  it('sprint ranks finishers by time', () => {
    const ranked = rankByMode(results, createGameMode('sprint'));
    expect(ranked.map((r) => r.playerId)).toEqual(['b', 'a', 'c']);
  });

  it.each(['ultra', 'blitz'] as const)('%s ranks by score', (gameMode) => {
    const ranked = rankByMode(results, createGameMode(gameMode));
    expect(ranked[0]?.playerId).toBe('c');
  });

  it.each(['marathon', 'architect'] as const)('%s ranks survivors first', (gameMode) => {
    const ranked = rankByMode(results, createGameMode(gameMode));
    expect(ranked[0]?.playerId).toBe('c');
  });

  it('assigns sequential ranks', () => {
    const ranked = rankByMode(results, createGameMode('ultra'));
    expect(ranked.map((r) => r.rank)).toEqual([1, 2, 3]);
  });
});

describe('versus outcome', () => {
  it('stays unfinished while two boards are alive', () => {
    const match = versus(2);
    advance(match, 30);
    expect(match.outcome().finished).toBe(false);
    expect(match.outcome().winnerId).toBeNull();
  });

  it('names a winner once only one board is standing', () => {
    const match = versus(2);
    advance(match, 1);
    topOut(match, 'p1');

    const outcome = match.outcome();
    expect(outcome.finished).toBe(true);
    expect(outcome.winnerId).toBe('p2');
  });

  it('lists one result per player', () => {
    expect(versus(3).outcome().results).toHaveLength(3);
  });

  it('reports which players survived', () => {
    const match = versus(2);
    advance(match, 1);
    topOut(match, 'p1');

    const results = match.outcome().results;
    expect(results.find((r) => r.playerId === 'p2')?.survived).toBe(true);
    expect(results.find((r) => r.playerId === 'p1')?.survived).toBe(false);
  });
});

describe('coop outcome', () => {
  it('has no winner, only contributions', () => {
    const match = new Match(
      coopMatchConfig({ gameMode: 'marathon', seed: 3, playerCount: 2, extended: true }),
    );
    advance(match, 1);
    match.enqueue('p1', ['hardDrop']);
    advance(match, 2);

    const outcome = match.outcome();
    expect(outcome.winnerId).toBeNull();
    expect(outcome.results).toHaveLength(2);
  });

  it('ranks contributors by score', () => {
    const match = new Match(
      coopMatchConfig({ gameMode: 'marathon', seed: 3, playerCount: 2, extended: true }),
    );
    advance(match, 1);
    for (let i = 0; i < 5; i++) {
      match.enqueue('p1', ['hardDrop']);
      advance(match, 2);
    }

    const [first, second] = match.outcome().results;
    expect(first!.score).toBeGreaterThanOrEqual(second!.score);
    expect(first!.rank).toBe(1);
  });
});

describe('result collection', () => {
  it('produces one entry per pilot across every board', () => {
    const match = versus(3);
    expect(collectResults(match.boards)).toHaveLength(3);
  });

  it('includes both pilots of a shared coop board', () => {
    const match = new Match(
      coopMatchConfig({ gameMode: 'marathon', seed: 3, playerCount: 3, extended: true }),
    );
    expect(collectResults(match.boards)).toHaveLength(3);
  });
});

type BoardStub = Pick<BoardSimulation, 'finished' | 'completed' | 'eliminated'>;

// Reaching a 40-line goal by hard dropping would take thousands of ticks, so the end
// conditions are exercised against board stubs instead.
function stubs(...boards: BoardStub[]): readonly BoardSimulation[] {
  return boards as unknown as readonly BoardSimulation[];
}

const playing: BoardStub = { finished: false, completed: false, eliminated: false };
const knockedOut: BoardStub = { finished: true, completed: false, eliminated: true };
const goalMet: BoardStub = { finished: true, completed: true, eliminated: false };

describe('when a versus match ends', () => {
  const war = new VersusRules(true);
  const marathon = createGameMode('marathon');
  const sprint = createGameMode('sprint');

  it('keeps an endless match alive while two players remain', () => {
    const context = { boards: stubs(playing, knockedOut, playing), mode: marathon, tick: 500 };
    expect(war.isFinished(context)).toBe(false);
  });

  it('ends an endless match when only one player is left', () => {
    const context = { boards: stubs(playing, knockedOut, knockedOut), mode: marathon, tick: 500 };
    expect(war.isFinished(context)).toBe(true);
  });

  it('ends the moment anyone reaches the line goal', () => {
    const context = { boards: stubs(playing, goalMet, playing), mode: sprint, tick: 500 };
    expect(war.isFinished(context)).toBe(true);
  });

  it('lets a lone sprint survivor finish their run', () => {
    const context = { boards: stubs(playing, knockedOut, knockedOut), mode: sprint, tick: 500 };
    expect(war.isFinished(context)).toBe(false);
  });

  it.each(['ultra', 'blitz'] as const)('ends %s on the shared clock rather than any one board', (gameMode) => {
    const mode = createGameMode(gameMode);
    const limit = mode.timeLimitTicks!;
    expect(war.isFinished({ boards: stubs(playing, playing), mode, tick: limit - 1 })).toBe(
      false,
    );
    expect(war.isFinished({ boards: stubs(playing, knockedOut), mode, tick: limit - 1 })).toBe(false);
    expect(war.isFinished({ boards: stubs(playing, playing), mode, tick: limit })).toBe(true);
  });

  it('ends as soon as nobody is left in every supported versus mode', () => {
    for (const mode of GAME_MODE_IDS.filter((id) => supportsMatchGameMode('versusWar', id)).map((id) => createGameMode(id))) {
      expect(war.isFinished({ boards: stubs(knockedOut, knockedOut), mode, tick: 5 })).toBe(true);
    }
  });

  describe('Blitz match clock', () => {
    const variants: Array<Pick<LocalMatchRequest, 'matchMode' | 'playerCount' | 'extended' | 'powers'>> = [
      { matchMode: 'solo', playerCount: 1 },
      { matchMode: 'versus', playerCount: 2 },
      { matchMode: 'versusWar', playerCount: 2 },
      { matchMode: 'versusWar', playerCount: 2, powers: true },
      { matchMode: 'coop', playerCount: 2 },
      { matchMode: 'coop', playerCount: 4, extended: true },
    ];

    it.each(variants)('finishes $matchMode with $playerCount players at exactly one minute (wide=$extended, powers=$powers)', (variant) => {
      const match = new Match(localMatchConfig({ ...variant, gameMode: 'blitz', seed: 9 }));
      advance(match, 3_599);
      expect(match.finished).toBe(false);
      match.advance();
      expect(match.finished).toBe(true);
      expect(match.outcome().results).toHaveLength(variant.playerCount);
      for (const board of match.boards) {
        expect(board.snapshot().endReason).toBe('timeUp');
        expect(board.snapshot().stats.elapsedTicks).toBe(3_600);
      }
    });

    it('lets a lone versus survivor continue to the deadline', () => {
      const match = versus(2, 'blitz');
      topOut(match, 'p1');
      expect(match.boardForPlayer('p1')?.eliminated).toBe(true);
      expect(match.finished).toBe(false);
      while (!match.finished) match.advance();
      expect(match.boardForPlayer('p2')?.snapshot().stats.elapsedTicks).toBe(3_600);
    });
  });
});

describe('three player elimination', () => {
  it.each(['marathon', 'architect'] as const)('carries on after the first %s player tops out', (gameMode) => {
    const match = versus(3, gameMode);
    advance(match, 1);
    topOut(match, 'p1');

    expect(match.boardForPlayer('p1')?.eliminated).toBe(true);
    expect(match.boardForPlayer('p1')?.completed).toBe(false);
    expect(match.finished).toBe(false);
  });

  it.each(['marathon', 'architect'] as const)('ends once a second %s player tops out', (gameMode) => {
    const match = versus(3, gameMode);
    advance(match, 1);
    topOut(match, 'p1');
    topOut(match, 'p2');

    expect(match.finished).toBe(true);
    expect(match.outcome().winnerId).toBe('p3');
  });

  it('ranks the first player out last while the match is still running', () => {
    const match = versus(4);
    advance(match, 1);
    topOut(match, 'p2');

    const results = match.outcome().results;
    expect(results.find((r) => r.playerId === 'p2')?.rank).toBe(4);
  });
});
