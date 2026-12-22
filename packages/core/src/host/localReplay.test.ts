import { describe, expect, it } from 'vitest';
import { GAME_MODE_IDS } from '../engine/modes';
import { isRecordableGameMode } from '../engine/modes/capabilities';
import { createRng } from '../engine/rng';
import { HeuristicBot } from '../bot/HeuristicBot';
import { Match, MatchReplayRecorder, localMatchConfig, soloMatchConfig } from '../game';
import { maxTicksFor } from '../net/leaderboard';
import { MatchHost } from './MatchHost';
import { ReplayHost } from './ReplayHost';
import type { WorkerToMain } from './protocol';
import { LOCAL_REPLAY_MAX_FRAMES, LOCAL_REPLAY_MAX_TICKS, supportsLocalReplay } from './localReplay';

function clock() {
  let callback: (() => void) | null = null;
  return {
    get running() { return callback !== null; },
    start(next: () => void) { callback = next; },
    stop() { callback = null; },
    advance() { callback?.(); },
  };
}

describe('local solo replay policy', () => {
  it('admits Architect local and public playback without starting before resume', () => {
    const config = soloMatchConfig({ gameMode: 'architect', seed: 7 });
    expect(supportsLocalReplay(config)).toBe(true);
    const timer = clock();
    const messages: WorkerToMain[] = [];
    const host = new ReplayHost({ post: (message) => messages.push(message) }, timer);
    try {
      for (const purpose of ['local', 'public'] as const) {
        expect(() => host.handle({ type: 'startReplay', purpose, speed: 1,
          replay: { version: 1, config, frames: [], totalTicks: 1 },
        })).not.toThrow();
        expect(messages.at(-1)).toMatchObject({
          type: 'snapshot', snapshot: { tick: 0, gameMode: 'architect', boards: [{ architect: { completed: 0 } }] },
        });
        expect(timer.running).toBe(false);
      }
    } finally {
      host.dispose();
    }
  });

  it('accepts every local real-time game: solo, Daily, custom durations, multiplayer and CPU seats', () => {
    const solo = localMatchConfig({ gameMode: 'chill', chillLevel: 5, matchMode: 'versus', playerCount: 1, seed: 7 });
    expect(supportsLocalReplay(solo)).toBe(true);
    expect(supportsLocalReplay({ ...solo, dailyChallengeId: 'daily:2026-09-20:marathon' })).toBe(true);
    expect(supportsLocalReplay({ ...solo, maxDurationTicks: 500 })).toBe(true);
    expect(supportsLocalReplay(localMatchConfig({ gameMode: 'marathon', matchMode: 'coop', playerCount: 2, seed: 7 }))).toBe(true);
    const cpu = localMatchConfig({ gameMode: 'marathon', matchMode: 'versusWar', playerCount: 2, seed: 7, powers: true,
      bots: [null, { difficulty: 'hard' }] });
    expect(supportsLocalReplay(cpu)).toBe(true);
    cpu.boards[1].players[0].substituteBot = { difficulty: 'normal' };
    expect(supportsLocalReplay(cpu)).toBe(false);
  });

  it('replays a local War match with a CPU exactly, but keeps public playback human-only', () => {
    const config = localMatchConfig({ gameMode: 'marathon', matchMode: 'versusWar', playerCount: 2, seed: 11, powers: true,
      bots: [null, { difficulty: 'hard' }] });
    const timer = clock();
    const recorded: WorkerToMain[] = [];
    const live = new MatchHost({ post: (message) => recorded.push(message) }, timer);
    live.handle({ type: 'start', config, recordMaxTicks: LOCAL_REPLAY_MAX_TICKS, recordMaxFrames: LOCAL_REPLAY_MAX_FRAMES });
    for (let tick = 1; tick <= 20_000 && !recorded.some((message) => message.type === 'replay'); tick++) {
      if (tick % 30 === 0) live.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
      timer.advance();
    }
    live.dispose();
    const replay = recorded.find((message) => message.type === 'replay')?.replay;
    const terminal = recorded.filter((message) => message.type === 'snapshot').at(-1);
    expect(replay).toBeDefined();
    if (!replay || terminal?.type !== 'snapshot') return;
    expect(replay.frames.some((frame) => frame.playerId === 'p2')).toBe(true);

    const playback = clock();
    const messages: WorkerToMain[] = [];
    const host = new ReplayHost({ post: (message) => messages.push(message) }, playback);
    try {
      expect(() => host.handle({ type: 'startReplay', replay, speed: 4, purpose: 'public' })).toThrow('Unsupported replay players');
      host.handle({ type: 'startReplay', replay, speed: 4, purpose: 'local' });
      host.handle({ type: 'resume' });
      while (playback.running) playback.advance();
      const last = messages.filter((message) => message.type === 'snapshot').at(-1);
      expect(last?.type === 'snapshot' && last.snapshot).toEqual(terminal.snapshot);
    } finally {
      host.dispose();
    }
  });

  it('keeps both exact production recording boundaries and releases an overflowed log', () => {
    expect(LOCAL_REPLAY_MAX_TICKS).toBe(60 * 60 * 60);
    expect(LOCAL_REPLAY_MAX_FRAMES).toBe(120_000);
    const config = soloMatchConfig({ gameMode: 'marathon', seed: 7 });
    const ticks = new MatchReplayRecorder(config, LOCAL_REPLAY_MAX_TICKS, LOCAL_REPLAY_MAX_FRAMES);
    ticks.record(LOCAL_REPLAY_MAX_TICKS, 'p1', ['hardDrop']);
    expect(ticks.truncated).toBe(false);
    expect(ticks.finish().totalTicks).toBe(LOCAL_REPLAY_MAX_TICKS);
    ticks.record(LOCAL_REPLAY_MAX_TICKS + 1, 'p1', []);
    expect(ticks.truncated).toBe(true);
    expect(ticks.finish().frames).toEqual([]);
    const frames = new MatchReplayRecorder(config, LOCAL_REPLAY_MAX_TICKS, LOCAL_REPLAY_MAX_FRAMES);
    for (let tick = 1; tick <= LOCAL_REPLAY_MAX_FRAMES; tick++) frames.record(tick, 'p1', ['rotateCw']);
    expect(frames.truncated).toBe(false);
    expect(frames.finish().frames).toHaveLength(LOCAL_REPLAY_MAX_FRAMES);
    frames.record(LOCAL_REPLAY_MAX_FRAMES + 1, 'p1', ['rotateCw']);
    expect(frames.truncated).toBe(true);
    expect(frames.finish().frames).toEqual([]);
  });

  it.each(['exact', 'ticks', 'frames'] as const)('reports %s recording completion before the terminal snapshot without changing play', (limit) => {
    const config = soloMatchConfig({ gameMode: 'marathon', seed: 7 });
    const expected = new Match(config);
    while (!expected.finished) {
      expected.enqueue('p1', ['hardDrop']);
      expected.step();
    }
    const terminal = expected.snapshot();
    const timer = clock();
    const messages: WorkerToMain[] = [];
    const host = new MatchHost({ post: (message) => messages.push(message) }, timer);
    host.handle({ type: 'start', config,
      recordMaxTicks: terminal.tick - (limit === 'ticks' ? 1 : 0),
      recordMaxFrames: terminal.tick - (limit === 'frames' ? 1 : 0),
    });
    for (let tick = 1; tick <= terminal.tick; tick++) {
      host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
      timer.advance();
    }
    expect(messages.at(-1)).toEqual({ type: 'snapshot', snapshot: terminal, events: expect.any(Array) });
    if (limit === 'exact') expect(messages.at(-2)).toMatchObject({ type: 'replay', replay: { totalTicks: terminal.tick } });
    else expect(messages.at(-2)).toEqual({ type: 'replayUnavailable', matchId: config.matchId, reason: 'limit' });
    expect(timer.running).toBe(false);
    host.dispose();
  });

  it.each(GAME_MODE_IDS.filter(isRecordableGameMode).flatMap((gameMode) =>
    (['srs', 'stable'] as const).flatMap((rotationMode) =>
      (gameMode === 'chill' ? [1, 5, 20] : [1]).map((chillLevel) => ({ gameMode, rotationMode, chillLevel })),
    ),
  ))('replays $gameMode level $chillLevel with $rotationMode exactly and seeks back after completion', ({ gameMode, rotationMode, chillLevel }) => {
    const config = soloMatchConfig({ gameMode, seed: 7, gameConfig: { rotationMode, softDropMultiplier: 25 },
      ...(gameMode === 'chill' ? { chillLevel } : {}),
    });
    const match = new Match(config);
    const recorder = new MatchReplayRecorder(config, LOCAL_REPLAY_MAX_TICKS, LOCAL_REPLAY_MAX_FRAMES);
    match.setRecorder(recorder);
    for (let tick = 1; tick < 1500 && !match.finished; tick++) {
      if (tick === 1) match.enqueue('p1', ['hold', 'rotateCw']);
      if (tick > (gameMode === 'cosmic' ? 1100 : 10)) match.enqueue('p1', ['rotateCw', 'hardDrop']);
      match.step();
    }
    expect(match.finished).toBe(true);
    const terminal = match.snapshot();
    const replay = recorder.finish(terminal.tick);
    const before = structuredClone(replay);
    for (const speed of [1, 2, 4] as const) {
      const timer = clock();
      const messages: WorkerToMain[] = [];
      const host = new ReplayHost({ post: (message) => messages.push(message) }, timer);
      host.handle({ type: 'startReplay', replay, speed, purpose: 'local' });
      host.handle({ type: 'resume' });
      for (let pulse = 0; pulse < terminal.tick; pulse++) timer.advance();
      expect(messages.at(-1)).toMatchObject({ type: 'snapshot', snapshot: terminal });
      host.handle({ type: 'replaySeek', tick: 0, requestId: 1 });
      expect(messages.at(-1)).toEqual({ type: 'replaySeeked', snapshot: new Match(config).snapshot(), requestId: 1 });
      host.handle({ type: 'replaySeek', tick: terminal.tick, requestId: 2 });
      expect(messages.at(-1)).toEqual({ type: 'replaySeeked', snapshot: terminal, requestId: 2 });
      host.dispose();
    }
    expect(replay).toEqual(before);
  });

  it('separates local Sprint/Practice bounds from public playback and rejects local overflow', () => {
    const host = new ReplayHost({ post: () => undefined }, clock());
    for (const gameMode of ['sprint', 'chill'] as const) {
      const replay = { version: 1 as const, config: soloMatchConfig({ gameMode, seed: 7 }), frames: [],
        totalTicks: gameMode === 'sprint' ? maxTicksFor('sprint') + 1 : 1 };
      expect(() => host.handle({ type: 'startReplay', replay, speed: 1 })).toThrow('Unsupported');
      expect(() => host.handle({ type: 'startReplay', replay, speed: 1, purpose: 'local' })).not.toThrow();
      expect(() => host.handle({ type: 'startReplay', replay: { ...replay, totalTicks: LOCAL_REPLAY_MAX_TICKS }, speed: 1, purpose: 'local' })).not.toThrow();
      expect(() => host.handle({ type: 'startReplay', replay: { ...replay, totalTicks: LOCAL_REPLAY_MAX_TICKS + 1 }, speed: 1, purpose: 'local' })).toThrow('Unsupported');
      expect(() => host.handle({ type: 'startReplay', replay: { ...replay, frames: Array.from({ length: LOCAL_REPLAY_MAX_FRAMES + 1 }, () => ({
        tick: 1, playerId: 'p1', actions: [],
      })) }, speed: 1, purpose: 'local' })).toThrow('Unsupported');
    }
    host.dispose();
  });

  it.each(['sprint', 'ultra', 'blitz'] as const)('retains normal %s goal/time completion in local playback', (gameMode) => {
    const config = soloMatchConfig({ gameMode, seed: 4, gameConfig: { rotationMode: 'stable', softDropMultiplier: 40 } });
    const match = new Match(config);
    const recorder = new MatchReplayRecorder(config, LOCAL_REPLAY_MAX_TICKS, LOCAL_REPLAY_MAX_FRAMES);
    match.setRecorder(recorder);
    const planner = new HeuristicBot({
      playerId: 'p1', seat: 0, difficulty: 'hard', rng: createRng(4), rotationMode: 'stable',
    });
    for (let tick = 1; !match.finished && tick <= maxTicksFor(gameMode); tick++) {
      const snapshot = match.snapshot();
      const board = snapshot.boards[0];
      match.enqueue('p1', planner.observe({ tick: snapshot.tick, matchMode: 'solo', gameMode,
        board, pilot: board.pilots[0], opponents: [] }));
      match.step();
    }
    const terminal = match.snapshot();
    expect(terminal.finished).toBe(true);
    expect(terminal.boards[0].endReason).toBe(gameMode === 'sprint' ? 'goalReached' : 'timeUp');
    const timer = clock();
    let latest: WorkerToMain | undefined;
    const host = new ReplayHost({ post: (message) => { latest = message; } }, timer);
    host.handle({ type: 'startReplay', replay: recorder.finish(terminal.tick), speed: 4, purpose: 'local' });
    host.handle({ type: 'resume' });
    for (let tick = 0; tick < terminal.tick; tick += 4) timer.advance();
    expect(latest).toMatchObject({ type: 'snapshot', snapshot: terminal });
    host.dispose();
  });
});
