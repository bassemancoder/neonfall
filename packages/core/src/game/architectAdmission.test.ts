import { describe, expect, it } from 'vitest';
import { EXTENDED_BOARD, STANDARD_BOARD } from '../engine/constants';
import { GAME_MODE_IDS } from '../engine/modes';
import type { BoardConfig, PlayerDescriptor } from './BoardSimulation';
import { MATCH_MODES, Match, supportsMatchGameMode, type MatchConfig } from './Match';
import {
  coopMatchConfig, localMatchConfig, soloMatchConfig, teamWarMatchConfig, versusMatchConfig,
  type LocalMatchRequest, type MatchRequest,
} from './MatchFactory';
import { MatchReplayRecorder, playMatchReplay } from './MatchReplay';

const request: MatchRequest = { gameMode: 'architect', seed: 7 };
const variants = [
  { matchMode: 'solo', playerCount: 1 },
  { matchMode: 'coop', playerCount: 2 },
  { matchMode: 'coop', playerCount: 4, extended: true },
  { matchMode: 'versus', playerCount: 4 },
  { matchMode: 'versusWar', playerCount: 2 },
  { matchMode: 'versusWar', playerCount: 4, powers: true },
  { matchMode: 'coop', playerCount: 5 },
  { matchMode: 'coop', playerCount: 5, extended: true },
  { matchMode: 'versus', playerCount: 5, playerOrder: [4, 2, 0, 3, 1] },
  { matchMode: 'versusWar', playerCount: 5 },
  { matchMode: 'versusWar', playerCount: 5, powers: true },
  { matchMode: 'coop', playerCount: 6 },
  { matchMode: 'coop', playerCount: 6, extended: true },
  { matchMode: 'versus', playerCount: 6, playerOrder: [5, 4, 2, 0, 3, 1] },
  { matchMode: 'versusWar', playerCount: 6 },
  { matchMode: 'versusWar', playerCount: 6, powers: true },
  { matchMode: 'teamWar', playerCount: 4, playerOrder: [2, 3, 0, 1] },
] satisfies Partial<LocalMatchRequest>[];

