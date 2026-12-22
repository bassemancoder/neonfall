import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { INPUT_ACTIONS, type InputAction } from '../engine/actions';
import { boardDimensions } from '../engine/constants';
import { COSMIC_DEBRIS_CELL } from '../engine/cosmic';
import { DEFAULT_GAME_CONFIG } from '../engine/types';
import { Match, type MatchConfig } from './Match';
import { coopMatchConfig, localMatchConfig, soloMatchConfig, teamWarMatchConfig, versusMatchConfig } from './MatchFactory';
import {
  matchFingerprint,
  MatchReplayRecorder,
  MATCH_REPLAY_VERSION,
  playMatchReplay,
} from './MatchReplay';

type Script = Array<Array<{ playerId: string; actions: InputAction[] }>>;

function record(config: MatchConfig, script: Script) {
  const recorder = new MatchReplayRecorder(config);
  const match = new Match(config);

  script.forEach((frame, index) => {
    const tick = index + 1;
    for (const entry of frame) {
      recorder.record(tick, entry.playerId, entry.actions);
      match.enqueue(entry.playerId, entry.actions);
    }
    match.advance();
  });

  return { replay: recorder.finish(script.length), match };
}

const arbAction = fc.constantFrom<InputAction>(...INPUT_ACTIONS);

function arbScript(players: string[]) {
  return fc.array(
    fc.array(
      fc.record({
        playerId: fc.constantFrom(...players),
        actions: fc.array(arbAction, { maxLength: 2 }),
      }),
      { maxLength: 2 },
    ),
    { minLength: 100, maxLength: 300 },
  );
}

