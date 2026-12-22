import { describe, expect, it } from 'vitest';
import { BotDirector } from '../bot';
import { createArchitectState } from '../engine/architect';
import { BOT_DIFFICULTIES } from '../engine/bots';
import { DEFAULT_GAME_CONFIG } from '../engine/types';
import { createMatch, localMatchConfig, MatchReplayRecorder, playMatchReplay } from '../game';
import type { MatchConfig, MatchSnapshot } from '../game/Match';
import type { Clock } from './clock';
import { MatchHost } from './MatchHost';
import { play } from './botTestHelpers';

const seed = Array.from({ length: 100 }, (_, index) => index + 1)
  .find((candidate) => createArchitectState(candidate).current === 'lowProfile')!;

function openingCompletion(config: MatchConfig): MatchSnapshot {
  const state: { latest: MatchSnapshot | null; pulse: (() => void) | null } = { latest: null, pulse: null };
  const clock: Clock = {
    start(onTick) { state.pulse = onTick; },
    stop() { state.pulse = null; },
    get running() { return state.pulse !== null; },
  };
  const host = new MatchHost({ post(message) {
    if (message.type === 'snapshot') state.latest = message.snapshot;
  } }, clock);
  try {
    host.handle({ type: 'start', config });
    for (let tick = 0; tick < 700 && !state.latest!.boards.every((board) => board.architect!.completed > 0); tick++) state.pulse?.();
    return state.latest!;
  } finally {
    host.dispose();
  }
}

describe('Architect bots through the match host', () => {
  it.each(BOT_DIFFICULTIES)('reproduces %s through legal host inputs and completes the opening blueprint', (difficulty) => {
    const config = localMatchConfig({
      gameMode: 'architect', matchMode: 'versus', seed, playerCount: 2,
      bots: [{ difficulty }, { difficulty }],
    });
    const original = structuredClone(config);
    const first = openingCompletion(config);
    expect(play(config, first.tick)).toEqual(first);
    expect(first.boards).toHaveLength(2);
    for (const board of first.boards) {
      expect(board.stats.piecesPlaced).toBeGreaterThanOrEqual(3);
      expect(board.architect!.completed).toBeGreaterThan(0);
    }
    expect(config).toEqual(original);
  });

  it.each([
    { matchMode: 'coop', extended: false, powers: false },
    { matchMode: 'coop', extended: true, powers: false },
    { matchMode: 'versusWar', extended: false, powers: true },
    { matchMode: 'teamWar', extended: false, powers: false },
  ] as const)('preserves exact objective/board replay in $matchMode (wide: $extended, powers: $powers)', (variant) => {
    const config = localMatchConfig({
      ...variant, gameMode: 'architect', seed, playerCount: 4,
      bots: BOT_DIFFICULTIES.map((difficulty) => ({ difficulty: variant.matchMode === 'versusWar' ? difficulty : 'normal' })),
    });
    const match = createMatch(config);
    const recorder = new MatchReplayRecorder(config);
    match.setRecorder(recorder);
    const director = new BotDirector(config);
    let snapshot = match.snapshot();
    for (let tick = 0; tick < 360 && !snapshot.finished; tick++) {
      const inputs = director.observe(snapshot);
      for (const input of inputs) {
        expect(input.actions).toHaveLength(1);
        match.enqueue(input.playerId, input.actions);
      }
      snapshot = match.advance().snapshot;
    }
    for (const board of snapshot.boards) {
      expect(board.architect).toBeDefined();
      for (const pilot of board.pilots) expect(pilot.stats.piecesPlaced).toBeGreaterThan(0);
    }
    expect(playMatchReplay(recorder.finish(snapshot.tick)).snapshot()).toEqual(snapshot);
  });

  it('uses Normal substitution without replacing the human identity, board, or frozen preferences', () => {
    const config = localMatchConfig({
      gameMode: 'architect', matchMode: 'coop', seed, playerCount: 2, extended: true,
    });
    config.boards[0].players[1].name = 'Returning';
    config.boards[0].players[1].config = {
      ...DEFAULT_GAME_CONFIG, rotationMode: 'stable',
    };
    const original = structuredClone(config);
    let tick: (() => void) | null = null;
    let latest: MatchSnapshot | null = null;
    const clock: Clock = {
      start(onTick) { tick = onTick; },
      stop() { tick = null; },
      get running() { return tick !== null; },
    };
    const host = new MatchHost({ post(message) {
      if (message.type === 'snapshot') latest = message.snapshot;
    } }, clock);
    const advance = (ticks: number) => {
      for (let index = 0; index < ticks; index++) tick?.();
      return latest!;
    };
    try {
      host.handle({ type: 'start', config });
      const before = advance(1);
      const human = before.boards[0].pilots[1];
      host.handle({ type: 'substitute', playerId: human.playerId, active: true });
      const waiting = advance(36);
      expect(waiting.boards[0].pilots[1].active).toEqual(human.active);
      expect(waiting.boards[0].pilots[1].stats.piecesPlaced).toBe(0);
      const playing = advance(300);
      expect(playing.boards[0].pilots[1].stats.piecesPlaced).toBeGreaterThan(0);
      expect(playing.boards[0].players[1]).toMatchObject({
        id: human.playerId, name: 'Returning', seat: 1, substituteBot: { difficulty: 'normal' },
      });
      expect(playing.boards[0].players[1].bot).toBeUndefined();
      host.handle({ type: 'substitute', playerId: human.playerId, active: false });
      const returned = advance(1);
      const count = returned.boards[0].pilots[1].stats.piecesPlaced;
      expect(returned.boards[0].players[1].substituteBot).toBeUndefined();
      expect(returned.boards[0].players[1].botAssisted).toBe(true);
      expect(advance(20).boards[0].pilots[1].stats.piecesPlaced).toBe(count);
      host.handle({ type: 'input', playerId: human.playerId, actions: ['hardDrop'] });
      expect(advance(1).boards[0].pilots[1].stats.piecesPlaced).toBe(count + 1);
      expect(config).toEqual(original);
    } finally {
      host.dispose();
    }
    expect(clock.running).toBe(false);
  });
});