describe('Architect configuration admission', () => {
  it('keeps the requested identity, preferences and standard solo configuration', () => {
    const config = soloMatchConfig({ ...request, gameConfig: { rotationMode: 'stable', softDropMultiplier: 40 } });
    expect(config.gameMode).toBe('architect');
    expect(config.boards).toEqual([{ boardId: 'b1', players: [{
      id: 'p1', name: 'Player 1', seat: 0, local: true,
      config: { rotationMode: 'stable', softDropMultiplier: 40 },
    }] }]);
    expect(new Match(config).snapshot()).toMatchObject({
      gameMode: 'architect', matchMode: 'solo', tick: 0,
      boards: [{ dimensions: STANDARD_BOARD, architect: { progress: 0, completed: 0 } }],
    });
    config.boards[0].dimensions = { ...STANDARD_BOARD };
    expect(() => new Match(config)).not.toThrow();
  });

  it.each(MATCH_MODES)('supports Architect in %s without admitting unknown modes', (matchMode) => {
    expect(supportsMatchGameMode(matchMode, 'architect')).toBe(true);
    expect(supportsMatchGameMode(matchMode, 'unknown' as typeof request.gameMode)).toBe(false);
  });

  it.each(variants)('admits canonical local/remote $matchMode with $playerCount players', (variant) => {
    const config = localMatchConfig({ ...request, ...variant });
    expect(config.gameMode).toBe('architect');
    const local = new Match(config).snapshot();
    expect(local.boards.every((board) => board.architect?.completed === 0)).toBe(true);
    if (variant.matchMode === 'coop' || variant.matchMode === 'teamWar') {
      expect(config.boards.every((board) => board.clearDelayTicks === 0)).toBe(true);
    }
    expect(local.boards[0].dimensions.width).toBe(variant.extended ? EXTENDED_BOARD.width : STANDARD_BOARD.width);
    const remote = structuredClone(config);
    for (const board of remote.boards) {
      board.boardId = `remote-${board.boardId}`;
      for (const player of board.players) {
        player.local = false;
        player.id = `remote-${player.id}`;
      }
    }
    expect(() => new Match(remote)).not.toThrow();
    if (variant.playerCount > 1) {
      config.boards[0].players[0].bot = { difficulty: 'ace' };
      expect(() => new Match(config)).not.toThrow();
      expect(new Match(localMatchConfig({ ...request, ...variant, bots: [{ difficulty: 'normal' }] }))
        .players.find((player) => player.seat === 0)?.bot?.difficulty).toBe('normal');
    }
  });

  it('admits direct multiplayer factories without silently changing Architect or existing Team War fallback', () => {
    for (const config of [
      coopMatchConfig({ ...request, playerCount: 2 }),
      coopMatchConfig({ ...request, playerCount: 4, extended: true }),
      versusMatchConfig({ ...request, playerCount: 2 }),
      versusMatchConfig({ ...request, playerCount: 2, war: true, powers: true }),
      teamWarMatchConfig({ ...request, playerCount: 4 }),
    ]) expect(new Match(config).gameMode.id).toBe('architect');
    expect(teamWarMatchConfig({ ...request, gameMode: 'sprint', playerCount: 4 }).gameMode).toBe('marathon');
  });

  it.each([
    { maxDurationTicks: 216000 },
    { dailyChallengeId: 'daily:2026-09-20:marathon' },
    { chillLevel: 5 },
  ] satisfies Partial<MatchRequest>[])('rejects unsupported options %j at every factory and raw admission', (options) => {
    expect(() => soloMatchConfig({ ...request, ...options })).toThrow();
    expect(() => coopMatchConfig({ ...request, ...options, playerCount: 2 })).toThrow();
    expect(() => versusMatchConfig({ ...request, ...options, playerCount: 2 })).toThrow();
    expect(() => teamWarMatchConfig({ ...request, ...options, playerCount: 4 })).toThrow();
    for (const variant of variants) {
      expect(() => localMatchConfig({ ...request, ...variant, ...options })).toThrow();
      expect(() => new Match({ ...localMatchConfig({ ...request, ...variant }), ...options })).toThrow();
    }
  });

  it.each([0, -1, 1.5, 7, NaN, Infinity])('rejects malformed player count %s rather than rounding it', (playerCount) => {
    expect(() => localMatchConfig({ ...request, matchMode: 'versus', playerCount })).toThrow();
    expect(() => coopMatchConfig({ ...request, playerCount })).toThrow();
    expect(() => versusMatchConfig({ ...request, playerCount })).toThrow();
    expect(() => teamWarMatchConfig({ ...request, playerCount })).toThrow();
  });

  it.each([
    { matchMode: 'solo', playerCount: 2 },
    { matchMode: 'versus', playerCount: 2, extended: true },
    { matchMode: 'coop', playerCount: 2, powers: true },
    { matchMode: 'teamWar', playerCount: 4, extended: true },
    { matchMode: 'teamWar', playerCount: 4, powers: true },
  ] satisfies Partial<LocalMatchRequest>[])('rejects unsupported variant options %j', (options) => {
    expect(() => localMatchConfig({ ...request, ...options })).toThrow();
  });

  it('keeps Team War limited to four canonical seats', () => {
    expect(() => teamWarMatchConfig({ ...request, playerCount: 5 })).toThrow();
    const config = teamWarMatchConfig({ ...request, playerCount: 4 });
    config.boards[1].players[1].seat = 4;
    expect(() => new Match(config)).toThrow('Team War');
  });

  it.each([
    { id: '' }, { seat: -1 }, { seat: 6 }, { seat: 1.5 },
  ] satisfies Partial<PlayerDescriptor>[])('rejects malformed raw pilots %j', (options) => {
    const config = soloMatchConfig(request);
    Object.assign(config.boards[0].players[0], options);
    expect(() => new Match(config)).toThrow('Architect');
  });

  it.each([
    { boardId: '' }, { players: [] }, { powers: true }, { clearDelayTicks: 0 },
    ...(['width', 'height', 'visibleTop', 'visibleHeight'] as const).map((field) => ({
      dimensions: { ...STANDARD_BOARD, [field]: STANDARD_BOARD[field] + 1 },
    })),
  ] satisfies Partial<BoardConfig>[])('rejects malformed raw solo wells %j', (options) => {
    const config = soloMatchConfig(request);
    Object.assign(config.boards[0], options);
    expect(() => new Match(config)).toThrow('Architect');
  });

  it('rejects duplicate identities, invalid shared delays and wide competitive wells', () => {
    const coop = coopMatchConfig({ ...request, playerCount: 2 });
    // An empty well list is rejected by the shared guard, so Architect must not shadow its message.
    expect(() => new Match({ ...coop, boards: [] })).toThrow('A match needs at least one board');
    for (const patch of [
      { boards: [...coop.boards, { ...coop.boards[0], boardId: 'b2' }] },
      { boards: [{ ...coop.boards[0], clearDelayTicks: 10 }] },
      { boards: [{ ...coop.boards[0], players: [coop.boards[0].players[0], coop.boards[0].players[0]] }] },
    ] satisfies Partial<MatchConfig>[]) expect(() => new Match({ ...coop, ...patch })).toThrow('Architect');
    const versus = versusMatchConfig({ ...request, playerCount: 2 });
    versus.boards[1].players[0].seat = 0;
    expect(() => new Match(versus)).toThrow('Architect');
    versus.boards[1].players[0].seat = 1;
    versus.boards[1].boardId = versus.boards[0].boardId;
    expect(() => new Match(versus)).toThrow('Architect');
    versus.boards[1].boardId = 'b2';
    versus.boards[1].dimensions = EXTENDED_BOARD;
    expect(() => new Match(versus)).toThrow('Architect');
    expect(() => versusMatchConfig({ ...request, playerCount: 2, powers: true })).toThrow('Architect');
    expect(() => coopMatchConfig({ ...request, playerCount: 1 })).toThrow('Architect');
  });

  it.each(GAME_MODE_IDS)('preserves ignored solo CPUs and one-player Local Play for %s', (gameMode) => {
    const options = { gameMode, seed: 7, bots: [{ difficulty: 'ace' as const }] };
    const solo = soloMatchConfig(options);
    expect(solo.boards[0].players[0].bot).toBeUndefined();
    for (const matchMode of ['solo', 'coop', 'versus', 'versusWar'] as const) {
      expect(localMatchConfig({ ...options, matchMode, playerCount: 1, extended: true, powers: true })).toEqual(solo);
    }
    expect(() => new Match(solo)).not.toThrow();
  });

  it.each(variants)('records and plays $matchMode Architect with exact detached state', (variant) => {
    const config = localMatchConfig({ ...request, ...variant });
    const original = structuredClone(config);
    const recorder = new MatchReplayRecorder(config, 100, 100);
    const match = new Match(config);
    match.setRecorder(recorder);
    for (let tick = 1; tick <= 8; tick++) {
      for (const player of match.players) match.enqueue(player.id, ['moveLeft', 'rotateCw', 'hardDrop']);
      match.advance();
    }
    const replay = JSON.parse(JSON.stringify(recorder.finish(8))) as ReturnType<typeof recorder.finish>;
    expect(playMatchReplay(replay).snapshot()).toEqual(match.snapshot());
    expect(config).toEqual(original);
    expect(replay.config).toEqual(original);
    expect(() => match.setRecorder(null)).not.toThrow();
  });
});
