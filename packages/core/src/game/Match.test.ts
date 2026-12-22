import { describe, expect, it, vi } from 'vitest';
import type { InputAction } from '../engine/actions';
import { EXTENDED_BOARD, STANDARD_BOARD } from '../engine/constants';
import { DEFAULT_GAME_CONFIG } from '../engine/types';
import { GAME_MODE_IDS } from '../engine/modes';
import { Match, type MatchConfig } from './Match';
import { coopMatchConfig, localMatchConfig, soloMatchConfig, teamWarMatchConfig, versusMatchConfig } from './MatchFactory';
import { MatchReplayRecorder } from './MatchReplay';

function advance(match: Match, ticks: number): void {
  for (let i = 0; i < ticks; i++) match.advance();
}

function versus(playerCount: number, war = false): Match {
  return new Match(versusMatchConfig({ gameMode: 'marathon', seed: 4242, playerCount, war }));
}

function coop(playerCount: number, extended = true): Match {
  return new Match(coopMatchConfig({ gameMode: 'marathon', seed: 4242, playerCount, extended }));
}

describe('match shapes', () => {
  it.each(GAME_MODE_IDS)('applies projected geometry independently of %s rules', (gameMode) => {
    const match = new Match(soloMatchConfig({
      gameMode,
      seed: 19,
      blockGeometry: 'projected3d',
      ...(gameMode === 'chill' ? { chillLevel: 5 } : {}),
    }));
    match.advance();
    const before = match.snapshot();
    expect(before.blockGeometry).toBe('projected3d');
    expect(before.boards[0]!.pilots[0]!.active?.projectedOrientation).toBe(0);

    match.enqueue('p1', ['tilt']);
    match.advance();
    expect(match.snapshot().boards[0]!.pilots[0]!.active?.projectedOrientation).not.toBe(0);
  });

  it('ignores Tilt in planar play and resets projected orientation through Hold', () => {
    const planar = new Match(soloMatchConfig({ gameMode: 'marathon', seed: 27 }));
    const control = new Match(soloMatchConfig({ gameMode: 'marathon', seed: 27 }));
    planar.advance();
    control.advance();
    planar.enqueue('p1', ['tilt']);
    expect(planar.advance()).toEqual(control.advance());
    expect(planar.snapshot()).toEqual(control.snapshot());

    const projected = new Match(soloMatchConfig({
      gameMode: 'marathon', seed: 27, blockGeometry: 'projected3d',
    }));
    projected.advance();
    const held = projected.snapshot().boards[0]!.pilots[0]!.active!.type;
    projected.enqueue('p1', ['tilt']);
    projected.advance();
    projected.enqueue('p1', ['hold']);
    projected.advance();
    const pilot = projected.snapshot().boards[0]!.pilots[0]!;
    expect(pilot.hold).toBe(held);
    expect(pilot.active?.projectedOrientation).toBe(0);
  });

  it('accepts configured CPU seats in projected matches', () => {
    const request = {
      gameMode: 'marathon' as const,
      seed: 7,
      playerCount: 2,
      bots: [{ difficulty: 'easy' as const }, null],
    };
    expect(() => new Match(versusMatchConfig({ ...request, blockGeometry: 'projected3d' }))).not.toThrow();
    expect(() => new Match(versusMatchConfig(request))).not.toThrow();
  });

  it('solo is one board with one pilot', () => {
    const match = new Match(soloMatchConfig({ gameMode: 'marathon', seed: 1 }));
    expect(match.boards).toHaveLength(1);
    expect(match.players).toHaveLength(1);
  });

  it('versus is one board per player', () => {
    for (const count of [2, 3, 4, 5]) {
      const match = versus(count);
      expect(match.boards).toHaveLength(count);
      for (const board of match.boards) expect(board.players).toHaveLength(1);
    }
  });

  it('coop is one board shared by every player', () => {
    for (const count of [2, 3, 4, 5]) {
      const match = coop(count);
      expect(match.boards).toHaveLength(1);
      expect(match.boards[0]!.players).toHaveLength(count);
    }
  });

  it('coop can use the standard or extended board', () => {
    expect(coop(2, false).snapshot().boards[0]!.dimensions.width).toBe(STANDARD_BOARD.width);
    expect(coop(2, true).snapshot().boards[0]!.dimensions.width).toBe(EXTENDED_BOARD.width);
  });

  it('coop runs without a clear delay', () => {
    expect(coop(2).snapshot().boards[0]!.clearDelay).toBe(0);
  });

  it('rejects a match with no boards', () => {
    const empty: MatchConfig = {
      matchId: 'empty',
      matchMode: 'solo',
      gameMode: 'marathon',
      seed: 1,
      boards: [],
    };
    expect(() => new Match(empty)).toThrow();
  });
});

