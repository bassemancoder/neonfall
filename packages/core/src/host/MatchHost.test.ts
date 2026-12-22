import { describe, expect, it } from 'vitest';
import type { InputAction } from '../engine/actions';
import { coopMatchConfig, localMatchConfig, playMatchReplay, soloMatchConfig, teamWarMatchConfig, versusMatchConfig } from '../game';
import type { Clock } from './clock';
import { MatchHost } from './MatchHost';
import type { WorkerToMain } from './protocol';

/** A clock the test drives by hand, so hosting can be verified without real time. */
class ManualClock implements Clock {
  private onTick: (() => void) | null = null;

  start(onTick: () => void): void {
    this.onTick = onTick;
  }

  stop(): void {
    this.onTick = null;
  }

  get running(): boolean {
    return this.onTick !== null;
  }

  advance(ticks = 1): void {
    for (let i = 0; i < ticks; i++) this.onTick?.();
  }
}

/** Retains stopped callbacks to model an already-queued timer task. */
class QueuedClock implements Clock {
  private current: (() => void) | null = null;
  readonly callbacks: Array<() => void> = [];

  start(onTick: () => void): void {
    this.current = onTick;
    this.callbacks.push(onTick);
  }

  stop(): void {
    this.current = null;
  }

  get running(): boolean {
    return this.current !== null;
  }

  advance(): void {
    this.current?.();
  }
}

function harness() {
  const posted: WorkerToMain[] = [];
  const clock = new ManualClock();
  const host = new MatchHost({ post: (message) => posted.push(message) }, clock);
  return { host, clock, posted };
}

const config = soloMatchConfig({ gameMode: 'marathon', seed: 7 });

