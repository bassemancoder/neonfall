import { describe, expect, it } from 'vitest';
import { BotDirector } from '../bot';
import { GAME_MODE_IDS } from '../engine/modes';
import { DEFAULT_GAME_CONFIG } from '../engine/types';
import { createMatch, localMatchConfig, matchFingerprint, MatchReplayRecorder, playMatchReplay, teamWarMatchConfig, versusMatchConfig } from '../game';
import { supportsMatchGameMode } from '../game/Match';
import { bot, play, versus, SIMULATION_TIMEOUT } from './botTestHelpers';

describe('a bot at the controls', { timeout: SIMULATION_TIMEOUT }, () => {
  it.each(['easy', 'normal', 'hard', 'ace'] as const)('Tilts in projected play only above Easy, replaying exactly at %s', (difficulty) => {
    const config = versus([bot(difficulty), null], { blockGeometry: 'projected3d' });
    const match = createMatch(config);
    const recorder = new MatchReplayRecorder(config);
    match.setRecorder(recorder);
    const director = new BotDirector(config);
    let snapshot = match.snapshot();
    const actions: string[] = [];
    for (let tick = 0; tick < 6000 && !snapshot.finished && snapshot.boards[0]!.pilots[0]!.stats.piecesPlaced < 12; tick++) {
      for (const input of director.observe(snapshot)) {
        if (input.playerId === 'p1') actions.push(...input.actions);
        match.enqueue(input.playerId, input.actions);
      }
      snapshot = match.advance().snapshot;
    }
    if (difficulty === 'easy') expect(actions).not.toContain('tilt');
    else expect(actions).toContain('tilt');
    expect(snapshot.boards[0]!.status).toBe('playing');
    expect(snapshot.boards[0]!.pilots[0]!.stats.piecesPlaced).toBe(12);
    expect(playMatchReplay(recorder.finish(snapshot.tick)).snapshot()).toEqual(snapshot);
  });

  it('runs a projected substitute that Tilts like a Normal CPU', () => {
    const config = localMatchConfig({
      gameMode: 'marathon', seed: 31, matchMode: 'coop', playerCount: 2,
      blockGeometry: 'projected3d', bots: [null, null],
    });
    const match = createMatch(config);
    const director = new BotDirector(config);
    director.setSubstitute('p1', true);
    let snapshot = match.snapshot();
    const actions: string[] = [];
    for (let tick = 0; tick < 3000 && snapshot.boards[0]!.pilots[0]!.stats.piecesPlaced < 8; tick++) {
      for (const input of director.observe(snapshot)) {
        actions.push(...input.actions);
        match.enqueue(input.playerId, input.actions);
      }
      snapshot = match.advance().snapshot;
    }
    expect(actions).toContain('tilt');
    expect(snapshot.boards[0]!.pilots[0]!.stats.piecesPlaced).toBe(8);
  });

  it.each([5, 6].flatMap(playerCount => [false, true].map(extended => ({ playerCount, extended }))))(
    'drives $playerCount shared-well CPUs with exact replay (wide=$extended)', ({ playerCount, extended }) => {
    const config = localMatchConfig({ gameMode: 'marathon', seed: 4242, matchMode: 'coop', playerCount,
      extended, bots: Array.from({ length: playerCount }, () => bot('normal')) });
    const match = createMatch(config);
    const recorder = new MatchReplayRecorder(config);
    const director = new BotDirector(config);
    match.setRecorder(recorder);
    let snapshot = match.snapshot();
    for (let tick = 0; tick < 600 && !snapshot.finished; tick++) {
      for (const input of director.observe(snapshot)) match.enqueue(input.playerId, input.actions);
      snapshot = match.advance().snapshot;
    }
    expect(snapshot.boards[0].pilots.every(pilot => pilot.stats.piecesPlaced > 0)).toBe(true);
    expect(snapshot.boards[0].stats.score).toBe(snapshot.boards[0].pilots.reduce((sum, pilot) => sum + pilot.stats.score, 0));
    expect(playMatchReplay(recorder.finish(snapshot.tick)).snapshot()).toEqual(snapshot);
  });

  it.each(([
    { variant: 'solo', matchMode: 'solo', playerCount: 1 },
    { variant: 'coop', matchMode: 'coop', playerCount: 2 },
    { variant: 'coopWide', matchMode: 'coop', playerCount: 2, extended: true },
    { variant: 'versus', matchMode: 'versus', playerCount: 3 },
    { variant: 'war', matchMode: 'versusWar', playerCount: 3 },
    { variant: 'powers', matchMode: 'versusWar', playerCount: 3, powers: true },
    { variant: 'teamWar', matchMode: 'teamWar', playerCount: 4 },
  ] as const).flatMap((request) => GAME_MODE_IDS
    .filter((gameMode) => supportsMatchGameMode(request.matchMode, gameMode))
    .map((gameMode) => ({ ...request, gameMode }))))(
    'keeps $gameMode $variant clears immediate with exact replay', (request) => {
      const config = localMatchConfig({ ...request, seed: 4242 });
      const match = createMatch(config);
      const recorder = new MatchReplayRecorder(config);
      match.setRecorder(recorder);
      const director = new BotDirector({
        ...config, boards: config.boards.map((board) => ({
          ...board, players: board.players.map((player) => ({ ...player, bot: bot('ace') })),
        })),
      });
      let snapshot = match.snapshot();
      const cleared = new Set<string>();
      for (let tick = 0; tick < 600 && !snapshot.finished && cleared.size < config.boards.length; tick++) {
        for (const input of director.observe(snapshot)) match.enqueue(input.playerId, input.actions);
        const result = match.advance();
        snapshot = result.snapshot;
        for (const board of snapshot.boards) {
          expect(board.clearDelay).toBe(0);
          expect(board.pendingClearRows).toEqual([]);
          const events = result.events.find((entry) => entry.boardId === board.boardId)?.events ?? [];
          const clears = events.filter((event) => event.kind === 'lineClear');
          if (clears.length === 0) continue;
          cleared.add(board.boardId);
          if (board.status !== 'playing') continue;
          for (const clear of clears) {
            expect(board.pilots.find((pilot) => pilot.playerId === clear.playerId)?.active).not.toBeNull();
            expect(events.some((event) => event.kind === 'spawn' && event.playerId === clear.playerId)).toBe(true);
          }
        }
      }
      expect(cleared.size).toBe(config.boards.length);
      expect(playMatchReplay(recorder.finish(snapshot.tick)).snapshot()).toEqual(snapshot);
    },
  );

  it.each(['coop', 'versus', 'versusWar', 'teamWar'] as const)('plays Cosmic %s through CPU inputs and reproducible hazards', (matchMode) => {
    const config = localMatchConfig({
      gameMode: 'cosmic', seed: matchMode === 'versusWar' ? 1 : 4242, matchMode, playerCount: 4, extended: true, powers: true,
      bots: matchMode === 'teamWar' ? Array.from({ length: 4 }, () => bot('normal'))
        : [bot('easy'), bot('normal'), bot('hard'), bot('ace')],
    });
    const match = createMatch(config);
    const recorder = new MatchReplayRecorder(config);
    const director = new BotDirector(config);
    match.setRecorder(recorder);
    let snapshot = match.snapshot();
    let impacts = 0;
    for (let tick = 0; tick < 1200 && !snapshot.finished; tick++) {
      for (const input of director.observe(snapshot)) match.enqueue(input.playerId, input.actions);
      const result = match.advance();
      snapshot = result.snapshot;
      impacts += result.events.flatMap((board) => board.events).filter((event) => event.kind === 'cosmicImpact').length;
    }
    expect(impacts).toBeGreaterThan(0);
    expect(snapshot.boards.reduce((total, board) => total + board.stats.piecesPlaced, 0)).toBeGreaterThan(0);
    expect(playMatchReplay(recorder.finish(snapshot.tick)).snapshot()).toEqual(snapshot);
  });

  it.each(['coop', 'versus', 'versusWar', 'teamWar'] as const)('plays a fixed-level Chill %s with all CPU tiers and exact replay', (matchMode) => {
    const config = localMatchConfig({
      gameMode: 'chill', chillLevel: 5, seed: 4242, matchMode, playerCount: 4, extended: true, powers: true,
      bots: [bot('easy'), bot('normal'), bot('hard'), bot('ace')],
    });
    const match = createMatch(config);
    const recorder = new MatchReplayRecorder(config);
    const director = new BotDirector(config);
    match.setRecorder(recorder);
    let snapshot = match.snapshot();
    for (let tick = 0; tick < 360 && !snapshot.finished; tick++) {
      for (const input of director.observe(snapshot)) match.enqueue(input.playerId, input.actions);
      snapshot = match.advance().snapshot;
      expect(snapshot.boards.every((board) => board.stats.level === 5)).toBe(true);
    }
    expect(snapshot.boards.reduce((total, board) => total + board.stats.piecesPlaced, 0)).toBeGreaterThan(0);
    expect(playMatchReplay(recorder.finish(snapshot.tick)).snapshot()).toEqual(snapshot);
  });

  it('cooperates and exchanges team garbage through replayable normal inputs', () => {
    const config = teamWarMatchConfig({
      gameMode: 'marathon', seed: 4242, playerCount: 4,
      playerOrder: [0, 2, 1, 3], bots: Array.from({ length: 4 }, () => bot('hard')),
    });
    const match = createMatch(config);
    const recorder = new MatchReplayRecorder(config);
    match.setRecorder(recorder);
    const director = new BotDirector(config);
    let snapshot = match.snapshot();
    for (let tick = 0; tick < 2000 && !snapshot.finished; tick++) {
      for (const input of director.observe(snapshot)) match.enqueue(input.playerId, input.actions);
      snapshot = match.advance().snapshot;
    }
    for (const board of snapshot.boards) {
      expect(board.stats.lines).toBeGreaterThan(0);
      for (const pilot of board.pilots) expect(pilot.stats.piecesPlaced).toBeGreaterThan(5);
    }
    const sent = snapshot.boards.reduce((total, board) => total + board.stats.garbageSent, 0);
    expect(sent).toBeGreaterThan(0);
    expect(snapshot.boards.reduce((total, board) => total + board.stats.garbageReceived, 0)).toBe(sent);
    expect(playMatchReplay(recorder.finish(snapshot.tick)).snapshot()).toEqual(snapshot);
  });

  it('plays and replays bots with different rotation modes deterministically', () => {
    const config = versusMatchConfig({
      gameMode: 'marathon', seed: 4242, playerCount: 2,
      bots: [bot('hard'), bot('hard')],
      gameConfig: { ...DEFAULT_GAME_CONFIG, rotationMode: 'stable' },
    });
    config.boards[1].players[0].config = { ...DEFAULT_GAME_CONFIG, rotationMode: 'srs' };
    const match = createMatch(config);
    const recorder = new MatchReplayRecorder(config);
    match.setRecorder(recorder);
    const director = new BotDirector(config);
    let snapshot = match.snapshot();
    for (let tick = 0; tick < 1200 && !snapshot.finished; tick++) {
      for (const input of director.observe(snapshot)) match.enqueue(input.playerId, input.actions);
      snapshot = match.advance().snapshot;
    }
    for (const board of snapshot.boards) expect(board.stats.piecesPlaced).toBeGreaterThan(5);
    expect(playMatchReplay(recorder.finish(snapshot.tick)).snapshot()).toEqual(snapshot);
    expect(play(config, 1200)).toEqual(play(config, 1200));
  });

  it('preserves nonzero sent and received totals through a war replay', () => {
    const config = versusMatchConfig({
      gameMode: 'marathon', seed: 4242, playerCount: 2, war: true, powers: true,
      bots: [bot('ace'), bot('ace')],
    });
    const match = createMatch(config);
    const recorder = new MatchReplayRecorder(config);
    match.setRecorder(recorder);
    const director = new BotDirector(config);
    let snapshot = match.snapshot();
    for (let tick = 0; tick < 2400 && !snapshot.finished; tick++) {
      for (const input of director.observe(snapshot)) match.enqueue(input.playerId, input.actions);
      snapshot = match.advance().snapshot;
    }
    const sent = snapshot.outcome.results.reduce((sum, result) => sum + result.garbageSent, 0);
    const received = snapshot.outcome.results.reduce((sum, result) => sum + result.garbageReceived, 0);
    expect(sent).toBeGreaterThan(0);
    expect(received).toBe(sent);
    const replayed = playMatchReplay(recorder.finish(snapshot.tick));
    expect(replayed.outcome()).toEqual(snapshot.outcome);
    expect(matchFingerprint(replayed)).toBe(matchFingerprint(match));
  });

  it('places pieces without being sent a single input message', () => {
    const snapshot = play(versus([bot('hard'), bot('hard')]), 1200);

    for (const board of snapshot.boards) {
      expect(board.stats.piecesPlaced).toBeGreaterThan(5);
    }
  });

  it('leaves a human seat alone', () => {
    const snapshot = play(versus([null, bot('hard')]), 1200);

    // An abandoned seat still drops pieces on gravity alone; it just gets nowhere.
    expect(snapshot.boards[1]?.stats.piecesPlaced).toBeGreaterThan(
      (snapshot.boards[0]?.stats.piecesPlaced as number) * 4,
    );
  });

  // Immediate clears fit substantially more Ace searches into these fixed-tick workloads.
  it('clears lines rather than just stacking', () => {
    const snapshot = play(versus([bot('ace'), bot('ace')]), 4000);

    expect(snapshot.boards[0]?.stats.lines).toBeGreaterThan(0);
  });

  it('replays identically from the same seed', () => {
    const config = versus([bot('normal'), bot('hard')]);
    const first = play(config, 2000);
    const second = play(config, 2000);

    expect(second).toEqual(first);
  });

  it.each(['easy', 'normal', 'hard', 'ace'] as const)('breaks identical play between four %s bots when best moves tie', (difficulty) => {
    const histories: string[][] = Array.from({ length: 4 }, () => []);
    // This seed offers tied landings. A unique best move should still be unanimous.
    const config = versus(Array.from({ length: 4 }, () => bot(difficulty)), { seed: 11 });
    const snapshot = play(config, 2400, (frame) => {
      for (const [index, board] of frame.boards.entries()) {
        if (board.stats.piecesPlaced > histories[index].length) {
          histories[index].push(board.cells.join(','));
        }
      }
    });
    // Compare actual landings after the same number of pieces, not just different tempos.
    const common = Math.min(...histories.map((history) => history.length));
    const stacks = histories.map((history) => history.slice(0, common).join(';'));

    expect(new Set(stacks).size).toBeGreaterThan(1);
    for (const board of snapshot.boards) {
      expect(board.status).toBe('playing');
      expect(board.stats.piecesPlaced).toBeGreaterThan(5);
    }
  });

  it('diverges when the seed does', () => {
    const first = play(versus([bot('hard'), bot('hard')]), 2000);
    const second = play(
      versusMatchConfig({
        gameMode: 'marathon',
        seed: 99,
        playerCount: 2,
        bots: [bot('hard'), bot('hard')],
      }),
      2000,
    );

    expect(second.boards[0]?.stats).not.toEqual(first.boards[0]?.stats);
  });
});