describe('local match selection', () => {
  it.each([
    { matchMode: 'solo', playerCount: 1 },
    { matchMode: 'coop', playerCount: 2 },
    { matchMode: 'coop', playerCount: 4, extended: true },
    { matchMode: 'versus', playerCount: 4 },
    { matchMode: 'versusWar', playerCount: 2 },
    { matchMode: 'versusWar', playerCount: 4, powers: true },
    { matchMode: 'teamWar', playerCount: 4, playerOrder: [2, 3, 0, 1] },
  ] as const)('keeps Cosmic deterministic through $matchMode factories, steps and reset', (request) => {
    const config = localMatchConfig({ ...request, gameMode: 'cosmic', seed: 7 });
    expect(config.gameMode).toBe('cosmic');
    const stepped = new Match(config);
    const live = new Match(config);
    const initial = live.snapshot();
    let impacts = 0;
    for (let tick = 1; tick <= 1100; tick++) {
      if (tick === 10) for (const player of live.players) {
        stepped.enqueue(player.id, ['hardDrop']);
        live.enqueue(player.id, ['hardDrop']);
      }
      const events = stepped.step();
      const result = live.advance();
      expect(events).toEqual(result.events);
      impacts += events.flatMap((board) => board.events).filter((event) => event.kind === 'cosmicImpact').length;
      if ([1, 900, 944, 945, 1100].includes(tick)) expect(stepped.snapshot()).toEqual(result.snapshot);
    }
    expect(impacts).toBe(config.boards.length);
    live.reset();
    expect(live.snapshot()).toEqual(initial);
    const repeated = new Match(config);
    for (let tick = 1; tick <= 945; tick++) {
      expect(live.step()).toEqual(repeated.step());
    }
    expect(live.snapshot()).toEqual(repeated.snapshot());
  });

  it('gives Cosmic wells independent hazards but the same initial pieces', () => {
    const config = versusMatchConfig({ gameMode: 'cosmic', seed: 7, playerCount: 4, playerOrder: [3, 1, 0, 2] });
    const match = new Match(config);
    const opening = match.snapshot().boards;
    expect(opening.every((board) => JSON.stringify(board.pilots[0].next) === JSON.stringify(opening[0].pilots[0].next))).toBe(true);
    for (const player of match.players) match.enqueue(player.id, ['hardDrop']);
    advance(match, 900);
    const warnings = match.snapshot().boards.map((board) => board.cosmicWarning);
    expect(warnings.every((warning) => warning?.impactTick === 945)).toBe(true);
    expect(new Set(warnings.map((warning) => JSON.stringify(warning))).size).toBe(4);
    match.reset();
    for (const player of match.players) match.enqueue(player.id, ['hardDrop']);
    advance(match, 900);
    expect(match.snapshot().boards.map((board) => board.cosmicWarning)).toEqual(warnings);
  });

  it('clears a surviving Cosmic well warning when the competitive match finishes', () => {
    const match = new Match(versusMatchConfig({ gameMode: 'cosmic', seed: 7, playerCount: 2 }));
    for (const player of match.players) match.enqueue(player.id, ['hardDrop']);
    advance(match, 900);
    expect(match.snapshot().boards.every((board) => board.cosmicWarning)).toBe(true);
    for (let attempt = 0; attempt < 40 && !match.finished; attempt++) {
      match.enqueue('p2', ['hardDrop']);
      match.advance();
    }
    expect(match.finished).toBe(true);
    expect(match.snapshot().boards[0].status).toBe('playing');
    expect(match.snapshot().boards.every((board) => board.cosmicWarning === null)).toBe(true);
  });

  it.each(['solo', 'coop', 'versus', 'versusWar', 'teamWar'] as const)(
    'uses one selected Chill level on every %s board', (matchMode) => {
      const request = { gameMode: 'chill' as const, seed: 1, matchMode, playerCount: matchMode === 'solo' ? 1 : 4 };
      const config = localMatchConfig({ ...request, chillLevel: 7 });
      const match = new Match(config);
      expect(config.gameMode).toBe('chill');
      expect(config.chillLevel).toBe(7);
      expect(match.snapshot().boards.every((board) => board.stats.level === 7)).toBe(true);
      advance(match, 30);
      expect(match.snapshot().boards.every((board) => board.stats.level === 7)).toBe(true);
      match.reset();
      expect(match.snapshot().boards.every((board) => board.stats.level === 7)).toBe(true);
      expect(localMatchConfig(request).chillLevel).toBe(1);
      expect(() => localMatchConfig({ ...request, chillLevel: 21 })).toThrow();
      expect(() => localMatchConfig({ ...request, gameMode: 'marathon', chillLevel: 7 })).toThrow();
    },
  );

  it('rejects fixed levels on non-Chill matches and duration overrides on Chill', () => {
    const config = soloMatchConfig({ gameMode: 'chill', seed: 1, chillLevel: 5 });
    expect(() => new Match({ ...config, gameMode: 'marathon' })).toThrow();
    expect(() => new Match({ ...config, maxDurationTicks: 100 })).toThrow();
    expect(() => new Match({ ...config, chillLevel: 0 })).toThrow();
    expect(() => new Match({ ...teamWarMatchConfig({ gameMode: 'chill', seed: 1, playerCount: 4 }), gameMode: 'ultra' })).toThrow();
  });

  it('builds two standard teams without changing control seats', () => {
    const config = localMatchConfig({
      gameMode: 'blitz', seed: 1, matchMode: 'teamWar', playerCount: 4,
      playerOrder: [0, 2, 1, 3], powers: true, extended: true,
      bots: [null, { kind: 'heuristic', difficulty: 'normal' }],
    });
    expect(config.gameMode).toBe('marathon');
    expect(config.boards.map((board) => board.players.map((player) => player.seat)))
      .toEqual([[0, 2], [1, 3]]);
    for (const board of config.boards) {
      expect(board.dimensions).toEqual(STANDARD_BOARD);
      expect(board.clearDelayTicks).toBe(0);
      expect(board.powers).toBeUndefined();
    }
    const match = new Match(config);
    expect(match.boardForPlayer('p2')?.id).toBe('b2');
    expect(match.snapshot().boards[0].pilots.map((pilot) => pilot.next))
      .toEqual(match.snapshot().boards[1].pilots.map((pilot) => pilot.next));
  });

  it.each([1, 2, 3, 5])('rejects Team War with %s players', (playerCount) => {
    expect(() => localMatchConfig({
      gameMode: 'marathon', seed: 1, matchMode: 'teamWar', playerCount,
    })).toThrow('four players');
  });

  it('falls back to solo for a single player', () => {
    const config = localMatchConfig({
      gameMode: 'marathon',
      seed: 1,
      matchMode: 'versus',
      playerCount: 1,
    });
    expect(config.matchMode).toBe('solo');
  });

  it('builds versus, war and coop from the same request', () => {
    const base = { gameMode: 'marathon' as const, seed: 1, playerCount: 2 };
    expect(localMatchConfig({ ...base, matchMode: 'versus' }).boards).toHaveLength(2);
    expect(localMatchConfig({ ...base, matchMode: 'versusWar' }).matchMode).toBe('versusWar');
    expect(localMatchConfig({ ...base, matchMode: 'coop' }).boards).toHaveLength(1);
  });
});