describe('match replay', () => {
  it.each([
    { powers: false, seed: 14 },
    { powers: true, seed: 563 },
  ])('replays circular leftovers and continues a checkpoint exactly (powers=$powers)', ({ powers, seed }) => {
    const config = versusMatchConfig({ gameMode: 'marathon', seed, playerCount: 4, war: true, powers });
    for (const board of config.boards) board.dimensions = boardDimensions(4);
    const script: Script = Array.from({ length: 40 }, (_, tick) =>
      tick === 0 ? [{ playerId: 'p2', actions: ['hardDrop'] }] : []);
    const { replay, match } = record(config, script);
    expect(match.boards.map(board => powers ? board.pendingOnTop : board.pendingGarbage)).toEqual([3, 0, 4, 3]);
    const replayed = playMatchReplay(JSON.parse(JSON.stringify(replay)) as typeof replay);
    expect(replayed.checkpoint()).toEqual(match.checkpoint());
    expect(replayed.snapshot()).toEqual(match.snapshot());
    const restored = new Match(config);
    restored.restoreCheckpoint(match.checkpoint());
    for (const current of [match, replayed, restored]) current.enqueue('p4', ['hardDrop']);
    for (let tick = 0; tick < 40; tick++) {
      const expected = match.advance();
      expect(replayed.advance()).toEqual(expected);
      expect(restored.advance()).toEqual(expected);
    }
    expect(restored.checkpoint()).toEqual(match.checkpoint());
  });

  it.each([
    { matchMode: 'solo', playerCount: 1 },
    { matchMode: 'coop', playerCount: 2 },
    { matchMode: 'coop', playerCount: 4, extended: true },
    { matchMode: 'versus', playerCount: 4 },
    { matchMode: 'versusWar', playerCount: 2 },
    { matchMode: 'versusWar', playerCount: 4, powers: true },
    { matchMode: 'teamWar', playerCount: 4 },
  ] as const)('reconstructs Cosmic warnings, impacts and terminal cells in $matchMode', (request) => {
    const config = localMatchConfig({ ...request, gameMode: 'cosmic', seed: 7, playerOrder: [2, 3, 0, 1] });
    for (const board of config.boards) for (const player of board.players) {
      player.config = { softDropMultiplier: 20, rotationMode: player.seat % 2 ? 'stable' : 'srs' };
    }
    const script: Script = Array.from({ length: 1250 }, (_, tick) =>
      tick === 9 || tick > 1100 ? config.boards.flatMap((board) => board.players.map((player) => ({
        playerId: player.id, actions: ['hardDrop'],
      }))) : []);
    for (const ticks of [920, 945, 1250]) {
      const { replay, match } = record(config, script.slice(0, ticks));
      const restored = playMatchReplay(JSON.parse(JSON.stringify(replay)) as typeof replay);
      expect(restored.snapshot()).toEqual(match.snapshot());
      expect(match.snapshot().gameMode).toBe('cosmic');
      if (ticks === 920) expect(match.snapshot().boards.every((board) => board.cosmicWarning)).toBe(true);
      if (ticks === 1250) expect(match.finished).toBe(true);
      expect(restored.step()).toEqual(match.step());
    }
  });

  it('restores a Cosmic checkpoint holding splash debris and continues exactly', () => {
    let checked = false;
    for (let seed = 1; seed <= 40 && !checked; seed++) {
      const config = soloMatchConfig({ gameMode: 'cosmic', seed });
      const match = new Match(config);
      for (let tick = 0; tick < 2600; tick++) match.advance();
      const checkpoint = match.checkpoint();
      if (!checkpoint.boards[0].state.grid.cells.includes(COSMIC_DEBRIS_CELL)) continue;
      expect(match.snapshot().boards[0].cells.includes(COSMIC_DEBRIS_CELL)).toBe(false);
      const restored = new Match(config);
      restored.restoreCheckpoint(JSON.parse(JSON.stringify(checkpoint)) as typeof checkpoint);
      for (let tick = 0; tick < 120; tick++) expect(restored.advance()).toEqual(match.advance());
      expect(restored.checkpoint()).toEqual(match.checkpoint());
      checked = true;
    }
    expect(checked).toBe(true);
  });

  it('restores a checkpoint from before the lowest-row reset without granting a reset', () => {
    const config = soloMatchConfig({ gameMode: 'marathon', seed: 42 });
    const match = new Match(config);
    for (let tick = 0; tick < 90; tick++) match.advance();
    const checkpoint = JSON.parse(JSON.stringify(match.checkpoint())) as ReturnType<Match['checkpoint']>;
    const pilot = checkpoint.boards[0].state.pilots[0] as unknown as Record<string, unknown>;
    expect(pilot.lowestRow).toEqual(match.checkpoint().boards[0].state.pilots[0].lowestRow);
    delete pilot.lowestRow;
    const legacy = JSON.stringify(checkpoint);

    const restored = new Match(config);
    restored.restoreCheckpoint(checkpoint);
    expect(JSON.stringify(checkpoint)).toBe(legacy);
    expect(restored.checkpoint()).toEqual(match.checkpoint());
    for (let tick = 0; tick < 120; tick++) expect(restored.advance()).toEqual(match.advance());

    pilot.lowestRow = 1.5;
    expect(() => new Match(config).restoreCheckpoint(checkpoint)).toThrow('Invalid board checkpoint pilot');
  });

  it.each(['marathon', 'architect'] as const)('releases capped %s recording frames without changing the running match', (gameMode) => {
    const config = coopMatchConfig({ gameMode, seed: 42, playerCount: 2 });
    const match = new Match(config);
    const ordinary = new Match(config);
    const recorder = new MatchReplayRecorder(config, 100, 2);
    match.setRecorder(recorder);
    for (let tick = 1; tick <= 10; tick++) {
      match.enqueue('p1', ['rotateCw']);
      ordinary.enqueue('p1', ['rotateCw']);
      expect(match.advance()).toEqual(ordinary.advance());
    }
    expect(recorder.truncated).toBe(true);
    expect(recorder.finish(10).frames).toEqual([]);
    expect(match.finished).toBe(false);
  });

  it.each(['solo', 'coop', 'versus', 'versusWar', 'teamWar'] as const)(
    'preserves selected Chill levels and all player inputs in %s replays', (matchMode) => {
      for (const chillLevel of [1, 5, 20]) {
        const config = localMatchConfig({
          gameMode: 'chill', chillLevel, matchMode, seed: 77,
          playerCount: matchMode === 'solo' ? 1 : 4, playerOrder: [2, 0, 3, 1],
          extended: true, powers: true,
          gameConfig: { ...DEFAULT_GAME_CONFIG, rotationMode: 'stable' },
        });
        const script: Script = Array.from({ length: 180 }, (_, tick) => config.boards.flatMap((board) =>
          board.players.map((player) => ({
            playerId: player.id, actions: tick % 17 === player.seat ? ['rotateFlip', 'hardDrop'] : ['moveLeft'],
          }))));
        const { replay, match } = record(config, script);
        expect(replay.config.chillLevel).toBe(chillLevel);
        expect(playMatchReplay(JSON.parse(JSON.stringify(replay)) as typeof replay).snapshot()).toEqual(match.snapshot());
      }
    },
  );

  it.each(['srs', 'stable'] as const)('replays a capped solo Marathon through the exact recording boundary (%s)', (rotationMode) => {
    const config = soloMatchConfig({
      gameMode: 'marathon', seed: 77, maxDurationTicks: 40,
      dailyChallengeId: 'daily:2026-09-15:marathon', gameConfig: { softDropMultiplier: 20, rotationMode },
    });
    const match = new Match(config);
    const recorder = new MatchReplayRecorder(config, 40);
    match.setRecorder(recorder);
    for (let tick = 1; tick <= 40; tick++) {
      match.enqueue('p1', ['rotateCw']);
      match.advance();
      expect(match.finished).toBe(tick === 40);
    }
    expect(match.snapshot().boards[0].endReason).toBe('timeUp');
    expect(recorder.truncated).toBe(false);
    const replay = recorder.finish(40);
    expect(replay.config.maxDurationTicks).toBe(40);
    expect(playMatchReplay(JSON.parse(JSON.stringify(replay)) as typeof replay).snapshot()).toEqual(match.snapshot());
  });

  it('replays reassigned teams and mixed rotation preferences through JSON', () => {
    const config = teamWarMatchConfig({
      gameMode: 'marathon', seed: 77, playerCount: 4, playerOrder: [2, 0, 3, 1],
    });
    config.boards[0].players[0].config = { ...DEFAULT_GAME_CONFIG, rotationMode: 'stable' };
    fc.assert(fc.property(arbScript(['p1', 'p2', 'p3', 'p4']), (script) => {
      const { replay, match } = record(config, script);
      expect(playMatchReplay(JSON.parse(JSON.stringify(replay)) as typeof replay).snapshot()).toEqual(match.snapshot());
    }), { numRuns: 10 });
  });

  it('replays mixed rotation preferences after recording and JSON round trips', () => {
    const config = coopMatchConfig({
      gameMode: 'marathon', seed: 77, playerCount: 2, extended: true,
      gameConfig: { ...DEFAULT_GAME_CONFIG, rotationMode: 'stable' },
    });
    config.boards[0].players[1].config = { ...DEFAULT_GAME_CONFIG, rotationMode: 'srs' };
    fc.assert(fc.property(arbScript(['p1', 'p2']), (script) => {
      const { replay, match } = record(config, script);
      expect(playMatchReplay(JSON.parse(JSON.stringify(replay)) as typeof replay).snapshot()).toEqual(match.snapshot());
    }), { numRuns: 10 });
  });

  it('treats omitted legacy rotation settings exactly like explicit SRS', () => {
    const legacy = soloMatchConfig({ gameMode: 'marathon', seed: 77, gameConfig: { softDropMultiplier: 20 } });
    const explicit = structuredClone(legacy);
    explicit.boards[0].players[0].config!.rotationMode = 'srs';
    const script: Script = Array.from({ length: 200 }, (_, tick) => [{
      playerId: 'p1', actions: tick % 7 === 0 ? ['rotateCcw', 'hardDrop'] : ['rotateCw'],
    }]);
    expect(record(legacy, script).match.snapshot()).toEqual(record(explicit, script).match.snapshot());
  });

  it.each([false, true])(
    'preserves independent co-op spawn credits and physical drop events (extended=%s)',
    (extended) => {
      const config = coopMatchConfig({ gameMode: 'marathon', seed: 4, playerCount: 2, extended });
      const recorder = new MatchReplayRecorder(config);
      const match = new Match(config);
      match.setRecorder(recorder);
      match.advance();
      const opening = match.snapshot().boards[0]!;
      expect(opening.pilots.map((pilot) => pilot.active?.y)).toEqual([
        opening.dimensions.visibleTop, opening.dimensions.visibleTop,
      ]);
      match.enqueue('p1', ['hold', 'hardDrop']);
      match.enqueue('p2', ['moveDown', 'hardDrop']);
      const dropped = match.advance();
      const board = dropped.snapshot.boards[0]!;
      expect(board.stats.score).toBe(73);
      expect(board.pilots.map((pilot) => pilot.stats.score)).toEqual([38, 35]);
      expect(dropped.events.flatMap((entry) => entry.events)
        .filter((event) => event.kind === 'hardDrop')
        .map((event) => [event.playerId, event.distance])).toEqual([['p1', 18], ['p2', 17]]);
      const replay = recorder.finish(2);
      const restored = playMatchReplay(JSON.parse(JSON.stringify(replay)) as typeof replay);
      expect(restored.snapshot()).toEqual(match.snapshot());

      match.enqueue('p1', ['hold', 'hardDrop']);
      restored.enqueue('p1', ['hold', 'hardDrop']);
      match.enqueue('p2', ['hardDrop']);
      restored.enqueue('p2', ['hardDrop']);
      expect(restored.advance()).toEqual(match.advance());
    },
  );

  it('reproduces a versus match exactly', () => {
    const config = versusMatchConfig({ gameMode: 'marathon', seed: 31, playerCount: 2 });

    fc.assert(
      fc.property(arbScript(['p1', 'p2']), (script) => {
        const { replay, match } = record(config, script);
        expect(matchFingerprint(playMatchReplay(replay))).toBe(matchFingerprint(match));
      }),
      { numRuns: 15 },
    );
  });

  it('reproduces a coop match exactly', () => {
    const config = coopMatchConfig({
      gameMode: 'marathon',
      seed: 77,
      playerCount: 2,
      extended: true,
    });

    fc.assert(
      fc.property(arbScript(['p1', 'p2']), (script) => {
        const { replay, match } = record(config, script);
        expect(matchFingerprint(playMatchReplay(replay))).toBe(matchFingerprint(match));
      }),
      { numRuns: 15 },
    );
  });

  it('reproduces a war match, garbage included', () => {
    const config = versusMatchConfig({
      gameMode: 'marathon',
      seed: 5,
      playerCount: 2,
      war: true,
    });

    const script: Script = Array.from({ length: 300 }, (_, i) => [
      { playerId: 'p1', actions: i % 4 === 0 ? (['hardDrop'] as InputAction[]) : [] },
      { playerId: 'p2', actions: i % 9 === 0 ? (['moveLeft'] as InputAction[]) : [] },
    ]);

    const { replay, match } = record(config, script);
    expect(matchFingerprint(playMatchReplay(replay))).toBe(matchFingerprint(match));
  });

  it('is stable across repeated playback', () => {
    const config = versusMatchConfig({ gameMode: 'marathon', seed: 8, playerCount: 3 });
    const { replay } = record(
      config,
      Array.from({ length: 120 }, (_, i) => [
        { playerId: 'p1', actions: i % 5 === 0 ? (['hardDrop'] as InputAction[]) : [] },
      ]),
    );

    expect(matchFingerprint(playMatchReplay(replay))).toBe(
      matchFingerprint(playMatchReplay(replay)),
    );
  });

  it('survives a JSON round trip', () => {
    const config = coopMatchConfig({
      gameMode: 'marathon',
      seed: 12,
      playerCount: 2,
      extended: false,
    });
    const { replay, match } = record(
      config,
      Array.from({ length: 80 }, (_, i) => [
        { playerId: 'p2', actions: i % 6 === 0 ? (['rotateCw'] as InputAction[]) : [] },
      ]),
    );

    const restored = JSON.parse(JSON.stringify(replay)) as typeof replay;
    expect(restored.version).toBe(MATCH_REPLAY_VERSION);
    expect(matchFingerprint(playMatchReplay(restored))).toBe(matchFingerprint(match));
  });

  it('stores only ticks that carried input', () => {
    const config = versusMatchConfig({ gameMode: 'marathon', seed: 2, playerCount: 2 });
    const { replay } = record(config, [
      [{ playerId: 'p1', actions: [] }],
      [{ playerId: 'p1', actions: ['moveLeft'] }],
      [{ playerId: 'p2', actions: [] }],
    ]);

    expect(replay.frames).toHaveLength(1);
    expect(replay.frames[0]?.tick).toBe(2);
    expect(replay.totalTicks).toBe(3);
  });

  it('owns its config and returned frames for the lifetime of the recording', () => {
    const config = soloMatchConfig({ gameMode: 'marathon', seed: 23,
      gameConfig: { ...DEFAULT_GAME_CONFIG, rotationMode: 'stable' },
    });
    const match = new Match(config);
    const recorder = new MatchReplayRecorder(config);
    match.setRecorder(recorder);
    match.enqueue('p1', ['hardDrop']);
    match.advance();

    const first = recorder.finish(1);
    config.seed = 99;
    config.boards[0]!.players[0]!.name = 'Changed later';
    config.boards[0].players[0].config!.rotationMode = 'srs';
    first.config.seed = 101;
    first.frames[0]!.actions.push('moveLeft');

    const replay = recorder.finish(1);
    expect(replay.config.seed).toBe(23);
    expect(replay.config.boards[0]?.players[0]?.name).toBe('Player 1');
    expect(replay.config.boards[0].players[0].config?.rotationMode).toBe('stable');
    expect(replay.frames[0]?.actions).toEqual(['hardDrop']);
    expect(matchFingerprint(playMatchReplay(replay))).toBe(matchFingerprint(match));
  });
});

