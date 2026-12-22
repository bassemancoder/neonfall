import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMatch, localMatchConfig } from '@neonfall/core/game';
import type { WorkerToMain } from '@neonfall/core/host';
import { MATCH_START_TIMEOUT_MS, MatchClient } from './MatchClient';

class TestWorker extends EventTarget {
  static latest: TestWorker;
  postMessage = vi.fn();
  terminate = vi.fn();

  constructor() {
    super();
    TestWorker.latest = this;
  }

  receive(message: WorkerToMain): void {
    this.dispatchEvent(new MessageEvent('message', { data: message }));
  }
}

const config = localMatchConfig({
  gameMode: 'marathon', matchMode: 'coop', playerCount: 4, extended: true, seed: 42,
});

describe('match worker failures', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('Worker', TestWorker);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup() {
    const onError = vi.fn();
    const onSnapshot = vi.fn();
    const client = new MatchClient({ onError, onSnapshot });
    client.start(config);
    return { client, worker: TestWorker.latest, onError, onSnapshot };
  }

  it('forwards recording limits and completion failure, consumes a replay once and releases it on disposal', () => {
    const onReplayUnavailable = vi.fn();
    const client = new MatchClient({ onSnapshot: vi.fn(), onError: vi.fn(), onReplayUnavailable });
    const worker = TestWorker.latest;
    client.start(config, 216000, 120000);
    expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'start', config, recordMaxTicks: 216000, recordMaxFrames: 120000 });
    worker.receive({ type: 'replayUnavailable', matchId: config.matchId, reason: 'limit' });
    expect(onReplayUnavailable).toHaveBeenCalledExactlyOnceWith(config.matchId, 'limit');
    const replay = { version: 1 as const, config, frames: [], totalTicks: 10 };
    worker.receive({ type: 'replay', replay });
    expect(client.takeReplay()).toEqual(replay);
    expect(client.takeReplay()).toBeNull();
    worker.receive({ type: 'replay', replay });
    client.dispose();
    expect(client.takeReplay()).toBeNull();
    worker.receive({ type: 'replayUnavailable', matchId: config.matchId, reason: 'limit' });
    expect(onReplayUnavailable).toHaveBeenCalledOnce();
  });

  it('forwards Architect recording limits, captures once and supports read-only replay purposes', () => {
    const onReplayUnavailable = vi.fn();
    const client = new MatchClient({ onSnapshot: vi.fn(), onError: vi.fn(), onReplayUnavailable });
    const worker = TestWorker.latest;
    const config = localMatchConfig({ gameMode: 'architect', matchMode: 'solo', playerCount: 1, seed: 7 });
    try {
      client.start(config, 216000, 120000);
      expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'start', config, recordMaxTicks: 216000, recordMaxFrames: 120000 });
      const replay = { version: 1 as const, config, frames: [], totalTicks: 1 };
      worker.receive({ type: 'replay', replay });
      worker.receive({ type: 'replayUnavailable', matchId: config.matchId, reason: 'limit' });
      expect(client.takeReplay()).toEqual(replay);
      expect(client.takeReplay()).toBeNull();
      expect(onReplayUnavailable).toHaveBeenCalledExactlyOnceWith(config.matchId, 'limit');
      for (const purpose of ['local', 'public'] as const) {
        client.startReplay(replay, 1, purpose);
        expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'startReplay', replay, speed: 1,
          ...(purpose === 'local' ? { purpose } : {}) });
        worker.receive({ type: 'replay', replay });
        expect(client.takeReplay()).toBeNull();
      }
      expect(worker.postMessage).toHaveBeenCalledTimes(3);
    } finally {
      client.dispose();
    }
  });

  it.each(['error', 'messageerror'])('reports %s and terminates the failed worker once', (type) => {
    const { client, worker, onError } = setup();
    worker.dispatchEvent(new Event(type));
    worker.dispatchEvent(new Event(type));
    vi.advanceTimersByTime(MATCH_START_TIMEOUT_MS);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    client.dispose();
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('fails startup if ready arrives without an opening snapshot', () => {
    const { client, worker, onError } = setup();
    worker.receive({ type: 'ready' });
    vi.advanceTimersByTime(MATCH_START_TIMEOUT_MS);
    expect(onError).toHaveBeenCalledOnce();
    expect(worker.terminate).toHaveBeenCalledOnce();
    client.dispose();
  });

  it('reports a worker crash after play has already started', () => {
    const { client, worker, onError } = setup();
    worker.receive({ type: 'snapshot', snapshot: createMatch(config).snapshot(), events: [] });
    worker.dispatchEvent(new Event('error'));
    expect(onError).toHaveBeenCalledOnce();
    expect(worker.terminate).toHaveBeenCalledOnce();
    client.dispose();
  });

  it('cancels the timeout on the opening snapshot and rearms it for restart', () => {
    const { client, worker, onError, onSnapshot } = setup();
    worker.receive({ type: 'snapshot', snapshot: createMatch(config).snapshot(), events: [] });
    vi.advanceTimersByTime(MATCH_START_TIMEOUT_MS * 2);
    expect(onError).not.toHaveBeenCalled();
    expect(onSnapshot).toHaveBeenCalledOnce();
    client.start(config);
    vi.advanceTimersByTime(MATCH_START_TIMEOUT_MS);
    expect(onError).toHaveBeenCalledOnce();
    client.dispose();
  });

  it('pulses a live match each frame, but never a replay or a disposed worker', () => {
    const { client, worker } = setup();
    client.pulse();
    expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'pulse' });
    const replay = { version: 1 as const, config, frames: [], totalTicks: 10 };
    client.startReplay(replay, 1);
    const sent = worker.postMessage.mock.calls.length;
    client.pulse();
    client.dispose();
    client.pulse();
    expect(worker.postMessage.mock.calls.slice(sent)).toEqual([[{ type: 'dispose' }]]);
  });

  it('cancels startup timeout and ignores worker events after disposal', () => {
    const { client, worker, onError, onSnapshot } = setup();
    client.dispose();
    worker.receive({ type: 'snapshot', snapshot: createMatch(config).snapshot(), events: [] });
    worker.dispatchEvent(new Event('error'));
    vi.advanceTimersByTime(MATCH_START_TIMEOUT_MS);
    expect(onError).not.toHaveBeenCalled();
    expect(onSnapshot).not.toHaveBeenCalled();
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('drops queued input when disposed and never sends it through a replacement worker', async () => {
    const old = setup();
    old.client.send('p1', 'hardDrop');
    old.client.dispose();
    const next = setup();
    old.client.send('p1', 'moveLeft');
    await Promise.resolve();

    expect(old.worker.postMessage.mock.calls.map(([message]) => message.type)).toEqual(['start', 'dispose']);
    expect(next.worker.postMessage.mock.calls.map(([message]) => message.type)).toEqual(['start']);
    next.client.send('p1', 'moveRight');
    await Promise.resolve();
    expect(next.worker.postMessage).toHaveBeenLastCalledWith({
      type: 'input', playerId: 'p1', actions: ['moveRight'],
    });
    next.client.dispose();
  });

  it('reuses worker startup and control transport for replays but never sends gameplay or records another run', async () => {
    const { client, worker, onError } = setup();
    const replay = { version: 1 as const, config, frames: [], totalTicks: 10 };
    client.send('p1', 'hardDrop');
    client.startReplay(replay, 1);
    client.send('p1', 'moveLeft');
    await Promise.resolve();
    worker.receive({ type: 'replay', replay });
    expect(client.takeReplay()).toBeNull();
    expect(worker.postMessage.mock.calls.map(([message]) => message.type)).toEqual(['start', 'startReplay']);
    client.setReplaySpeed(4);
    client.pause();
    client.resume();
    expect(worker.postMessage.mock.calls.slice(-3).map(([message]) => message)).toEqual([
      { type: 'replaySpeed', speed: 4 }, { type: 'pause' }, { type: 'resume' },
    ]);
    vi.advanceTimersByTime(MATCH_START_TIMEOUT_MS);
    expect(onError).toHaveBeenCalledOnce();
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('accepts only the latest seek response and suppresses stale playback snapshots while seeking', () => {
    const onSnapshot = vi.fn();
    const onReplaySeeked = vi.fn();
    const onPaused = vi.fn();
    const client = new MatchClient({ onSnapshot, onReplaySeeked, onPaused, onError: vi.fn() });
    const worker = TestWorker.latest;
    const snapshot = createMatch(config).snapshot();
    client.startReplay({ version: 1, config, frames: [], totalTicks: 1000 }, 1);
    worker.receive({ type: 'snapshot', snapshot, events: [] });
    client.seekReplay(600);
    client.seekReplay(120);
    expect(worker.postMessage.mock.calls.slice(-2).map(([message]) => message)).toEqual([
      { type: 'replaySeek', tick: 600, requestId: 1 }, { type: 'replaySeek', tick: 120, requestId: 2 },
    ]);
    worker.receive({ type: 'snapshot', snapshot: { ...snapshot, tick: 10 }, events: [] });
    worker.receive({ type: 'paused', paused: false });
    worker.receive({ type: 'replaySeeked', snapshot: { ...snapshot, tick: 600 }, requestId: 1 });
    expect(onSnapshot).toHaveBeenCalledOnce();
    expect(onPaused).not.toHaveBeenCalled();
    expect(onReplaySeeked).not.toHaveBeenCalled();
    worker.receive({ type: 'replaySeeked', snapshot: { ...snapshot, tick: 120 }, requestId: 2 });
    expect(onReplaySeeked).toHaveBeenCalledExactlyOnceWith({ ...snapshot, tick: 120 });
    worker.receive({ type: 'replaySeeked', snapshot, requestId: 1 });
    worker.receive({ type: 'snapshot', snapshot: { ...snapshot, tick: 121 }, events: [] });
    expect(onReplaySeeked).toHaveBeenCalledOnce();
    expect(onSnapshot).toHaveBeenLastCalledWith({ ...snapshot, tick: 121 }, []);
    client.dispose();
    client.seekReplay(60);
    worker.receive({ type: 'replaySeeked', snapshot, requestId: 2 });
    expect(onReplaySeeked).toHaveBeenCalledOnce();
    expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'dispose' });
  });

  it('does not send seek commands or accept seek responses in ordinary gameplay', () => {
    const { client, worker, onSnapshot } = setup();
    client.seekReplay(60);
    worker.receive({ type: 'replaySeeked', snapshot: createMatch(config).snapshot(), requestId: 1 });
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'start', config });
    expect(onSnapshot).not.toHaveBeenCalled();
    client.dispose();
  });
});