describe('shared piece sequence', () => {
  it('deals every versus board the same pieces', () => {
    const boards = versus(3).snapshot().boards;
    const first = boards[0]!.pilots[0]!.next;
    for (const board of boards.slice(1)) {
      expect(board.pilots[0]!.next).toEqual(first);
    }
  });

  it('keeps versus boards aligned while they play identically', () => {
    const match = versus(2);
    advance(match, 200);

    const [a, b] = match.snapshot().boards;
    expect(Array.from(b!.cells)).toEqual(Array.from(a!.cells));
  });

  it('gives different matches different sequences when seeds differ', () => {
    const a = new Match(soloMatchConfig({ gameMode: 'marathon', seed: 1 }));
    const b = new Match(soloMatchConfig({ gameMode: 'marathon', seed: 2 }));
    expect(a.snapshot().boards[0]!.pilots[0]!.next).not.toEqual(
      b.snapshot().boards[0]!.pilots[0]!.next,
    );
  });
});

describe('input routing', () => {
  it('routes versus input to the right board', () => {
    const match = versus(2);
    advance(match, 1);

    const before = match.snapshot().boards.map((board) => board.pilots[0]!.active!.x);
    match.enqueue('p1', ['moveLeft']);
    match.advance();

    const after = match.snapshot().boards;
    expect(after[0]!.pilots[0]!.active!.x).toBe((before[0] as number) - 1);
    expect(after[1]!.pilots[0]!.active!.x).toBe(before[1]);
  });

  it('routes coop input to the right pilot on the shared board', () => {
    const match = coop(2);
    advance(match, 1);

    const before = match.snapshot().boards[0]!.pilots.map((pilot) => pilot.active!.x);
    match.enqueue('p2', ['moveLeft']);
    match.advance();

    const after = match.snapshot().boards[0]!.pilots;
    expect(after[0]!.active!.x).toBe(before[0]);
    expect(after[1]!.active!.x).toBe((before[1] as number) - 1);
  });

  it('ignores input for an unknown player', () => {
    const match = versus(2);
    expect(() => match.enqueue('nobody', ['hardDrop'])).not.toThrow();
  });

  it('finds the board a player sits at', () => {
    const match = coop(3);
    expect(match.boardForPlayer('p3')?.id).toBe('b1');
    expect(match.boardForPlayer('missing')).toBeUndefined();
  });
});