describe('MatchHost', () => {
  it.each([false, true])('runs Architect lifecycle with requested recording=%s', (recording) => {
    const { host, clock, posted } = harness();
    const config = soloMatchConfig({ gameMode: 'architect', seed: 7 });
    const start = {
      type: 'start' as const, config,
      ...(recording ? { recordMaxTicks: 1000, recordMaxFrames: 1000 } : {}),
    };
    const latest = () => posted.filter((message) => message.type === 'snapshot').at(-1)!.snapshot;
    try {
      host.handle(start);
      const opening = structuredClone(latest());
      expect(opening.boards[0].architect).toMatchObject({ current: 'reinforcement', progress: 0, speedBonus: 500, completed: 0 });
      host.handle({ type: 'pause' });
      clock.advance(180);
      expect(latest()).toEqual(opening);
      host.handle({ type: 'resume' });
      clock.advance(120);
      const active = structuredClone(latest());
      expect(active.tick).toBe(120);
      expect(active.boards[0].architect?.speedBonus).toBe(Math.floor(500 * (4500 - 120) / 4500));
      host.handle({ type: 'pause' });
      clock.advance(3600);
      expect(latest()).toEqual(active);
      host.handle({ type: 'resume' });
      expect(clock.running).toBe(true);
      host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
      clock.advance();
      expect(latest().boards[0].pilots[0].stats.piecesPlaced).toBe(1);
      expect(latest().boards[0].players[0].substituteBot).toBeUndefined();
      expect(latest().boards[0].players[0].botAssisted).not.toBe(true);
      for (let drop = 0; drop < 100 && !latest().finished; drop++) {
        host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
        clock.advance();
      }
      const terminal = structuredClone(latest());
      expect(terminal.finished).toBe(true);
      expect(clock.running).toBe(false);
      host.handle({ type: 'resume' });
      clock.advance(3600);
      expect(latest()).toEqual(terminal);
      expect(posted.some((message) => message.type === 'replayUnavailable')).toBe(false);
      const replay = posted.find((message) => message.type === 'replay');
      expect(replay !== undefined).toBe(recording);
      if (replay?.type === 'replay') expect(playMatchReplay(replay.replay).snapshot()).toEqual(terminal);
      host.handle(start);
      expect(latest()).toEqual(opening);
      clock.advance();
      expect(latest().tick).toBe(1);
      expect(latest().boards[0].architect?.progress).toBe(0);
      expect(latest().boards[0].stats.piecesPlaced).toBe(0);
    } finally {
      host.dispose();
    }
    const count = posted.length;
    clock.advance();
    host.handle(start);
    expect(posted).toHaveLength(count);
  });

  it('accepts remote Architect starts and rejects unsupported overrides before scheduling ticks', () => {
    const { host, clock, posted } = harness();
    const config = soloMatchConfig({ gameMode: 'architect', seed: 7 });
    config.boards[0].players[0].local = false;
    try {
      for (const patch of [{ maxDurationTicks: 100 }, { dailyChallengeId: 'daily:2026-09-20:marathon' }]) {
        expect(() => host.handle({ type: 'start', config: { ...config, ...patch }, recordMaxTicks: 100 })).toThrow('Architect');
        expect(posted).toEqual([]);
        expect(clock.running).toBe(false);
      }
      host.handle({ type: 'start', config, recordMaxTicks: 100 });
      clock.advance();
      expect(posted.at(-1)).toMatchObject({ type: 'snapshot', snapshot: { gameMode: 'architect', tick: 1 } });
      expect(clock.running).toBe(true);
    } finally {
      host.dispose();
    }
  });

  it.each(['marathon', 'architect'] as const)('temporarily controls a %s human with a Normal bot and returns the live pilot', (gameMode) => {
    const { host, clock, posted } = harness();
    const config = coopMatchConfig({ gameMode, seed: 4242, playerCount: 2 });
    const original = structuredClone(config);
    host.handle({ type: 'start', config });
    clock.advance();
    host.handle({ type: 'presence', playerId: 'p2', connected: false });
    host.handle({ type: 'substitute', playerId: 'p2', active: true });
    host.handle({ type: 'input', playerId: 'p2', actions: ['hardDrop'] });
    clock.advance();
    const latest = () => {
      const message = posted.filter((entry) => entry.type === 'snapshot').at(-1)!;
      return message.snapshot;
    };
    expect(latest().boards[0].pilots[1].stats.piecesPlaced).toBe(0);
    expect(latest().boards[0].players[1]).toMatchObject({ connected: false, substituteBot: { difficulty: 'normal' } });
    clock.advance(360);
    const placed = latest().boards[0].pilots[1].stats.piecesPlaced;
    expect(placed).toBeGreaterThan(0);
    host.handle({ type: 'substitute', playerId: 'p2', active: false });
    host.handle({ type: 'presence', playerId: 'p2', connected: true });
    host.handle({ type: 'input', playerId: 'p2', actions: ['hardDrop'] });
    clock.advance();
    expect(latest().boards[0].pilots[1].stats.piecesPlaced).toBe(placed + 1);
    expect(latest().boards[0].players[1]).toMatchObject({ connected: true, botAssisted: true });
    expect(latest().boards[0].players[1].substituteBot).toBeUndefined();
    expect(config).toEqual(original);
    host.dispose();
  });

  it('substitutes the original Architect Team B pilot without moving seats, resetting progress or changing frozen controls', () => {
    const { host, clock, posted } = harness();
    const config = teamWarMatchConfig({
      gameMode: 'architect', seed: 42, playerCount: 4, playerOrder: [2, 3, 1, 0],
      gameConfig: { rotationMode: 'stable', softDropMultiplier: 40 },
    });
    const original = structuredClone(config);
    const latest = () => posted.filter((entry) => entry.type === 'snapshot').at(-1)!.snapshot;
    const board = () => latest().boards.find((entry) => entry.players.some((player) => player.id === 'p1'))!;
    const pilot = () => board().pilots.find((entry) => entry.playerId === 'p1')!;
    const player = () => board().players.find((entry) => entry.id === 'p1')!;
    try {
      host.handle({ type: 'start', config });
      host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
      clock.advance();
      expect(board().boardId).toBe('b2');
      expect(board().architect!.completed).toBe(1);
      const before = structuredClone(board());
      host.handle({ type: 'presence', playerId: 'p1', connected: false });
      host.handle({ type: 'substitute', playerId: 'p1', active: true });
      clock.advance();
      expect(board().architect).toMatchObject({
        current: before.architect!.current, next: before.architect!.next,
        progress: before.architect!.progress, completed: before.architect!.completed,
        lastCompletion: before.architect!.lastCompletion,
      });
      expect(board().cells).toEqual(before.cells);
      expect(pilot()).toEqual(before.pilots.find((entry) => entry.playerId === 'p1'));
      expect(player()).toMatchObject({ id: 'p1', seat: 0, name: 'Player 1', substituteBot: { difficulty: 'normal' } });
      clock.advance(360);
      expect(pilot().stats.piecesPlaced).toBeGreaterThan(1);
      const placed = pilot().stats.piecesPlaced;
      host.handle({ type: 'substitute', playerId: 'p1', active: false });
      host.handle({ type: 'presence', playerId: 'p1', connected: true });
      host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
      clock.advance();
      expect(pilot().stats.piecesPlaced).toBe(placed + 1);
      expect(player()).toMatchObject({ connected: true, seat: 0, botAssisted: true });
      expect(player().substituteBot).toBeUndefined();
      expect(config).toEqual(original);
    } finally {
      host.dispose();
    }
  });

  it('freezes the surviving Architect well and its bonus when the hosted match ends', () => {
    const { host, clock, posted } = harness();
    const config = versusMatchConfig({ gameMode: 'architect', seed: 42, playerCount: 2 });
    const latest = () => posted.filter((entry) => entry.type === 'snapshot').at(-1)!.snapshot;
    try {
      host.handle({ type: 'start', config });
      for (let tick = 0; tick < 100 && !latest().finished; tick++) {
        host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
        clock.advance();
      }
      const terminal = structuredClone(latest());
      expect(terminal.finished).toBe(true);
      expect(terminal.boards[1].status).toBe('playing');
      expect(terminal.outcome.winnerId).toBe('p2');
      expect(clock.running).toBe(false);
      host.handle({ type: 'resume' });
      clock.advance(3600);
      expect(latest()).toEqual(terminal);
    } finally {
      host.dispose();
    }
  });

  it.each([false, true])('preserves accepted-input replay or explicitly discards it during takeover: %s', (discard) => {
    const { host, clock, posted } = harness();
    host.handle({ type: 'start', config: coopMatchConfig({ gameMode: 'blitz', seed: 4242, playerCount: 2 }), recordMaxTicks: 3601 });
    clock.advance(30);
    host.handle({ type: 'substitute', playerId: 'p2', active: true });
    clock.advance(300);
    host.handle({ type: 'substitute', playerId: 'p2', active: false });
    if (discard) host.handle({ type: 'stopRecording' });
    clock.advance(3600);
    const replay = posted.find((message) => message.type === 'replay');
    const terminal = posted.filter((message) => message.type === 'snapshot').at(-1)!.snapshot;
    expect(terminal.finished).toBe(true);
    if (discard) expect(replay).toBeUndefined();
    else {
      expect(replay).toBeDefined();
      const replayed = playMatchReplay(replay!.replay).snapshot();
      expect(replayed.tick).toBe(terminal.tick);
      expect(replayed.outcome).toEqual(terminal.outcome);
      expect(replayed.boards.map(({ players: _players, ...board }) => board))
        .toEqual(terminal.boards.map(({ players: _players, ...board }) => board));
    }
    host.dispose();
  });

  it('does not perturb an original CPU stream when a temporary controller is added or removed', () => {
    const original = harness();
    const assisted = harness();
    const config = versusMatchConfig({ gameMode: 'marathon', seed: 987654, playerCount: 2,
      bots: [{ difficulty: 'hard' }, null] });
    const latest = (runtime: ReturnType<typeof harness>) =>
      runtime.posted.filter((message) => message.type === 'snapshot').at(-1)!.snapshot.boards[0];
    try {
      for (const runtime of [original, assisted]) runtime.host.handle({ type: 'start', config });
      for (const active of [true, false, true, false]) {
        assisted.host.handle({ type: 'substitute', playerId: 'p2', active });
        original.clock.advance(120);
        assisted.clock.advance(120);
        expect(latest(assisted)).toEqual(latest(original));
      }
    } finally {
      original.host.dispose();
      assisted.host.dispose();
    }
  });

  it('posts an opening snapshot and starts the clock', () => {
    const { host, clock, posted } = harness();
    host.handle({ type: 'start', config });

    expect(posted).toHaveLength(1);
    expect(posted[0]?.type).toBe('snapshot');
    expect(clock.running).toBe(true);
  });

  it('does not arm the clock when the opening snapshot callback disposes the host', () => {
    const clock = new QueuedClock();
    const host = new MatchHost(
      {
        post: (message) => {
          if (message.type === 'snapshot' && message.snapshot.tick === 0) host.dispose();
        },
      },
      clock,
    );

    host.handle({ type: 'start', config });

    expect(clock.running).toBe(false);
    expect(clock.callbacks).toHaveLength(0);
  });

  it('does not arm the clock when the opening snapshot callback pauses the host', () => {
    const clock = new QueuedClock();
    const posted: WorkerToMain[] = [];
    const host = new MatchHost(
      {
        post: (message) => {
          posted.push(message);
          if (message.type === 'snapshot' && message.snapshot.tick === 0) {
            host.handle({ type: 'pause' });
          }
        },
      },
      clock,
    );

    host.handle({ type: 'start', config });

    expect(clock.running).toBe(false);
    expect(clock.callbacks).toHaveLength(0);
    expect(posted.at(-1)).toEqual({ type: 'paused', paused: true });
  });

  it('posts one snapshot per tick', () => {
    const { host, clock, posted } = harness();
    host.handle({ type: 'start', config });
    posted.length = 0;

    clock.advance(3);
    expect(posted.filter((message) => message.type === 'snapshot')).toHaveLength(3);
  });

  it('applies input to the addressed board', () => {
    const { host, clock, posted } = harness();
    host.handle({ type: 'start', config });
    clock.advance(1);
    posted.length = 0;

    host.handle({ type: 'input', playerId: 'p1', actions: ['moveLeft'] });
    clock.advance(1);

    const message = posted.find((entry) => entry.type === 'snapshot');
    expect(message?.type).toBe('snapshot');
  });

  it('bounds hosted placement bursts without restricting separate players or movement gestures', () => {
    const { host, clock, posted } = harness();
    host.handle({
      type: 'start',
      config: coopMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 2, extended: true }),
    });
    host.handle({ type: 'input', playerId: 'p1', actions: Array<InputAction>(32).fill('moveLeft') });
    host.handle({ type: 'input', playerId: 'p1', actions: Array<InputAction>(20).fill('moveDown') });
    for (let index = 0; index < 3; index++) {
      host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
      host.handle({ type: 'input', playerId: 'p2', actions: ['hardDrop'] });
    }
    clock.advance();

    const message = posted.at(-1);
    expect(message?.type).toBe('snapshot');
    if (message?.type !== 'snapshot') throw new Error('expected a hosted snapshot');
    expect(message.snapshot.boards[0].pilots.map((pilot) => pilot.stats.piecesPlaced)).toEqual([1, 1]);
    expect(message.events.flatMap((board) => board.events).some((event) => event.kind === 'softDrop')).toBe(true);

    host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
    clock.advance();
    const next = posted.at(-1);
    expect(next?.type).toBe('snapshot');
    if (next?.type !== 'snapshot') throw new Error('expected another hosted snapshot');
    expect(next.snapshot.boards[0].pilots.map((pilot) => pilot.stats.piecesPlaced)).toEqual([2, 1]);
  });

  it('ignores input before a match starts', () => {
    const { host } = harness();
    expect(() =>
      host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] }),
    ).not.toThrow();
  });

  it('stops the clock on pause and reports it', () => {
    const { host, clock, posted } = harness();
    host.handle({ type: 'start', config });
    host.handle({ type: 'pause' });

    expect(clock.running).toBe(false);
    expect(posted.at(-1)).toEqual({ type: 'paused', paused: true });
  });

  it('restarts the clock on resume', () => {
    const { host, clock, posted } = harness();
    host.handle({ type: 'start', config });
    host.handle({ type: 'pause' });
    host.handle({ type: 'resume' });

    expect(clock.running).toBe(true);
    expect(posted.at(-1)).toEqual({ type: 'paused', paused: false });
  });

  it('does not resume a match that never started', () => {
    const { host, clock } = harness();
    host.handle({ type: 'resume' });
    expect(clock.running).toBe(false);
  });

  it('starting again replaces the previous match', () => {
    const { host, clock, posted } = harness();
    host.handle({ type: 'start', config });
    clock.advance(5);
    posted.length = 0;

    host.handle({ type: 'start', config });
    const first = posted[0];
    expect(first?.type).toBe('snapshot');
    if (first?.type === 'snapshot') expect(first.snapshot.tick).toBe(0);
  });

  it('ignores a queued tick from the match that was replaced', () => {
    const posted: WorkerToMain[] = [];
    const clock = new QueuedClock();
    const host = new MatchHost({ post: (message) => posted.push(message) }, clock);

    host.handle({ type: 'start', config });
    const oldTick = clock.callbacks[0]!;
    host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
    host.handle({ type: 'start', config });
    posted.length = 0;

    oldTick();
    expect(posted).toEqual([]);

    clock.advance();
    const current = posted.at(-1);
    expect(current?.type).toBe('snapshot');
    if (current?.type === 'snapshot') {
      expect(current.snapshot.tick).toBe(1);
      expect(current.snapshot.boards[0]?.stats.piecesPlaced).toBe(0);
    }
  });

  it('ignores a queued pre-pause tick after the same match resumes', () => {
    const posted: WorkerToMain[] = [];
    const clock = new QueuedClock();
    const host = new MatchHost({ post: (message) => posted.push(message) }, clock);

    host.handle({ type: 'start', config });
    const prePauseTick = clock.callbacks[0]!;
    host.handle({ type: 'pause' });
    host.handle({ type: 'resume' });
    posted.length = 0;

    prePauseTick();
    expect(posted).toEqual([]);

    clock.advance();
    const current = posted.at(-1);
    expect(current?.type).toBe('snapshot');
    if (current?.type === 'snapshot') expect(current.snapshot.tick).toBe(1);
  });

  it('makes disposal idempotent and invalidates queued ticks', () => {
    const posted: WorkerToMain[] = [];
    const clock = new QueuedClock();
    const host = new MatchHost({ post: (message) => posted.push(message) }, clock);

    host.handle({ type: 'start', config });
    const queuedTick = clock.callbacks[0]!;
    host.dispose();
    host.dispose();
    posted.length = 0;

    queuedTick();
    expect(posted).toEqual([]);
    expect(clock.running).toBe(false);
  });

  it('treats the dispose command as terminal for delayed protocol messages', () => {
    const posted: WorkerToMain[] = [];
    const clock = new QueuedClock();
    const host = new MatchHost({ post: (message) => posted.push(message) }, clock);

    host.handle({ type: 'start', config });
    const queuedTick = clock.callbacks[0]!;
    host.handle({ type: 'dispose' });
    posted.length = 0;

    host.handle({ type: 'start', config: { ...config, matchId: 'too-late' } });
    host.handle({ type: 'pause' });
    host.handle({ type: 'resume' });
    host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
    queuedTick();

    expect(posted).toEqual([]);
    expect(clock.running).toBe(false);
    expect(clock.callbacks).toHaveLength(1);
  });

  it('does not let a finished snapshot callback stop its replacement match', () => {
    const clock = new ManualClock();
    const replacement = { ...config, matchId: 'replacement', seed: 8 };
    let replaced = false;
    const host = new MatchHost(
      {
        post: (message) => {
          if (
            !replaced &&
            message.type === 'snapshot' &&
            message.snapshot.matchId === config.matchId &&
            message.snapshot.finished
          ) {
            replaced = true;
            host.handle({ type: 'start', config: replacement });
          }
        },
      },
      clock,
    );

    host.handle({ type: 'start', config });
    for (let tick = 0; tick < 5000 && !replaced; tick++) {
      host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
      clock.advance();
    }

    expect(replaced).toBe(true);
    expect(clock.running).toBe(true);
    clock.advance();
    expect(clock.running).toBe(true);
  });

  it('stops publishing the old tick when the replay callback starts a replacement', () => {
    const clock = new ManualClock();
    const posted: WorkerToMain[] = [];
    const replacement = { ...config, matchId: 'replacement', seed: 8 };
    let replaced = false;
    const host = new MatchHost(
      {
        post: (message) => {
          posted.push(message);
          if (!replaced && message.type === 'replay') {
            replaced = true;
            host.handle({ type: 'start', config: replacement });
          }
        },
      },
      clock,
    );

    host.handle({ type: 'start', config, recordMaxTicks: 5000 });
    for (let tick = 0; tick < 5000 && !replaced; tick++) {
      host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
      clock.advance();
    }

    const replayIndex = posted.findIndex((message) => message.type === 'replay');
    expect(replaced).toBe(true);
    expect(posted[replayIndex + 1]).toMatchObject({
      type: 'snapshot',
      snapshot: { matchId: 'replacement', tick: 0, finished: false },
    });
    expect(
      posted
        .slice(replayIndex + 1)
        .filter(
          (message) =>
            message.type === 'snapshot' && message.snapshot.matchId === config.matchId,
        ),
    ).toEqual([]);
    expect(clock.running).toBe(true);
    clock.advance();
    expect(posted.at(-1)).toMatchObject({
      type: 'snapshot',
      snapshot: { matchId: 'replacement', tick: 1 },
    });
  });

  it('stops ticking once the match finishes', () => {
    const { host, clock } = harness();
    host.handle({ type: 'start', config });

    for (let i = 0; i < 5000 && clock.running; i++) {
      host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
      clock.advance(1);
    }

    expect(clock.running).toBe(false);
  });

  it('releases everything on dispose', () => {
    const { host, clock } = harness();
    host.handle({ type: 'start', config });
    host.handle({ type: 'dispose' });

    expect(clock.running).toBe(false);
  });

  it('carries every board through the snapshot', () => {
    const { host, posted } = harness();
    host.handle({
      type: 'start',
      config: {
        ...config,
        matchMode: 'versus',
        boards: [
          { boardId: 'b1', players: [{ id: 'a', name: 'A', local: true, seat: 0 }] },
          { boardId: 'b2', players: [{ id: 'b', name: 'B', local: false, seat: 1 }] },
        ],
      },
    });

    const message = posted[0];
    expect(message?.type).toBe('snapshot');
    if (message?.type === 'snapshot') expect(message.snapshot.boards).toHaveLength(2);
  });

  it.each(['srs', 'stable'] as const)(
    'continues a paused recorded solo run exactly after JSON checkpoint round-trip with %s rotation',
    (rotationMode) => {
      const source = harness();
      const resumed = harness();
      const config = soloMatchConfig({
        gameMode: 'cosmic', seed: 2401,
        gameConfig: { softDropMultiplier: 20, rotationMode },
      });
      try {
        source.host.handle({ type: 'start', config, recordMaxTicks: 5000, recordMaxFrames: 5000 });
        source.clock.advance(12);
        source.host.handle({ type: 'input', playerId: 'p1', actions: ['rotateCw', 'moveLeft', 'hardDrop', 'hardDrop'] });
        source.host.handle({ type: 'pause' });
        const checkpoint = JSON.parse(JSON.stringify(source.host.checkpoint()));
        expect(checkpoint.match.boards[0].pending[0]).toMatchObject({
          playerId: 'p1', actions: ['rotateCw', 'moveLeft', 'hardDrop'],
          budget: { actions: 3, hardDropped: true },
        });

        resumed.host.restore(checkpoint);
        expect(resumed.clock.running).toBe(false);
        expect(resumed.posted).toContainEqual({ type: 'paused', paused: true });
        source.posted.length = 0;
        resumed.posted.length = 0;
        source.host.handle({ type: 'resume' });
        resumed.host.handle({ type: 'resume' });

        let sourceReplay: WorkerToMain | undefined;
        let resumedReplay: WorkerToMain | undefined;
        for (let tick = 0; tick < 3000 && source.clock.running; tick++) {
          if (tick > 0) {
            source.host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
            resumed.host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
          }
          source.clock.advance();
          resumed.clock.advance();
          expect(resumed.posted).toEqual(source.posted);
          sourceReplay = source.posted.find((message) => message.type === 'replay') ?? sourceReplay;
          resumedReplay = resumed.posted.find((message) => message.type === 'replay') ?? resumedReplay;
          source.posted.length = 0;
          resumed.posted.length = 0;
        }
        expect(source.clock.running).toBe(false);
        expect(resumedReplay).toEqual(sourceReplay);
        if (sourceReplay?.type === 'replay' && resumedReplay?.type === 'replay') {
          expect(playMatchReplay(resumedReplay.replay).snapshot()).toEqual(playMatchReplay(sourceReplay.replay).snapshot());
        }
      } finally {
        source.host.dispose();
        resumed.host.dispose();
      }
    },
  );

  it.each(['marathon', 'sprint', 'ultra', 'blitz', 'chill', 'architect'] as const)(
    'round-trips solo %s state and continues identically',
    (gameMode) => {
      const source = harness();
      const resumed = harness();
      const config = soloMatchConfig({ gameMode, seed: 712, ...(gameMode === 'chill' ? { chillLevel: 7 } : {}) });
      try {
        source.host.handle({ type: 'start', config });
        source.clock.advance(35);
        source.host.handle({ type: 'input', playerId: 'p1', actions: ['moveRight', 'rotateCcw'] });
        const checkpoint = JSON.parse(JSON.stringify(source.host.checkpoint()));
        resumed.host.restore(checkpoint);
        source.host.handle({ type: 'pause' });
        source.host.handle({ type: 'resume' });
        resumed.host.handle({ type: 'resume' });
        source.posted.length = 0;
        resumed.posted.length = 0;
        for (let tick = 0; tick < 90; tick++) {
          source.clock.advance();
          resumed.clock.advance();
          expect(resumed.posted).toEqual(source.posted);
          source.posted.length = 0;
          resumed.posted.length = 0;
        }
      } finally {
        source.host.dispose();
        resumed.host.dispose();
      }
    },
  );

  it('restores shared, wide, powers, and Team War boards including pending Cosmic warnings', () => {
    const configurations = [
      coopMatchConfig({ gameMode: 'cosmic', seed: 89, playerCount: 2, extended: false }),
      coopMatchConfig({ gameMode: 'cosmic', seed: 91, playerCount: 2, extended: true,
        gameConfig: { softDropMultiplier: 20, rotationMode: 'stable' } }),
      versusMatchConfig({ gameMode: 'marathon', seed: 911, playerCount: 2 }),
      versusMatchConfig({ gameMode: 'marathon', seed: 912, playerCount: 2, war: true }),
      versusMatchConfig({ gameMode: 'cosmic', seed: 92, playerCount: 3, war: true, powers: true }),
      teamWarMatchConfig({ gameMode: 'architect', seed: 93, playerCount: 4,
        gameConfig: { softDropMultiplier: 20, rotationMode: 'stable' } }),
    ];
    for (const matchConfig of configurations) {
      const source = harness();
      const resumed = harness();
      try {
        source.host.handle({ type: 'start', config: matchConfig });
        source.clock.advance(matchConfig.gameMode === 'cosmic' ? 910 : 24);
        source.host.handle({ type: 'input', playerId: matchConfig.boards[0].players[0]!.id, actions: ['hardDrop'] });
        const checkpoint = JSON.parse(JSON.stringify(source.host.checkpoint()));
        resumed.host.restore(checkpoint);
        source.host.handle({ type: 'pause' });
        source.host.handle({ type: 'resume' });
        resumed.host.handle({ type: 'resume' });
        source.posted.length = 0;
        resumed.posted.length = 0;
        for (let tick = 0; tick < 60; tick++) {
          source.clock.advance();
          resumed.clock.advance();
          expect(resumed.posted).toEqual(source.posted);
          source.posted.length = 0;
          resumed.posted.length = 0;
        }
      } finally {
        source.host.dispose();
        resumed.host.dispose();
      }
    }
  });

  it.each([false, true])('restores heuristic bots and substitutes without replanning drift (legacy weights: %s)', (legacy) => {
    const source = harness();
    const resumed = harness();
    const control = legacy ? harness() : source;
    const config = localMatchConfig({
      matchMode: 'coop', gameMode: 'architect', seed: 1881, playerCount: 3,
      bots: [{ difficulty: 'hard' }, null, null],
      gameConfig: { softDropMultiplier: 20, rotationMode: 'stable' },
    });
    try {
      source.host.handle({ type: 'start', config });
      source.clock.advance(31);
      source.host.handle({ type: 'presence', playerId: 'p2', connected: false });
      source.host.handle({ type: 'substitute', playerId: 'p2', active: true });
      source.clock.advance(17);
      source.host.handle({ type: 'pause' });
      const checkpoint = JSON.parse(JSON.stringify(source.host.checkpoint()));
      if (legacy) {
        for (const bot of checkpoint.bots.bots) bot.state.profile.weights.blocksAboveHoles = 0;
        control.host.restore(checkpoint);
        for (const bot of checkpoint.bots.bots) delete bot.state.profile.weights.blocksAboveHoles;
      }
      const before = structuredClone(checkpoint);
      resumed.host.restore(checkpoint);
      expect(checkpoint).toEqual(before);
      expect(resumed.host.checkpoint().bots).toEqual(control.host.checkpoint().bots);
      control.host.handle({ type: 'resume' });
      resumed.host.handle({ type: 'resume' });
      control.posted.length = 0;
      resumed.posted.length = 0;
      for (let tick = 0; tick < 120; tick++) {
        control.clock.advance();
        resumed.clock.advance();
        expect(resumed.posted).toEqual(control.posted);
        control.posted.length = 0;
        resumed.posted.length = 0;
      }
    } finally {
      source.host.dispose();
      resumed.host.dispose();
      if (legacy) control.host.dispose();
    }
  });

  it.each([undefined, null, '-2', NaN, Infinity])('rejects an explicitly malformed covering-block weight: %s', (weight) => {
    const source = harness();
    const resumed = harness();
    try {
      source.host.handle({ type: 'start', config: versusMatchConfig({
        gameMode: 'marathon', seed: 31, playerCount: 2, bots: [{ difficulty: 'hard' }, null],
      }) });
      source.clock.advance();
      const checkpoint = JSON.parse(JSON.stringify(source.host.checkpoint()));
      checkpoint.bots.bots[0].state.profile.weights.blocksAboveHoles = weight;
      expect(() => resumed.host.restore(checkpoint)).toThrow('checkpoint');
      expect(resumed.clock.running).toBe(false);
    } finally {
      source.host.dispose();
      resumed.host.dispose();
    }
  });

  it('continues a Daily-capped Marathon checkpoint on its original mode clock', () => {
    const source = harness();
    const resumed = harness();
    const daily = soloMatchConfig({ gameMode: 'marathon', seed: 404, maxDurationTicks: 216_000,
      dailyChallengeId: 'daily:2026-09-26:marathon' });
    try {
      source.host.handle({ type: 'start', config: daily, recordMaxTicks: 216_000 });
      source.clock.advance(211);
      const checkpoint = JSON.parse(JSON.stringify(source.host.checkpoint()));
      resumed.host.restore(checkpoint);
      source.host.handle({ type: 'pause' });
      source.host.handle({ type: 'resume' });
      resumed.host.handle({ type: 'resume' });
      source.posted.length = 0;
      resumed.posted.length = 0;
      source.clock.advance(90);
      resumed.clock.advance(90);
      expect(resumed.posted).toEqual(source.posted);
    } finally {
      source.host.dispose();
      resumed.host.dispose();
    }
  });

  it('rejects unsupported and malformed hosted checkpoint versions without starting the clock', () => {
    const source = harness();
    const target = harness();
    source.host.handle({ type: 'start', config });
    source.host.handle({ type: 'pause' });
    const checkpoint = JSON.parse(JSON.stringify(source.host.checkpoint()));
    checkpoint.version = 2;
    expect(() => target.host.restore(checkpoint)).toThrow('checkpoint');
    expect(target.clock.running).toBe(false);
    const wrongRules = JSON.parse(JSON.stringify(source.host.checkpoint()));
    wrongRules.rulesVersion = 3;
    expect(() => target.host.restore(wrongRules)).toThrow('checkpoint');
    expect(target.clock.running).toBe(false);
    const corrupt = JSON.parse(JSON.stringify(source.host.checkpoint()));
    corrupt.match.boards[0].state.grid.cells = [];
    expect(() => target.host.restore(corrupt)).toThrow('checkpoint');
    expect(target.clock.running).toBe(false);
    const oversized = JSON.parse(JSON.stringify(source.host.checkpoint()));
    oversized.config.boards[0].dimensions = { width: 1_000_000, height: 1_000_000, visibleTop: 0, visibleHeight: 20 };
    expect(() => target.host.restore(oversized)).toThrow('config');
    expect(target.clock.running).toBe(false);
    source.host.dispose();
    target.host.dispose();
  });

  it('resumes a checkpoint from before the lowest-row reset without its mixed-rules recording', () => {
    const source = harness();
    const resumed = harness();
    try {
      source.host.handle({ type: 'start', config, recordMaxTicks: 216_000 });
      source.clock.advance(90);
      const current = JSON.parse(JSON.stringify(source.host.checkpoint()));
      expect(current.rulesVersion).toBe(2);
      expect(current.recorder).not.toBeNull();
      const legacy = JSON.parse(JSON.stringify(current));
      legacy.rulesVersion = 1;
      for (const board of legacy.match.boards) for (const pilot of board.state.pilots) delete pilot.lowestRow;
      resumed.host.restore(legacy);
      const restored = resumed.host.checkpoint();
      expect(restored.rulesVersion).toBe(2);
      expect(restored.recorder).toBeNull();
      expect(restored.match).toEqual(current.match);
    } finally {
      source.host.dispose();
      resumed.host.dispose();
    }
  });

  it('retains recorder truncation, limits, and pending accepted inputs across JSON restore', () => {
    const source = harness();
    const resumed = harness();
    try {
      source.host.handle({ type: 'start', config, recordMaxTicks: 2, recordMaxFrames: 1 });
      source.host.handle({ type: 'input', playerId: 'p1', actions: ['moveLeft'] });
      source.host.handle({ type: 'input', playerId: 'p1', actions: ['moveRight'] });
      const checkpoint = JSON.parse(JSON.stringify(source.host.checkpoint()));
      expect(checkpoint.recorder).toMatchObject({ maxTicks: 2, maxFrames: 1, overrun: true, frames: [] });
      resumed.host.restore(checkpoint);
      source.host.handle({ type: 'resume' });
      resumed.host.handle({ type: 'resume' });
      source.posted.length = 0;
      resumed.posted.length = 0;
      let sourceUnavailable: WorkerToMain | undefined;
      let resumedUnavailable: WorkerToMain | undefined;
      for (let tick = 0; tick < 5000 && source.clock.running; tick++) {
        source.host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
        resumed.host.handle({ type: 'input', playerId: 'p1', actions: ['hardDrop'] });
        source.clock.advance();
        resumed.clock.advance();
        expect(resumed.posted).toEqual(source.posted);
        sourceUnavailable = source.posted.find((message) => message.type === 'replayUnavailable') ?? sourceUnavailable;
        resumedUnavailable = resumed.posted.find((message) => message.type === 'replayUnavailable') ?? resumedUnavailable;
        source.posted.length = 0;
        resumed.posted.length = 0;
      }
      expect(sourceUnavailable).toMatchObject({ type: 'replayUnavailable', reason: 'limit' });
      expect(resumedUnavailable).toEqual(sourceUnavailable);
    } finally {
      source.host.dispose();
      resumed.host.dispose();
    }
  });
});
