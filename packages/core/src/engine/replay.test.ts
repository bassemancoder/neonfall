import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { INPUT_ACTIONS, type InputAction } from './actions';
import { collides } from './board';
import { createGameMode, GAME_MODE_IDS, type GameModeId, type GameModeOptions } from './modes';
import { isRecordableGameMode } from './modes/capabilities';
import { spawnPosition } from './pieces';
import { tickBoard } from './reducer';
import {
  playReplay,
  replayFingerprint,
  ReplayRecorder,
  REPLAY_PLAYER_ID,
  REPLAY_VERSION,
  type Replay,
} from './replay';
import { createBoardState } from './state';
import type { GameConfig } from './types';

/** Plays a scripted session while recording it, exactly as the app would. */
export function recordSession(
  mode: GameModeId,
  seed: number,
  script: InputAction[][],
  config?: GameConfig,
  options?: Pick<GameModeOptions, 'chillLevel'>,
) {
  const recorder = new ReplayRecorder(mode, seed, config, options);
  let state = createBoardState({
    mode: createGameMode(mode, options),
    seed,
    seats: [config ? { playerId: REPLAY_PLAYER_ID, config } : { playerId: REPLAY_PLAYER_ID }],
  });

  for (let i = 0; i < script.length; i++) {
    const actions = script[i] as InputAction[];
    const tickNumber = i + 1;
    recorder.record(tickNumber, actions);
    state = tickBoard(state, [{ playerId: REPLAY_PLAYER_ID, actions }]).state;
    if (state.status !== 'playing') return { replay: recorder.finish(tickNumber), state };
  }

  return { replay: recorder.finish(script.length), state };
}

const arbAction = fc.constantFrom<InputAction>(...INPUT_ACTIONS);
const arbScript = fc.array(fc.array(arbAction, { maxLength: 2 }), {
  minLength: 150,
  maxLength: 500,
});

