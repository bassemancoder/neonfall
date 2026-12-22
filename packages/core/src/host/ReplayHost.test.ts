import { describe, expect, it, vi } from 'vitest';
import { Match, MatchReplayRecorder, localMatchConfig, playMatchReplay, type BoardEvents, type MatchReplay } from '../game';
import { DAILY_RULES_VERSION, dailyChallengeId, dailyMatchRequest, dailyWindow, type DailyModeId } from '../net/dailyChallenge';
import type { RotationMode } from '../engine/types';
import type { Clock } from './clock';
import { ReplayHost } from './ReplayHost';
import type { ReplaySpeed, ReplayToWorker, WorkerToMain } from './protocol';

class ManualClock implements Clock {
  private current: (() => void) | null = null;
  readonly callbacks: Array<() => void> = [];
  get running(): boolean { return this.current !== null; }
  start(callback: () => void): void { this.current = callback; this.callbacks.push(callback); }
  stop(): void { this.current = null; }
  advance(pulses = 1): void { for (let index = 0; index < pulses; index++) this.current?.(); }
}

function recording(mode: DailyModeId = 'ultra', rotationMode: RotationMode = 'srs') {
  const window = dailyWindow(Date.parse('2026-09-16T12:00:00Z'));
  const config = localMatchConfig({ ...dailyMatchRequest({
    ...window, id: dailyChallengeId(window.date, mode), mode, seed: 42, rulesVersion: DAILY_RULES_VERSION,
  }), gameConfig: { softDropMultiplier: 40, rotationMode } });
  const match = new Match(config);
  const frames: MatchReplay['frames'] = [];
  const events: BoardEvents[] = [];
  for (let tick = 1; !match.finished && tick <= 1000; tick++) {
    if (tick % 3 === 0) {
      const inputs: MatchReplay['frames'] = [
        { tick, playerId: 'p1', actions: ['rotateCw'] },
        { tick, playerId: 'p1', actions: ['moveLeft', 'hardDrop'] },
      ];
      frames.push(...inputs);
      for (const frame of inputs) match.enqueue(frame.playerId, frame.actions);
    }
    events.push(...match.advance().events);
  }
  expect(match.finished).toBe(true);
  const snapshot = match.snapshot();
  const replay: MatchReplay = { version: 1, config, frames, totalTicks: snapshot.tick };
  return { replay, snapshot, events };
}

function harness() {
  const clock = new ManualClock();
  const posted: WorkerToMain[] = [];
  const host = new ReplayHost({ post: (message) => posted.push(message) }, clock);
  const snapshots = () => posted.filter((message) => message.type === 'snapshot');
  const seeks = () => posted.filter((message) => message.type === 'replaySeeked');
  return { clock, posted, host, snapshots, seeks };
}