describe('match progression', () => {
  it('advances every board on the same tick', () => {
    const match = versus(3);
    advance(match, 50);

    const snapshot = match.snapshot();
    expect(snapshot.tick).toBe(50);
    for (const board of snapshot.boards) expect(board.tick).toBe(50);
  });

  it('reports events per board', () => {
    const match = versus(2);
    const { events } = match.advance();

    expect(events).toHaveLength(2);
    expect(events.map((entry) => entry.boardId).sort()).toEqual(['b1', 'b2']);
  });

  it('resets every board', () => {
    const match = versus(2);
    advance(match, 100);
    match.reset();

    const snapshot = match.snapshot();
    expect(snapshot.tick).toBe(0);
    for (const board of snapshot.boards) expect(board.stats.piecesPlaced).toBe(0);
  });
});

describe('snapshot construction', () => {
  const request = { gameMode: 'marathon' as const, seed: 4242, playerCount: 4 };
  const configurations = [
    { name: 'solo', config: soloMatchConfig(request) },
    { name: 'versus', config: versusMatchConfig(request) },
    { name: 'war with powers', config: versusMatchConfig({ ...request, war: true, powers: true }) },
    { name: 'coop', config: coopMatchConfig(request) },
    { name: 'wide coop', config: coopMatchConfig({ ...request, extended: true }) },
    { name: 'team war', config: teamWarMatchConfig(request) },
  ];

  describe.each(['srs', 'stable'] as const)('headless %s stepping', (rotationMode) => {
    it.each(configurations)('preserves $name events, recordings, and final state', ({ config }) => {
      const configured = structuredClone(config);
      for (const board of configured.boards) {
        for (const player of board.players) player.config = { ...DEFAULT_GAME_CONFIG, ...player.config, rotationMode };
      }
      const ordinary = new Match(configured);
      const headless = new Match(configured);
      const originalRecorder = new MatchReplayRecorder(configured);
      const headlessRecorder = new MatchReplayRecorder(configured);
      ordinary.setRecorder(originalRecorder);
      headless.setRecorder(headlessRecorder);
      const snapshot = vi.spyOn(headless, 'snapshot');
      const players = configured.boards.flatMap((board) => board.players);
      for (let tick = 1; tick <= 600; tick++) {
        for (const [index, player] of players.entries()) {
          const actions: InputAction[] = [];
          if (tick % 7 === index) actions.push('rotateCw');
          if (tick % 13 === index) actions.push('rotateCcw');
          if (tick % 17 === index) actions.push('rotateFlip');
          if (tick % 5 === index) actions.push(index % 2 === 0 ? 'moveLeft' : 'moveRight');
          if (tick % 23 === index) actions.push('hold');
          if (tick % 31 === index) actions.push('hardDrop', 'hardDrop');
          ordinary.enqueue(player.id, actions);
          headless.enqueue(player.id, actions);
        }
        if (tick === 40) {
          ordinary.boards[0].receiveGarbage(2);
          headless.boards[0].receiveGarbage(2);
        }
        expect(headless.step()).toEqual(ordinary.advance().events);
        expect(headless.finished).toBe(ordinary.finished);
      }
      expect(snapshot).not.toHaveBeenCalled();
      expect(headless.snapshot()).toEqual(ordinary.snapshot());
      expect(headlessRecorder.finish(600)).toEqual(originalRecorder.finish(600));
      headless.reset();
      ordinary.reset();
      headless.step();
      expect(headless.snapshot()).toEqual(ordinary.advance().snapshot);
    });
  });

  it.each(configurations)('builds each $name board only once per tick', ({ config }) => {
    const match = new Match(config);
    const snapshots = match.boards.map((board) => vi.spyOn(board, 'snapshot'));

    advance(match, 60);

    for (const snapshot of snapshots) expect(snapshot).toHaveBeenCalledTimes(60);
  });

  it.each(configurations)('keeps $name frame and standalone outcomes identical', ({ config }) => {
    const match = new Match(config);
    const snapshots = match.boards.map((board) => vi.spyOn(board, 'snapshot'));
    const frame = match.snapshot();

    for (const snapshot of snapshots) expect(snapshot).toHaveBeenCalledTimes(1);
    expect(frame.outcome).toEqual(match.outcome());
    for (const snapshot of snapshots) expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it('reflects changes between snapshots of the same tick without mutating old frames', () => {
    const match = new Match(soloMatchConfig(request));
    const { snapshot: first } = match.advance();
    const unchanged = structuredClone(first);
    const board = match.boards[0]!;

    match.setConnected('p1', false);
    match.setPing('p1', 85);
    board.receiveBlackout(3);
    board.receiveGarbage(2);
    const second = match.snapshot();

    expect(second.tick).toBe(first.tick);
    expect(second.boards[0]?.players[0]).toMatchObject({ connected: false, ping: 85 });
    expect(second.boards[0]?.pilots[0]?.next).toEqual([]);
    expect(second.boards[0]?.garbageQueue).toBe(2);
    expect(first).toEqual(unchanged);

    match.reset(17);
    const reset = match.snapshot();
    expect(reset.tick).toBe(0);
    expect(reset.boards[0]?.pilots[0]?.next.length).toBeGreaterThan(0);
    expect(reset.boards[0]?.garbageQueue).toBe(0);
    expect(first).toEqual(unchanged);
    expect(second.boards[0]?.garbageQueue).toBe(2);
  });
});

describe('completion rules', () => {
  function topOut(match: Match, playerId: string): void {
    for (let i = 0; i < 600 && !match.boardForPlayer(playerId)?.finished; i++) {
      match.enqueue(playerId, ['hardDrop']);
      match.advance();
    }
  }

  it('a solo match ends when its only board ends', () => {
    const match = new Match(soloMatchConfig({ gameMode: 'marathon', seed: 5 }));
    expect(match.finished).toBe(false);
  });

  it('a versus match ends when only one board is left standing', () => {
    const match = versus(2);
    advance(match, 1);
    topOut(match, 'p1');

    expect(match.boardForPlayer('p1')?.finished).toBe(true);
    expect(match.finished).toBe(true);
  });

  it('war counts as a versus arrangement', () => {
    expect(versus(2, true).isVersus).toBe(true);
  });

  it('a coop match ends only when its shared board ends', () => {
    const match = coop(2);
    advance(match, 1);
    expect(match.finished).toBe(false);
  });

  it.each(['marathon', 'architect'] as const)('eliminates a whole %s team and names the surviving team, not an individual', (gameMode) => {
    const match = new Match(teamWarMatchConfig({ gameMode, seed: 5, playerCount: 4 }));
    topOut(match, 'p1');
    expect(match.finished).toBe(true);
    expect(match.outcome().winnerId).toBeNull();
    expect(match.outcome().winnerTeamId).toBe('b2');
    expect(match.outcome().results.filter((result) => result.rank === 1).map((result) => result.playerId))
      .toEqual(['p3', 'p4']);
    expect(match.outcome().results.filter((result) => result.eliminated).map((result) => result.playerId))
      .toEqual(['p1', 'p2']);
  });

  it.each(['marathon', 'architect'] as const)('draws when both %s teams top out in the same tick', (gameMode) => {
    const match = new Match(teamWarMatchConfig({ gameMode, seed: 5, playerCount: 4 }));
    for (let tick = 0; tick < 600 && !match.finished; tick++) {
      match.enqueue('p1', ['hardDrop']);
      match.enqueue('p3', ['hardDrop']);
      match.advance();
    }
    expect(match.finished).toBe(true);
    expect(match.outcome().winnerTeamId).toBeNull();
    expect(match.outcome().teams?.map((team) => team.rank)).toEqual([1, 1]);
  });
});