describe('replay', () => {
  it('records Architect objectives and rewards exactly without changing the replay version', () => {
    expect(REPLAY_VERSION).toBe(1);
    const { replay, state } = recordSession('architect', 42,
      Array.from({ length: 50 }, (): InputAction[] => ['hardDrop']));
    expect(state.architect!.completed).toBeGreaterThan(0);
    expect(state.status).toBe('gameOver');
    const restored = playReplay(JSON.parse(JSON.stringify(replay)) as Replay);
    expect({ ...restored, mode: restored.mode.id }).toEqual({ ...state, mode: state.mode.id });
    expect(replay.mode).toBe('architect');
  });

  it('keeps unknown modes out of recording and playback', () => {
    expect(() => new ReplayRecorder('unknown' as GameModeId, 7)).toThrow('does not support recording');
    const { replay } = recordSession('marathon', 7, [['hardDrop']]);
    const unsupported = JSON.parse(JSON.stringify({ ...replay, mode: 'unknown' })) as Replay;
    expect(() => playReplay(unsupported)).toThrow('Unsupported replay game mode');
    expect(() => playReplay(replay)).not.toThrow();
  });

  it.each([1, 5, 20])('preserves Chill level %s through JSON and top-out', (chillLevel) => {
    const { replay, state } = recordSession('chill', 77,
      Array.from({ length: 100 }, (): InputAction[] => ['rotateCw', 'hardDrop']),
      undefined, { chillLevel });
    expect(replay.chillLevel).toBe(chillLevel);
    expect(state.status).toBe('gameOver');
    expect(state.stats.level).toBe(chillLevel);
    expect(replayFingerprint(playReplay(JSON.parse(JSON.stringify(replay)) as typeof replay)))
      .toBe(replayFingerprint(state));
  });

  it.each(GAME_MODE_IDS.filter(isRecordableGameMode))(
    'replays visible-spawn credit and its first-descent cancellation in %s',
    (mode) => {
      const cases: Array<{ script: InputAction[][]; score: number }> = [
        { script: [['hardDrop']], score: 38 },
        { script: [['moveDown', 'hardDrop']], score: 35 },
        { script: [...Array.from({ length: 60 }, (): InputAction[] => []), ['hardDrop']], score: 34 },
        { script: [['hold', 'hardDrop']], score: 38 },
        { script: [['moveDown', 'hold', 'hardDrop']], score: 39 },
      ];

      for (const { script, score } of cases) {
        const { replay, state } = recordSession(mode, 1, script);
        const restored = playReplay(JSON.parse(JSON.stringify(replay)) as typeof replay);
        const reward = state.architect?.lastCompletion?.reward ?? 0;
        expect(state.stats.score).toBe(score + reward);
        expect(state.pilots[0]?.stats.score).toBe(score + reward);
        expect(state.stats.piecesPlaced).toBe(1);
        expect({ ...restored, mode: restored.mode.id }).toEqual({ ...state, mode: state.mode.id });
      }
    },
  );

  it('replays a naturally built stack through a high fallback and the original block-out', () => {
    const script: InputAction[][] = [
      [],
      ...Array.from({ length: 10 }, (): InputAction[] => ['hardDrop']),
    ];
    const { replay, state } = recordSession('marathon', 1, script);
    const pilot = state.pilots[0]!;
    const active = pilot.active!;
    expect(state.status).toBe('playing');
    expect(active.type).toBe('J');
    expect(active.y).toBe(spawnPosition(active.type, state.grid.dimensions).y);
    expect(collides(state.grid, active.type, 0, active.x, active.y)).toBe(false);
    expect(collides(state.grid, active.type, 0, active.x, active.y + 1)).toBe(true);
    expect(pilot.spawnDropRows).toBe(0);
    expect(playReplay(replay).pilots).toEqual(state.pilots);
    expect(replayFingerprint(playReplay(replay))).toBe(replayFingerprint(state));

    const terminal = recordSession('marathon', 1, [...script, ['hardDrop']]);
    expect(terminal.state.endReason).toBe('blockOut');
    expect(replayFingerprint(playReplay(terminal.replay))).toBe(replayFingerprint(terminal.state));
    expect(terminal.state.stats.score).toBe(state.stats.score);
  });

  it('reproduces the recorded game exactly', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 31 - 1 }), arbScript, (seed, script) => {
        const { replay, state } = recordSession('marathon', seed, script);
        expect(replayFingerprint(playReplay(replay))).toBe(replayFingerprint(state));
      }),
      { numRuns: 25 },
    );
  });

  it('is stable across repeated playback', () => {
    const { replay } = recordSession('marathon', 4242, [
      ['moveLeft'],
      ['rotateCw'],
      [],
      ['hardDrop'],
      [],
      ['moveRight'],
      ['hardDrop'],
    ]);

    expect(replayFingerprint(playReplay(replay))).toBe(replayFingerprint(playReplay(replay)));
  });

  it('survives a JSON round trip', () => {
    const { replay, state } = recordSession('sprint', 777, [
      ['hold'],
      ['moveLeft'],
      ['hardDrop'],
      ['rotateCcw'],
      ['hardDrop'],
    ]);

    const restored = JSON.parse(JSON.stringify(replay)) as typeof replay;
    expect(restored.version).toBe(REPLAY_VERSION);
    expect(replayFingerprint(playReplay(restored))).toBe(replayFingerprint(state));
  });

  it('stores only ticks that carried input', () => {
    const { replay } = recordSession('marathon', 1, [[], [], ['moveLeft'], [], ['hardDrop']]);
    expect(replay.frames.map((f) => f.tick)).toEqual([3, 5]);
    expect(replay.totalTicks).toBe(5);
  });

  it('records the seed and mode needed to rebuild the game', () => {
    const { replay } = recordSession('ultra', 31337, [['moveLeft']]);
    expect(replay.seed).toBe(31337);
    expect(replay.mode).toBe('ultra');
  });

  it('replays a complete Blitz minute with its distinct mode identity', () => {
    const { replay, state } = recordSession(
      'blitz', 9, Array.from({ length: 3_600 }, (): InputAction[] => []),
    );
    expect(replay.mode).toBe('blitz');
    expect(replay.totalTicks).toBe(3_600);
    expect(state.endReason).toBe('timeUp');
    const restored = playReplay(JSON.parse(JSON.stringify(replay)) as typeof replay);
    expect(restored.mode.id).toBe('blitz');
    expect(replayFingerprint(restored)).toBe(replayFingerprint(state));
  });

  /**
   * The fingerprint is how two runs of a replay are compared, so it has to stay a fixed list
   * of fields. Serialising Stats wholesale would make every counter added later part of the
   * summary, and runs that agree on the game itself would start disagreeing on the total.
   */
  it('summarises a fixed set of fields, whatever else Stats grows', () => {
    const { state } = recordSession('marathon', 99, [['moveLeft'], ['hardDrop'], []]);
    const fingerprint = replayFingerprint(state);

    expect(fingerprint.split('|')).toHaveLength(9);
    expect(fingerprint.split('|').slice(0, 8)).toEqual([
      String(state.tick),
      state.status,
      state.endReason ?? '-',
      String(state.stats.score),
      String(state.stats.lines),
      String(state.stats.level),
      String(state.stats.piecesPlaced),
      String(state.stats.attackSent),
    ]);

    // A stat the fingerprint does not name must leave it exactly where it was.
    const widened = { ...state, stats: { ...state.stats, countedSomethingNew: 7 } };
    expect(replayFingerprint(widened)).toBe(fingerprint);
  });
});