describe('recorded match hosting', () => {
  it.each([
    { matchMode: 'solo', playerCount: 1 },
    { matchMode: 'coop', playerCount: 2 },
    { matchMode: 'coop', playerCount: 4, extended: true },
    { matchMode: 'versus', playerCount: 4 },
    { matchMode: 'versusWar', playerCount: 3 },
    { matchMode: 'versusWar', playerCount: 4, powers: true },
    { matchMode: 'teamWar', playerCount: 4 },
  ] as const)('replays and seeks every Architect $matchMode well and reward at all speeds', (variant) => {
    const config = localMatchConfig({
      ...variant, gameMode: 'architect', seed: 42, playerOrder: [2, 3, 0, 1],
    });
    for (const board of config.boards) for (const player of board.players) {
      player.config = { rotationMode: player.seat % 2 === 0 ? 'stable' : 'srs', softDropMultiplier: 25 };
    }
    const match = new Match(config);
    const recorder = new MatchReplayRecorder(config, 500, 2000);
    match.setRecorder(recorder);
    const events: BoardEvents[] = [];
    for (let tick = 1; tick <= 100 && !match.finished; tick++) {
      for (const player of match.players) {
        match.enqueue(player.id, ['hardDrop']);
      }
      events.push(...match.advance().events);
    }
    const terminal = match.snapshot();
    expect(terminal.finished).toBe(true);
    expect(terminal.boards.every((board) => board.architect!.completed > 0)).toBe(true);
    const replay = recorder.finish(terminal.tick);
    const before = structuredClone(replay);
    for (const speed of [1, 2, 4] as const) {
      const { host, clock, snapshots, seeks } = harness();
      try {
        host.handle({ type: 'startReplay', replay, speed });
        expect(clock.running).toBe(false);
        host.handle({ type: 'resume' });
        clock.advance(terminal.tick);
        expect(clock.running).toBe(false);
        expect(snapshots().at(-1)!.snapshot).toEqual(terminal);
        expect(snapshots().flatMap((message) => message.events)).toEqual(events);
        for (const [index, tick] of [1, Math.floor(terminal.tick / 2), 0, terminal.tick, 1].entries()) {
          const deliveredEvents = snapshots().flatMap((message) => message.events).length;
          host.handle({ type: 'replaySeek', tick, requestId: index + 1 });
          expect(seeks().at(-1)!.snapshot).toEqual(playMatchReplay({ ...replay, totalTicks: tick }).snapshot());
          expect(snapshots().flatMap((message) => message.events)).toHaveLength(deliveredEvents);
          expect(clock.running).toBe(false);
        }
      } finally {
        host.dispose();
      }
    }
    expect(replay).toEqual(before);
  });

  it.each(['coop', 'versusWar', 'teamWar'] as const)('seeks Cosmic %s through warnings and impacts at every speed', (matchMode) => {
    const config = localMatchConfig({ gameMode: 'cosmic', matchMode, seed: 7, playerCount: 4,
      playerOrder: [2, 3, 0, 1], powers: true, extended: true });
    const match = new Match(config);
    const frames: MatchReplay['frames'] = [];
    const events: BoardEvents[] = [];
    for (let tick = 1; tick <= 1400 && !match.finished; tick++) {
      if (tick === 1 || tick >= 1100) for (const player of match.players) {
        const frame: MatchReplay['frames'][number] = { tick, playerId: player.id, actions: ['hardDrop'] };
        frames.push(frame);
        match.enqueue(player.id, frame.actions);
      }
      events.push(...match.advance().events);
    }
    expect(events.flatMap((board) => board.events).some((event) => event.kind === 'cosmicImpact')).toBe(true);
    expect(match.finished).toBe(true);
    const replay: MatchReplay = { version: 1, config, frames, totalTicks: match.snapshot().tick };
    for (const speed of [1, 2, 4] as const) {
      const { host, clock, snapshots, seeks } = harness();
      host.handle({ type: 'startReplay', replay, speed });
      host.handle({ type: 'resume' });
      clock.advance(replay.totalTicks);
      expect(snapshots().at(-1)!.snapshot).toEqual(match.snapshot());
      expect(snapshots().flatMap((message) => message.events)).toEqual(events);
      for (const [index, tick] of [920, 945, 899, 0, replay.totalTicks].entries()) {
        host.handle({ type: 'replaySeek', tick, requestId: index + 1 });
        expect(seeks().at(-1)!.snapshot).toEqual(playMatchReplay({ ...replay, totalTicks: tick }).snapshot());
      }
      host.dispose();
    }
  });

  it('keeps playing every versus board after the scoring player is eliminated', () => {
    const config = localMatchConfig({ matchMode: 'versus', gameMode: 'marathon', seed: 42, playerCount: 3, playerOrder: [2, 0, 1] });
    const match = new Match(config);
    const frames: MatchReplay['frames'] = [];
    const events: BoardEvents[] = [];
    for (let tick = 1; !match.finished && tick < 2000; tick++) {
      const playerId = tick < 100 ? 'p1' : 'p2';
      const frame: MatchReplay['frames'][number] = { tick, playerId, actions: ['rotateCw', 'hardDrop'] };
      frames.push(frame);
      match.enqueue(playerId, frame.actions);
      events.push(...match.advance().events);
    }
    const snapshot = match.snapshot();
    expect(snapshot.finished).toBe(true);
    expect(snapshot.boards[1].stats.elapsedTicks).toBeLessThan(snapshot.tick);
    expect(snapshot.outcome.winnerId).toBe('p3');
    const replay: MatchReplay = { version: 1, config, frames, totalTicks: snapshot.tick };
    for (const speed of [1, 2, 4] as const) {
      const { host, clock, snapshots, seeks } = harness();
      host.handle({ type: 'startReplay', replay, speed });
      host.handle({ type: 'resume' });
      clock.advance(replay.totalTicks);
      expect(snapshots().at(-1)!.snapshot).toEqual(snapshot);
      expect(snapshots().flatMap((message) => message.events)).toEqual(events);
      for (const [index, tick] of [snapshot.boards[1].stats.elapsedTicks, 0, replay.totalTicks].entries()) {
        host.handle({ type: 'replaySeek', tick, requestId: index + 1 });
        expect(seeks().at(-1)!.snapshot).toEqual(playMatchReplay({ ...replay, totalTicks: tick }).snapshot());
      }
      host.dispose();
    }
  });

  it('replays and seeks a complete shared-well match with both pilots at every speed', () => {
    const config = localMatchConfig({ matchMode: 'coop', gameMode: 'marathon', seed: 42, playerCount: 2, playerOrder: [1, 0] });
    const match = new Match(config);
    const frames: MatchReplay['frames'] = [];
    const events: BoardEvents[] = [];
    for (let tick = 1; !match.finished && tick <= 1000; tick++) {
      if (tick % 3 === 0) {
        for (const playerId of ['p2', 'p1']) {
          const frame: MatchReplay['frames'][number] = { tick, playerId, actions: ['rotateCw', 'hardDrop'] };
          frames.push(frame);
          match.enqueue(playerId, frame.actions);
        }
      }
      events.push(...match.advance().events);
    }
    expect(match.finished).toBe(true);
    const snapshot = match.snapshot();
    const replay: MatchReplay = { version: 1, config, frames, totalTicks: snapshot.tick };
    for (const speed of [1, 2, 4] as const) {
      const { host, clock, snapshots, seeks } = harness();
      host.handle({ type: 'startReplay', replay, speed });
      host.handle({ type: 'resume' });
      clock.advance(replay.totalTicks);
      expect(snapshots().at(-1)!.snapshot).toEqual(snapshot);
      expect(snapshots().flatMap((message) => message.events)).toEqual(events);
      expect(clock.running).toBe(false);
      for (const [index, tick] of [9, 3, 0, replay.totalTicks].entries()) {
        host.handle({ type: 'replaySeek', tick, requestId: index + 1 });
        expect(seeks().at(-1)!.snapshot).toEqual(playMatchReplay({ ...replay, totalTicks: tick }).snapshot());
      }
      host.dispose();
    }
  });

  it.each(['ultra', 'marathon'] as const)('seeks %s to exact forward, backward, opening and terminal states without historical events', (mode) => {
    for (const rotationMode of ['srs', 'stable'] as const) {
      const { replay, snapshot } = recording(mode, rotationMode);
      const { host, clock, snapshots, seeks } = harness();
      host.handle({ type: 'startReplay', replay, speed: 4 });
      const targets = [9, 3, 0, replay.totalTicks, 6];
      for (const [index, tick] of targets.entries()) {
        host.handle({ type: 'replaySeek', tick, requestId: index + 1 });
        expect(seeks().at(-1)).toEqual({
          type: 'replaySeeked', requestId: index + 1,
          snapshot: playMatchReplay({ ...replay, totalTicks: tick }).snapshot(),
        });
        expect(clock.running).toBe(false);
      }
      expect(snapshots()).toHaveLength(1);
      host.handle({ type: 'resume' });
      clock.advance();
      expect(snapshots().at(-1)!.snapshot.tick).toBe(10);
      clock.advance(1000);
      expect(snapshots().at(-1)!.snapshot).toEqual(snapshot);
      host.dispose();
    }
  });

  it('clamps seeks, preserves running playback and speed, and rejects invalid seek values', () => {
    const { replay, snapshot } = recording();
    const { host, clock, snapshots, seeks } = harness();
    host.handle({ type: 'startReplay', replay, speed: 2 });
    host.handle({ type: 'resume' });
    clock.advance();
    const previous = clock.callbacks[0];
    host.handle({ type: 'replaySeek', tick: -10, requestId: 1 });
    expect(seeks().at(-1)!.snapshot.tick).toBe(0);
    expect(clock.running).toBe(true);
    previous();
    expect(snapshots().at(-1)!.snapshot.tick).toBe(2);
    clock.advance();
    expect(snapshots().at(-1)!.snapshot.tick).toBe(2);
    host.handle({ type: 'replaySeek', tick: replay.totalTicks + 100, requestId: 2 });
    expect(seeks().at(-1)!.snapshot).toEqual(snapshot);
    expect(clock.running).toBe(false);
    for (const tick of [NaN, Infinity, 0.5]) {
      expect(() => host.handle({ type: 'replaySeek', tick, requestId: 3 })).toThrow('Invalid replay seek');
    }
    expect(() => host.handle({ type: 'replaySeek', tick: 0, requestId: 0 })).toThrow('Invalid replay seek');
    host.dispose();
  });

  it('yields long seeks, keeps only the latest request, and cancels pending work on replacement or disposal', () => {
    vi.useFakeTimers();
    const { replay } = recording();
    const match = new Match(replay.config);
    while (!match.finished) match.step();
    const longReplay = { ...replay, frames: [], totalTicks: match.snapshot().tick };
    expect(longReplay.totalTicks).toBeGreaterThan(3600);
    const { host, clock, posted, seeks } = harness();
    try {
      host.handle({ type: 'startReplay', replay: longReplay, speed: 1 });
      host.handle({ type: 'replaySeek', tick: longReplay.totalTicks, requestId: 1 });
      expect(seeks()).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(1);
      host.handle({ type: 'replaySeek', tick: 120, requestId: 2 });
      vi.runAllTimers();
      expect(seeks()).toHaveLength(1);
      expect(seeks()[0]).toMatchObject({ requestId: 2, snapshot: { tick: 120 } });
      host.handle({ type: 'replaySeek', tick: longReplay.totalTicks - 1, requestId: 3 });
      host.handle({ type: 'resume' });
      host.handle({ type: 'pause' });
      vi.runAllTimers();
      expect(seeks().at(-1)!.snapshot.tick).toBe(longReplay.totalTicks - 1);
      expect(clock.running).toBe(false);
      host.handle({ type: 'replaySeek', tick: 0, requestId: 4 });
      host.handle({ type: 'replaySeek', tick: longReplay.totalTicks, requestId: 5 });
      host.handle({ type: 'startReplay', replay, speed: 1 });
      vi.runAllTimers();
      expect(seeks().at(-1)!.requestId).toBe(4);
      host.handle({ type: 'startReplay', replay: longReplay, speed: 1 });
      host.handle({ type: 'replaySeek', tick: longReplay.totalTicks, requestId: 6 });
      host.dispose();
      const count = posted.length;
      vi.runAllTimers();
      expect(posted).toHaveLength(count);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      host.dispose();
      vi.useRealTimers();
    }
  });

  it.each([0.25, 0.5, 1, 2, 4] as const)('reconstructs every input and terminal board at %sx without skipping simulation ticks', (speed: ReplaySpeed) => {
    for (const mode of ['ultra', 'marathon'] as const) for (const rotationMode of ['srs', 'stable'] as const) {
      const expected = recording(mode, rotationMode);
      const { host, clock, posted, snapshots } = harness();
      host.handle({ type: 'startReplay', replay: expected.replay, speed });
      expect(clock.running).toBe(false);
      expect(snapshots()[0].snapshot.tick).toBe(0);
      host.handle({ type: 'resume' });
      clock.advance(2);
      expect(snapshots().at(-1)!.snapshot.tick).toBe(Math.floor(speed * 2));
      clock.advance(8);
      // Slow speeds run one tick every few steps and post nothing in between.
      const reached = Math.min(Math.floor(speed * 10), expected.replay.totalTicks);
      expect(snapshots().at(-1)!.snapshot.tick).toBe(reached);
      if (speed < 1) expect(snapshots()).toHaveLength(1 + reached);
      clock.advance(Math.ceil(expected.replay.totalTicks / speed));
      expect(snapshots().at(-1)!.snapshot).toEqual(expected.snapshot);
      expect(snapshots().flatMap((message) => message.events)).toEqual(expected.events);
      expect(snapshots()).toHaveLength(1 + Math.ceil(expected.replay.totalTicks / Math.max(1, speed)));
      expect(clock.running).toBe(false);
      const count = posted.length;
      host.handle({ type: 'resume' });
      clock.advance(10);
      expect(posted).toHaveLength(count);
      expect(posted.some((message) => message.type === 'replay')).toBe(false);
      host.dispose();
    }
  });

  it('keeps slow-speed progress across pause and speed changes and restarts it on a seek', () => {
    const { replay } = recording();
    const { host, clock, snapshots, seeks } = harness();
    host.handle({ type: 'startReplay', replay, speed: 0.25 });
    host.handle({ type: 'resume' });
    clock.advance(3);
    expect(snapshots().at(-1)!.snapshot.tick).toBe(0);
    host.handle({ type: 'pause' });
    host.handle({ type: 'resume' });
    clock.advance();
    expect(snapshots().at(-1)!.snapshot.tick).toBe(1);
    host.handle({ type: 'replaySpeed', speed: 0.5 });
    clock.advance(3);
    expect(snapshots().at(-1)!.snapshot.tick).toBe(2);
    host.handle({ type: 'replaySeek', tick: 10, requestId: 1 });
    expect(seeks().at(-1)!.snapshot.tick).toBe(10);
    host.handle({ type: 'resume' });
    clock.advance();
    expect(snapshots().at(-1)!.snapshot.tick).toBe(2);
    clock.advance();
    expect(snapshots().at(-1)!.snapshot.tick).toBe(11);
    expect(() => host.handle({ type: 'replaySpeed', speed: 3 as ReplaySpeed })).toThrow('Unsupported replay speed');
    host.dispose();
  });

  it('preserves the cursor across pause and speed changes, ignoring stale callbacks and gameplay messages', () => {
    const { replay, snapshot } = recording();
    const { host, clock, posted, snapshots } = harness();
    host.handle({ type: 'startReplay', replay, speed: 1 });
    host.handle({ type: 'resume' });
    clock.advance(2);
    const oldTick = clock.callbacks[0];
    host.handle({ type: 'pause' });
    host.handle({ type: 'replaySpeed', speed: 4 });
    clock.advance(100);
    oldTick();
    expect(snapshots().at(-1)!.snapshot.tick).toBe(2);
    host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] } as unknown as ReplayToWorker);
    host.handle({ type: 'resume' });
    oldTick();
    clock.advance();
    expect(snapshots().at(-1)!.snapshot.tick).toBe(6);
    clock.advance(1000);
    expect(snapshots().at(-1)!.snapshot).toEqual(snapshot);
    host.dispose();
    const count = posted.length;
    host.handle({ type: 'startReplay', replay, speed: 1 });
    for (const callback of clock.callbacks) callback();
    expect(posted).toHaveLength(count);
  });

  it('rejects unsupported versions, oversized tick counts, duplicate drops and mismatched completion', () => {
    const { replay } = recording();
    const { host, clock } = harness();
    expect(() => host.handle({ type: 'startReplay', replay: { ...replay, version: 2 as 1 }, speed: 1 })).toThrow('Unsupported');
    expect(() => host.handle({ type: 'startReplay', replay: { ...replay, totalTicks: 216001 }, speed: 1 })).toThrow('Unsupported');
    expect(() => host.handle({ type: 'startReplay', replay: { ...replay, frames: [
      { tick: 1, playerId: 'p1', actions: ['hardDrop', 'hardDrop'] },
    ] }, speed: 1 })).toThrow('Invalid replay input');
    host.handle({ type: 'startReplay', replay: { ...replay, frames: [] }, speed: 1 });
    host.handle({ type: 'resume' });
    expect(() => clock.advance(1000)).toThrow('terminal tick');
    expect(clock.running).toBe(false);
    host.dispose();
  });

  it('does not let reentrant terminal callbacks stop a replacement recording', () => {
    const { replay } = recording();
    const clock = new ManualClock();
    let replaced = false;
    const host = new ReplayHost({ post: (message) => {
      if (message.type === 'snapshot' && message.snapshot.finished && !replaced) {
        replaced = true;
        host.handle({ type: 'startReplay', replay, speed: 1 });
        host.handle({ type: 'resume' });
      }
    } }, clock);
    host.handle({ type: 'startReplay', replay, speed: 1 });
    host.handle({ type: 'resume' });
    clock.advance(replay.totalTicks);
    expect(replaced).toBe(true);
    expect(clock.running).toBe(true);
    host.dispose();
  });
});