describe('a match recording itself', () => {
  function play(recorder: MatchReplayRecorder | null, config: MatchConfig, script: Script) {
    const match = new Match(config);
    match.setRecorder(recorder);

    for (const frame of script) {
      for (const entry of frame) match.enqueue(entry.playerId, entry.actions);
      match.advance();
    }
    return match;
  }

  const config = soloMatchConfig({ gameMode: 'marathon', seed: 91 });

  it('stamps input with the tick the advance it is waiting for will produce', () => {
    const script: Script = Array.from({ length: 200 }, (_, i) => [
      { playerId: 'p1', actions: i % 3 === 0 ? (['hardDrop'] as InputAction[]) : [] },
    ]);

    const recorder = new MatchReplayRecorder(config);
    const match = play(recorder, config, script);

    const replay = recorder.finish(script.length);
    expect(matchFingerprint(playMatchReplay(replay))).toBe(matchFingerprint(match));
  });

  it('records accepted input cadence while allowing simultaneous co-op placements', () => {
    const config = coopMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 2, extended: true });
    const recorder = new MatchReplayRecorder(config);
    const match = new Match(config);
    match.setRecorder(recorder);
    for (let index = 0; index < 3; index++) {
      match.enqueue('p1', ['rotateCw', 'hardDrop']);
      match.enqueue('p2', ['hardDrop']);
    }
    match.advance();

    const replay = recorder.finish(1);
    expect(match.snapshot().boards[0].stats.piecesPlaced).toBe(2);
    for (const playerId of ['p1', 'p2']) {
      const actions = replay.frames.filter((frame) => frame.playerId === playerId).flatMap((frame) => frame.actions);
      expect(actions.filter((action) => action === 'hardDrop')).toHaveLength(1);
    }
    expect(matchFingerprint(playMatchReplay(replay))).toBe(matchFingerprint(match));
  });

  it('bounds recorded input cadence across enqueue calls and resets it each tick', () => {
    const recorder = new MatchReplayRecorder(config);
    const match = new Match(config);
    match.setRecorder(recorder);
    for (let index = 0; index < 241; index++) match.enqueue('p1', ['rotateCw']);
    match.advance();
    match.enqueue('p1', ['hardDrop']);
    match.advance();

    const replay = recorder.finish(2);
    expect(replay.frames.filter((frame) => frame.tick === 1).flatMap((frame) => frame.actions)).toHaveLength(240);
    expect(replay.frames.filter((frame) => frame.tick === 2)).toEqual([
      { tick: 2, playerId: 'p1', actions: ['hardDrop'] },
    ]);
    expect(matchFingerprint(playMatchReplay(replay))).toBe(matchFingerprint(match));
  });

  it('drops a run that outlasts the limit without disturbing the match', () => {
    const script: Script = Array.from({ length: 40 }, () => [
      { playerId: 'p1', actions: ['moveLeft'] as InputAction[] },
    ]);

    const recorder = new MatchReplayRecorder(config, 10);
    const recorded = play(recorder, config, script);
    const plain = play(null, config, script);

    expect(recorder.truncated).toBe(true);
    expect(recorder.finish(script.length).frames).toHaveLength(0);
    expect(matchFingerprint(recorded)).toBe(matchFingerprint(plain));
  });
});
