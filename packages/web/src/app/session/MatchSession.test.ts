import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMatch, soloMatchConfig, teamWarMatchConfig } from '@neonfall/core/game';
import { LOCAL_REPLAY_MAX_FRAMES, LOCAL_REPLAY_MAX_TICKS, ReplayHost, TICK_MS, type ReplayToWorker, type WorkerToMain } from '@neonfall/core/host';
import { GAME_MODE_IDS } from '@neonfall/core/engine/modes';
import type { MatchSourceHandlers, ReplaySource } from '../../worker/MatchSource';
import { MatchSession } from './MatchSession';
import { hudFromMatch, resetMatchHud, useMatchStore } from '../store';
import { publishSnapshot } from '../testing/testHook';
import { createRenderer } from '@/render/createRenderer';
import { DEFAULT_INPUT_SETTINGS, type InputSettings } from '@/input/settings';
import { setConnectivity } from '@/net/connectivity';
import { DAILY_RULES_VERSION, dailyMatchRequest, dailyWindow, type DailyChallenge } from '@neonfall/core/net';

vi.mock('@/render/createRenderer', () => ({
  rendererKindFromSearch: () => 'null',
  createRenderer: vi.fn(() => ({ init: vi.fn(), resize: vi.fn(), render: vi.fn(), dispose: vi.fn() })),
}));
vi.mock('@/audio/AudioEngine', () => ({
  AudioEngine: class {
    configure() {}
    play() {}
    prepareCountdown() { return null; }
    startCountdown() {}
    cancelCountdown() {}
    setMusicSuspended() {}
    dispose() {}
  },
  soundFor: () => null,
}));
vi.mock('../testing/testHook', () => ({ publishOwner: vi.fn(), publishSnapshot: vi.fn() }));

const sessions = new Set<MatchSession>();
const resizeCallbacks: (() => void)[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  resizeCallbacks.length = 0;
  resetMatchHud('marathon', 'solo', null);
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    location: { search: '' },
    matchMedia: () => ({ matches: false }),
    innerWidth: 800, innerHeight: 600, devicePixelRatio: 1,
  }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resizeCallbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => {
  for (const session of sessions) session.dispose();
  sessions.clear();
  setConnectivity('offline', '');
  vi.unstubAllGlobals();
});

function harness({ playerId = 'p1', begin = true, settings, canPause = true, snapshotIntervalMs = TICK_MS }: {
  playerId?: string | null; begin?: boolean; settings?: InputSettings; canPause?: boolean;
  snapshotIntervalMs?: number;
} = {}) {
  let handlers: MatchSourceHandlers | undefined;
  const source: ReplaySource = {
    canPause, snapshotIntervalMs,
    start: vi.fn(), pause: vi.fn(), resume: vi.fn(), send: vi.fn(),
    takeReplay: () => null, dispose: vi.fn(),
    startReplay: vi.fn(), setReplaySpeed: vi.fn(), seekReplay: vi.fn(),
  };
  const canvas: EventTarget = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({
      width: 800, height: 600, x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600,
      toJSON: () => ({}),
    }),
    hasPointerCapture: () => false,
  });
  const controller = new MatchSession({
    canvas: canvas as HTMLCanvasElement,
    source: (callbacks) => { handlers = callbacks; return source; },
    ...(settings ? { settings } : {}),
  });
  sessions.add(controller);
  const config = soloMatchConfig({ gameMode: 'marathon', seed: 7 });
  for (const player of config.boards[0]!.players) player.local = false;
  if (begin) controller.beginRemote(config, playerId);
  return { controller, source, config, snapshot: () => handlers! };
}

describe('match control attribution', () => {
  it.each(GAME_MODE_IDS.flatMap((gameMode) =>
    [false, true].flatMap((online) => [false, true].map((ranked) => ({ gameMode, online, ranked }))),
  ))('records local $gameMode independently of Online=$online and ranked=$ranked', ({ gameMode, online, ranked }) => {
    setConnectivity(online ? 'online' : 'offline', 'AdaGuest');
    const local = harness({ begin: false, settings: { ...DEFAULT_INPUT_SETTINGS, rotationMode: 'stable' } });
    local.controller.start({ gameMode, matchMode: 'solo', playerCount: 1, seed: 7 }, { recordScore: ranked, recordLocalReplay: true });
    expect(local.source.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ gameMode, seed: 7 }),
      LOCAL_REPLAY_MAX_TICKS, LOCAL_REPLAY_MAX_FRAMES);
    expect(vi.mocked(local.source.start).mock.calls[0][0].boards[0].players[0].config?.rotationMode).toBe('stable');
  });

  it.each([false, true].flatMap((online) => [false, true].map((ranked) => ({ online, ranked }))))(
    'captures a bounded Architect local replay with Online=$online and signed-in score recording=$ranked',
    ({ online, ranked }) => {
      setConnectivity(online ? 'online' : 'offline', 'AdaGuest');
      const local = harness({ begin: false });
      const takeReplay = vi.spyOn(local.source, 'takeReplay');
      local.controller.start({ gameMode: 'architect', matchMode: 'solo', playerCount: 1, seed: 7 },
        { recordScore: ranked, recordLocalReplay: true });
      const config = vi.mocked(local.source.start).mock.calls[0][0];
      expect(local.source.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ gameMode: 'architect' }),
        LOCAL_REPLAY_MAX_TICKS, LOCAL_REPLAY_MAX_FRAMES);
      local.snapshot().onReplayUnavailable?.(config.matchId, 'limit');
      expect(local.controller.replayLimitExceeded).toBe(true);
      expect(local.controller.takeReplay()).toBeNull();
      expect(takeReplay).toHaveBeenCalledOnce();
    },
  );

  it.each(['local', 'public'] as const)('starts read-only Architect %s replay playback', (purpose) => {
    const local = harness({ begin: false });
    const config = soloMatchConfig({ gameMode: 'architect', seed: 7 });
    local.controller.startReplay({ version: 1, config, frames: [], totalTicks: 1 }, 1, purpose);
    expect(local.source.startReplay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      config: expect.objectContaining({ gameMode: 'architect' }),
    }), 1, purpose);
    expect(useMatchStore.getState().matchId).toBe(config.matchId);
    expect(useMatchStore.getState().localPlayerId).toBeNull();
    local.controller.setInputEnabled(true);
    local.controller.emit('hardDrop');
    expect(local.source.send).not.toHaveBeenCalled();
    expect(local.controller.takeReplay()).toBeNull();
  });

  it.each(['p1', null])('starts an Architect remote session for owner %s', (owner) => {
    const local = harness({ begin: false });
    const config = soloMatchConfig({ gameMode: 'architect', seed: 7 });
    for (const player of config.boards[0].players) player.local = false;
    local.controller.beginRemote(config, owner);
    expect(useMatchStore.getState().matchId).toBe(config.matchId);
    expect(useMatchStore.getState().localPlayerId).toBe(owner);
  });

  it('fences recording failures by session, playback and disposal', () => {
    const local = harness();
    local.snapshot().onReplayUnavailable?.('obsolete', 'limit');
    expect(local.controller.replayLimitExceeded).toBe(false);
    local.snapshot().onReplayUnavailable?.(local.config.matchId, 'limit');
    expect(local.controller.replayLimitExceeded).toBe(true);
    const viewer = harness({ begin: false });
    viewer.controller.startReplay({ version: 1, config: viewer.config, frames: [], totalTicks: 1 }, 2, 'local');
    expect(viewer.source.startReplay).toHaveBeenCalledWith(expect.anything(), 2, 'local');
    viewer.snapshot().onReplayUnavailable?.(viewer.config.matchId, 'limit');
    expect(viewer.controller.replayLimitExceeded).toBe(false);
    const disposed = harness();
    disposed.controller.dispose();
    disposed.snapshot().onReplayUnavailable?.(disposed.config.matchId, 'limit');
    expect(disposed.controller.replayLimitExceeded).toBe(false);
  });

  it.each([1, 3])('uses the source cadence for held keys with snapshots every %s ticks', (interval) => {
    // A press at the snapshot's receipt time keeps every following tick toward the delay.
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const remote = harness({ canPause: false, snapshotIntervalMs: interval * TICK_MS });
      const match = createMatch(remote.config);
      remote.snapshot().onSnapshot(match.snapshot(), []);
      window.dispatchEvent(Object.assign(new Event('keydown'), { code: 'ArrowLeft', repeat: false }));
      expect(remote.source.send).toHaveBeenCalledExactlyOnceWith('p1', 'moveLeft', 'keyboard');
      const { dasTicks, arrTicks } = DEFAULT_INPUT_SETTINGS;
      for (let tick = 1; tick <= dasTicks + arrTicks * 3; tick++) {
        match.step();
        if (tick % interval === 0) {
          remote.snapshot().onSnapshot(match.snapshot(), []);
          expect(remote.source.send).toHaveBeenCalledTimes(
            tick < dasTicks ? 1 : 2 + Math.floor((tick - dasTicks) / arrTicks),
          );
        }
      }
      window.dispatchEvent(Object.assign(new Event('keyup'), { code: 'ArrowLeft' }));
      vi.mocked(remote.source.send).mockClear();
      for (let tick = 0; tick < interval; tick++) match.step();
      remote.snapshot().onSnapshot(match.snapshot(), []);
      expect(remote.source.send).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('flushes the final paused replay tick even inside the normal HUD throttle interval', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    try {
      const local = harness({ begin: false });
      local.controller.startReplay({ version: 1, config: local.config, frames: [], totalTicks: 120 });
      const match = createMatch(local.config);
      local.snapshot().onSnapshot(match.snapshot(), []);
      for (let tick = 0; tick < 6; tick++) match.step();
      local.snapshot().onSnapshot(match.snapshot(), []);
      expect(useMatchStore.getState().tick).toBe(0);
      local.controller.pause();
      local.snapshot().onPaused?.(true);
      expect(useMatchStore.getState()).toMatchObject({ ...hudFromMatch(match.snapshot()), paused: true });
      expect(useMatchStore.getState().tick).toBe(6);
    } finally {
      now.mockRestore();
    }
  });

  it('flushes the authoritative Architect bonus when pause is acknowledged inside the HUD throttle', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    try {
      const local = harness({ begin: false });
      local.controller.start({ gameMode: 'architect', matchMode: 'solo', playerCount: 1, seed: 7 });
      const config = vi.mocked(local.source.start).mock.calls[0][0];
      const match = createMatch(config);
      local.snapshot().onSnapshot(match.snapshot(), []);
      for (let tick = 0; tick < 6; tick++) match.step();
      local.snapshot().onSnapshot(match.snapshot(), []);
      expect(useMatchStore.getState().tick).toBe(0);
      local.controller.pause();
      local.snapshot().onPaused?.(true);
      expect(useMatchStore.getState().tick).toBe(6);
      expect(useMatchStore.getState().boards[0].architect).toEqual(match.snapshot().boards[0].architect);
    } finally {
      now.mockRestore();
    }
  });

  it.each(['marathon', 'architect'] as const)('refreshes all %s replay HUD values immediately on a seek and restores the opening board after completion', (gameMode) => {
    const local = harness({ begin: false });
    const config = soloMatchConfig({ gameMode, seed: 7 });
    local.controller.startReplay({ version: 1, config, frames: [], totalTicks: 120 });
    const match = createMatch(config);
    const opening = match.snapshot();
    local.snapshot().onSnapshot(opening, []);
    for (let tick = 0; tick < 20 && !match.finished; tick++) {
      match.enqueue('p1', ['hardDrop']);
      match.step();
    }
    const terminal = match.snapshot();
    expect(terminal.finished).toBe(true);
    local.snapshot().onSnapshot(terminal, []);
    expect(useMatchStore.getState().finished).toBe(true);
    local.controller.seekReplay(0);
    expect(local.source.seekReplay).toHaveBeenCalledExactlyOnceWith(0);
    expect(useMatchStore.getState()).toMatchObject({ replaySeekTick: 0, paused: true });
    local.snapshot().onSnapshot(terminal, []);
    local.snapshot().onReplaySeeked?.({ ...opening, matchId: 'wrong-match' });
    expect(useMatchStore.getState().replaySeekTick).toBe(0);
    local.snapshot().onReplaySeeked?.(opening);
    expect(useMatchStore.getState()).toMatchObject({ ...hudFromMatch(opening), replaySeekTick: null, paused: true, reviewing: false });
    expect(publishSnapshot).toHaveBeenLastCalledWith(opening);
    local.controller.setInputEnabled(true);
    local.controller.emit('hardDrop');
    expect(local.source.send).not.toHaveBeenCalled();
    expect(local.controller.takeReplay()).toBeNull();
    const frame = vi.mocked(requestAnimationFrame).mock.calls.at(-1)![0];
    frame(100);
    const renderer = vi.mocked(createRenderer).mock.results.at(-1)!.value;
    expect(renderer.render).toHaveBeenLastCalledWith(expect.objectContaining({
      discontinuity: true, alpha: 0, boards: [{ snapshot: opening.boards[0], fx: [], rank: null }],
    }));
    local.controller.resume();
    expect(local.controller.isPaused).toBe(false);
    local.controller.dispose();
    local.controller.seekReplay(60);
    local.snapshot().onReplaySeeked?.(terminal);
    expect(local.source.seekReplay).toHaveBeenCalledOnce();
    expect(useMatchStore.getState().tick).toBe(0);
  });

  it('announces actual Architect completions, never seek or snapshot-only completion history', () => {
    const local = harness({ begin: false });
    const config = soloMatchConfig({ gameMode: 'architect', seed: 7 });
    local.controller.startReplay({ version: 1, config, frames: [], totalTicks: 120 });
    const snapshot = createMatch(config).snapshot();
    const board = snapshot.boards[0]!;
    board.architect = { ...board.architect!, completed: 1, lastCompletion: { blueprint: 'foundation', reward: 750, tick: 40 } };
    snapshot.tick = 40;
    local.snapshot().onSnapshot(snapshot, []);
    expect(useMatchStore.getState().architectAnnouncement).toBeNull();
    local.snapshot().onSnapshot(snapshot, [{ boardId: board.boardId, events: [
      { kind: 'blueprintComplete', playerId: 'p1', blueprint: 'foundation', reward: 750 },
    ] }]);
    expect(useMatchStore.getState().architectAnnouncement).toEqual({ kind: 'complete', boardId: board.boardId, blueprint: 'foundation', reward: 750, tick: 40 });
    local.controller.seekReplay(40);
    local.snapshot().onReplaySeeked?.(snapshot);
    expect(useMatchStore.getState().architectAnnouncement).toBeNull();
    expect(useMatchStore.getState().boards[0]!.architect).toEqual(board.architect);
    local.snapshot().onSnapshot({ ...snapshot, tick: 41 }, []);
    expect(useMatchStore.getState().architectAnnouncement).toBeNull();
    expect(local.source.send).not.toHaveBeenCalled();
  });

  it('clears hidden Architect announcements while updating state, then announces only the next visible live event', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    try {
      const remote = harness({ begin: false, canPause: false });
      const config = soloMatchConfig({ gameMode: 'architect', seed: 7 });
      remote.controller.beginRemote(config, 'p1');
      const opening = createMatch(config).snapshot();
      const completion = (tick: number) => opening.boards.map((board) => ({
        boardId: board.boardId, events: [{
          kind: 'blueprintComplete' as const, playerId: 'p1', blueprint: 'foundation' as const, reward: 700 + tick,
        }],
      }));
      remote.snapshot().onSnapshot({ ...opening, tick: 1 }, completion(1));
      expect(useMatchStore.getState().architectAnnouncement).toMatchObject({ kind: 'complete', reward: 701 });

      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      now.mockReturnValue(2000);
      const hidden = { ...opening, tick: 2, boards: opening.boards.map((board) => ({
        ...board, architect: { ...board.architect!, completed: 2,
          lastCompletion: { blueprint: 'foundation' as const, reward: 702, tick: 2 } },
      })) };
      remote.snapshot().onSnapshot(hidden, completion(2));
      expect(useMatchStore.getState().architectAnnouncement).toBeNull();
      expect(useMatchStore.getState()).toMatchObject(hudFromMatch(hidden));
      expect(publishSnapshot).toHaveBeenLastCalledWith(hidden);

      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      now.mockReturnValue(3000);
      remote.snapshot().onSnapshot({ ...hidden, tick: 3 }, []);
      expect(useMatchStore.getState().architectAnnouncement).toBeNull();
      remote.snapshot().onSnapshot({ ...hidden, tick: 4 }, completion(4));
      expect(useMatchStore.getState().architectAnnouncement).toEqual({
        kind: 'complete', boardId: opening.boards[0].boardId, blueprint: 'foundation', reward: 704, tick: 4,
      });
      expect(remote.source.pause).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it.each(['playing', 'paused', 'hidden'] as const)('preserves %s playback intent across pending seeks without a countdown', (state) => {
    const local = harness({ begin: false });
    local.controller.startReplay({ version: 1, config: local.config, frames: [], totalTicks: 120 });
    const match = createMatch(local.config);
    local.snapshot().onSnapshot(match.snapshot(), []);
    if (state === 'paused') local.controller.pause();
    local.controller.seekReplay(30);
    local.controller.seekReplay(60);
    expect(local.controller.isPaused).toBe(true);
    expect(local.source.resume).toHaveBeenCalledOnce();
    if (state === 'hidden') {
      local.controller.resume();
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    }
    for (let tick = 0; tick < 60; tick++) match.step();
    local.snapshot().onReplaySeeked?.(match.snapshot());
    expect(useMatchStore.getState()).toMatchObject({ tick: 60, replaySeekTick: null, paused: state !== 'playing', resumeCountdown: null });
    expect(local.source.resume).toHaveBeenCalledTimes(state === 'playing' ? 2 : 1);
  });

  it('ignores seeking in live games', () => {
    const local = harness();
    local.snapshot().onSnapshot(createMatch(local.config).snapshot(), []);
    local.controller.seekReplay(60);
    local.snapshot().onReplaySeeked?.(createMatch(local.config).snapshot());
    expect(local.source.seekReplay).not.toHaveBeenCalled();
    expect(useMatchStore.getState().replaySeekTick).toBeNull();
  });

  it('settles replay startup acknowledgements in worker order and keeps pause controls functional', () => {
    const local = harness({ begin: false });
    const toWorker: ReplayToWorker[] = [];
    const toMain: WorkerToMain[] = [];
    const tick = { current: null as (() => void) | null };
    const clock = {
      running: false,
      start(callback: () => void) { tick.current = callback; clock.running = true; },
      stop() { tick.current = null; clock.running = false; },
    };
    const host = new ReplayHost({ post: (message) => toMain.push(message) }, clock);
    vi.mocked(local.source.startReplay).mockImplementation((replay, speed) => toWorker.push({ type: 'startReplay', replay, speed }));
    vi.mocked(local.source.pause).mockImplementation(() => toWorker.push({ type: 'pause' }));
    vi.mocked(local.source.resume).mockImplementation(() => toWorker.push({ type: 'resume' }));
    const deliverWorker = () => { for (const message of toWorker.splice(0)) host.handle(message); };
    const deliverMain = () => {
      for (const message of toMain.splice(0)) {
        if (message.type === 'snapshot') local.snapshot().onSnapshot(message.snapshot, message.events);
        if (message.type === 'paused') local.snapshot().onPaused?.(message.paused);
      }
    };
    try {
      local.controller.startReplay({ version: 1, config: local.config, frames: [], totalTicks: 120 });
      expect(toWorker.map((message) => message.type)).toEqual(['startReplay', 'pause']);
      deliverWorker();
      expect(toMain.map((message) => message.type)).toEqual(['snapshot', 'paused']);
      deliverMain();
      expect(toWorker).toEqual([{ type: 'resume' }]);
      deliverWorker();
      expect(toMain).toEqual([{ type: 'paused', paused: false }]);
      deliverMain();
      expect(clock.running).toBe(true);
      expect(local.controller.isPaused).toBe(false);
      expect(useMatchStore.getState().paused).toBe(false);
      tick.current?.();
      expect(toMain[0]).toMatchObject({ type: 'snapshot', snapshot: { tick: 1 } });
      deliverMain();
      local.controller.togglePause();
      deliverWorker();
      deliverMain();
      expect(clock.running).toBe(false);
      expect(local.controller.isPaused).toBe(true);
      expect(useMatchStore.getState().paused).toBe(true);
      local.controller.togglePause();
      deliverWorker();
      deliverMain();
      expect(clock.running).toBe(true);
      expect(local.controller.isPaused).toBe(false);
      expect(useMatchStore.getState().paused).toBe(false);
    } finally {
      host.dispose();
    }
  });

  it('keeps replay gameplay settings frozen and permanently rejects keyboard, touch and controller input', () => {
    setConnectivity('online', 'AdaGuest');
    const local = harness({ begin: false });
    const config = soloMatchConfig({ gameMode: 'marathon', seed: 42,
      gameConfig: { rotationMode: 'stable', softDropMultiplier: 40 } });
    const saved = { version: 1 as const, config, frames: [], totalTicks: 120 };
    const before = structuredClone(saved);
    local.controller.startReplay(saved);
    const launched = vi.mocked(local.source.startReplay).mock.calls[0][0];
    expect(launched.config.boards[0].players[0]).toMatchObject({ local: false, config: { rotationMode: 'stable', softDropMultiplier: 40 } });
    expect(local.source.start).not.toHaveBeenCalled();
    expect(useMatchStore.getState().localPlayerId).toBeNull();
    local.snapshot().onSnapshot(createMatch(launched.config).snapshot(), []);
    expect(local.source.resume).toHaveBeenCalledOnce();
    expect(useMatchStore.getState().resumeCountdown).toBeNull();
    local.controller.setInputEnabled(true);
    local.controller.configure({ ...DEFAULT_INPUT_SETTINGS, rotationMode: 'srs', softDropMultiplier: 2 });
    for (const device of ['keyboard', 'touch', 'gamepad'] as const) local.controller.emit('hardDrop', 'p1', device);
    window.dispatchEvent(Object.assign(new Event('keydown'), { code: 'ArrowLeft', repeat: false }));
    local.controller.pause();
    local.controller.resume();
    local.controller.setInputEnabled(true);
    local.controller.emit('hardDrop');
    local.controller.setReplaySpeed(4);
    expect(local.source.setReplaySpeed).toHaveBeenCalledWith(4);
    expect(local.source.resume).toHaveBeenCalledTimes(2);
    expect(local.source.send).not.toHaveBeenCalled();
    expect(local.controller.takeReplay()).toBeNull();
    expect(local.controller.controlType).toBe('unknown');
    expect(saved).toEqual(before);
    expect(() => local.controller.startReplay(saved)).toThrow('fresh');
    local.controller.dispose();
    local.controller.setReplaySpeed(2);
    expect(local.source.setReplaySpeed).toHaveBeenCalledOnce();
  });

  it.each(['solo', 'coop', 'versus', 'versusWar', 'teamWar'] as const)(
    'starts Chill %s without allocating a score replay or duration cap', (matchMode) => {
      setConnectivity('online', 'AdaGuest');
      const local = harness({ begin: false });
      local.controller.start({ gameMode: 'chill', chillLevel: 20, matchMode, seed: 7,
        playerCount: matchMode === 'solo' ? 1 : 4 }, { recordScore: true });
      const call = vi.mocked(local.source.start).mock.calls[0];
      expect(call).toHaveLength(1);
      expect(call[0]).toMatchObject({ gameMode: 'chill', chillLevel: 20 });
      expect(call[0].maxDurationTicks).toBeUndefined();
      local.controller.configure({ ...DEFAULT_INPUT_SETTINGS, softDropMultiplier: 40 });
      expect(createMatch(call[0]).snapshot().boards.every((board) => board.stats.level === 20)).toBe(true);
    },
  );

  it.each(['marathon', 'ultra'] as const)('records a canonical daily %s without changing frozen preferences', (mode) => {
    setConnectivity('online', 'AdaGuest');
    const window = dailyWindow(Date.parse('2026-09-15T12:00:00Z'));
    const challenge: DailyChallenge = { ...window, id: `daily:${window.date}:${mode}`, mode, seed: 42, rulesVersion: DAILY_RULES_VERSION };
    const local = harness({ begin: false, settings: { ...DEFAULT_INPUT_SETTINGS, rotationMode: 'stable', softDropMultiplier: 25 } });
    local.controller.start(dailyMatchRequest(challenge), { recordScore: true });
    expect(local.source.start).toHaveBeenCalledWith(expect.objectContaining({
      seed: 42, dailyChallengeId: challenge.id,
      ...(mode === 'marathon' ? { maxDurationTicks: 216000 } : {}),
    }), mode === 'marathon' ? 216000 : 7800);
    const config = vi.mocked(local.source.start).mock.calls[0][0];
    expect(config.boards[0].players[0].config).toMatchObject({ rotationMode: 'stable', softDropMultiplier: 25 });
    local.controller.configure({ ...DEFAULT_INPUT_SETTINGS, rotationMode: 'srs' });
    expect(config.boards[0].players[0].config?.rotationMode).toBe('stable');
    const guest = harness({ begin: false });
    guest.controller.start(dailyMatchRequest(challenge), { recordScore: false, recordLocalReplay: true });
    // A guest's Daily still records, for watching it again, within the local replay bounds.
    expect(vi.mocked(guest.source.start).mock.calls[0]).toEqual([expect.objectContaining({ dailyChallengeId: challenge.id }),
      LOCAL_REPLAY_MAX_TICKS, LOCAL_REPLAY_MAX_FRAMES]);
    const unrecorded = harness({ begin: false });
    unrecorded.controller.start(dailyMatchRequest(challenge), { recordScore: false });
    expect(vi.mocked(unrecorded.source.start).mock.calls[0]).toHaveLength(1);
  });

  it.each(['p1', 'p2', 'p3', 'p4'])('maps remote %s to primary controls without changing canonical teams', (playerId) => {
    const remote = harness({ begin: false, canPause: false });
    const config = teamWarMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 4, playerOrder: [0, 2, 1, 3] });
    for (const player of config.boards.flatMap((board) => board.players)) player.local = false;
    const before = structuredClone(config);
    remote.controller.beginRemote(config, playerId);
    window.dispatchEvent(Object.assign(new Event('keydown'), { code: 'ArrowLeft', repeat: false }));
    expect(remote.source.send).toHaveBeenCalledExactlyOnceWith(playerId, 'moveLeft', 'keyboard');
    expect(useMatchStore.getState().localPlayerId).toBe(playerId);
    expect(config).toEqual(before);
  });

  it.each(['marathon', 'cosmic', 'architect'] as const)('records an eligible human %s Team War replay without changing gameplay rendering', (gameMode) => {
    setConnectivity('online', 'AdaGuest');
    const local = harness({ begin: false });
    local.controller.start({ gameMode, matchMode: 'teamWar', seed: 7, playerCount: 4 }, { recordScore: true });
    expect(vi.mocked(local.source.start).mock.calls[0]).toHaveLength(2);
    expect(vi.mocked(local.source.start).mock.calls[0][1]).toBe(216000);
    const config = vi.mocked(local.source.start).mock.calls[0][0];
    local.snapshot().onSnapshot(createMatch(config).advance().snapshot, []);
    vi.mocked(requestAnimationFrame).mock.calls.at(-1)![0](performance.now());
    expect(vi.mocked(createRenderer).mock.results.at(-1)!.value.render)
      .toHaveBeenLastCalledWith(expect.objectContaining({ attackMode: true }));
  });

  it('records and forwards gameplay source, not blocked input', () => {
    const h = harness();
    try {
      h.controller.emit('moveLeft', 'p1', 'gamepad');
      expect(h.source.send).toHaveBeenLastCalledWith('p1', 'moveLeft', 'gamepad');
      h.controller.setInputEnabled(false);
      for (let i = 0; i < 5; i++) h.controller.emit('hardDrop', 'p1', 'keyboard');
      h.controller.setInputEnabled(true);
      h.controller.pause();
      h.controller.emit('hardDrop', 'p1', 'touch');
      expect(h.controller.controlType).toBe('gamepad');
      expect(h.controller.controlTypeFor('p1')).toBe('gamepad');
      expect(h.controller.controlTypeFor('p2')).toBe('unknown');
      expect(h.source.send).toHaveBeenCalledTimes(1);
    } finally {
      h.controller.dispose();
    }
  });

  it('freezes finished attribution and gives the next session fresh attribution and input', () => {
    const h = harness();
    try {
      h.controller.emit('hardDrop', 'p1', 'touch');
      const snapshot = createMatch(h.config).snapshot();
      h.snapshot().onSnapshot({ ...snapshot, finished: true }, []);
      h.controller.emit('hardDrop', 'p1', 'keyboard');
      expect(h.controller.controlType).toBe('touch');
      h.controller.dispose();
      const next = harness();
      expect(next.controller).not.toBe(h.controller);
      expect(next.controller.touchControls).not.toBe(h.controller.touchControls);
      expect(next.controller.controlType).toBe('unknown');
      next.controller.emit('moveLeft', 'p1', 'gamepad');
      expect(next.controller.controlType).toBe('gamepad');
      expect(h.controller.controlType).toBe('touch');
    } finally {
      h.controller.dispose();
    }
  });

  it('never counts spectator actions or soft-drop cleanup', () => {
    const h = harness();
    try {
      h.controller.emit('hardDrop', 'p1', 'keyboard');
      h.controller.emit('softDropStop', 'p1', 'gamepad');
      expect(h.controller.controlType).toBe('keyboard');
      h.controller.dispose();
      const spectator = harness({ playerId: null });
      spectator.controller.emit('hardDrop', 'p1', 'touch');
      expect(spectator.controller.controlType).toBe('unknown');
      expect(spectator.source.send).not.toHaveBeenCalled();
    } finally {
      h.controller.dispose();
    }
  });

  describe('match session lifetime', () => {
    const request = { gameMode: 'marathon', seed: 7, matchMode: 'solo', playerCount: 1 } as const;

    it.each(['startup', 'resume'] as const)('times %s from readiness, not the previous frame, at low frame rates', (phase) => {
      let now = 1000;
      vi.stubGlobal('performance', { now: () => now });
      const local = harness({ begin: phase === 'resume' });
      if (phase === 'startup') local.controller.start(request);
      else local.controller.pause();
      const frame = vi.mocked(requestAnimationFrame).mock.calls.at(-1)![0];
      frame(now);

      now = 6000;
      if (phase === 'startup') {
        const config = vi.mocked(local.source.start).mock.calls[0][0];
        local.snapshot().onSnapshot(createMatch(config).snapshot(), []);
      } else {
        local.controller.resume();
      }

      for (let elapsed = 0; elapsed < 3000; elapsed += 250) {
        now = 6000 + elapsed;
        frame(now);
        expect(useMatchStore.getState().resumeCountdown).toBe(3 - Math.floor(elapsed / 1000));
        expect(local.source.resume).not.toHaveBeenCalled();
        local.controller.emit('hardDrop', 'p1', 'keyboard');
      }
      expect(local.source.send).not.toHaveBeenCalled();

      now = 9000;
      frame(now);
      expect(useMatchStore.getState().resumeCountdown).toBeNull();
      expect(local.controller.isPaused).toBe(false);
      expect(local.source.resume).toHaveBeenCalledTimes(1);
      local.controller.emit('moveLeft', 'p1', 'keyboard');
      expect(local.source.send).toHaveBeenCalledExactlyOnceWith('p1', 'moveLeft', 'keyboard');

      now += 10_000;
      frame(now);
      expect(local.source.resume).toHaveBeenCalledTimes(1);
    });

    it('cancels a countdown while hidden instead of resuming after a stalled frame', () => {
      let now = 1000;
      vi.stubGlobal('performance', { now: () => now });
      const local = harness();
      local.controller.pause();
      local.controller.resume();
      const frame = vi.mocked(requestAnimationFrame).mock.calls.at(-1)![0];
      frame(now);

      Object.assign(document, { hidden: true });
      document.dispatchEvent(new Event('visibilitychange'));
      now += 10_000;
      frame(now);
      expect(useMatchStore.getState().resumeCountdown).toBeNull();
      expect(local.source.resume).not.toHaveBeenCalled();

      Object.assign(document, { hidden: false });
      document.dispatchEvent(new Event('visibilitychange'));
      frame(now);
      expect(local.controller.isPaused).toBe(true);
      expect(local.source.resume).not.toHaveBeenCalled();

      local.controller.resume();
      frame(now);
      expect(useMatchStore.getState().resumeCountdown).toBe(3);
      now += 3000;
      frame(now);
      expect(local.source.resume).toHaveBeenCalledTimes(1);
    });

    it.each([
      [true, true, 'versus', false, true],
      [true, false, 'versus', false, false],
      [false, true, 'versus', false, false],
      [true, true, 'versusWar', false, true],
      [true, false, 'versusWar', false, false],
      [false, true, 'versusWar', false, false],
      [true, true, 'versusWar', true, false],
      [true, true, 'versus', true, false],
    ] as const)('bounds versus recording with Online=%s ranked=%s mode=%s bots=%s', (online, recordScore, matchMode, bots, recorded) => {
      setConnectivity(online ? 'online' : 'offline', 'AdaGuest');
      const local = harness({ begin: false });
      local.controller.start({
        ...request, gameMode: 'blitz', matchMode, playerCount: 2, playerOrder: [1, 0],
        bots: bots ? [{ kind: 'heuristic', difficulty: 'normal' }] : [],
      }, { recordScore });
      const call = vi.mocked(local.source.start).mock.calls[0];
      expect(call[0].boards.map((board) => board.players[0].id)).toEqual(['p2', 'p1']);
      expect(call[1]).toBe(recorded ? 4200 : undefined);
      if (!bots) expect(useMatchStore.getState().localPlayerId).toBeNull();
    });

    it('captures rotation mode for every local seat without changing a running match', () => {
      const settings: InputSettings = { ...DEFAULT_INPUT_SETTINGS, rotationMode: 'stable' };
      const local = harness({ begin: false, settings });
      local.controller.start({ ...request, matchMode: 'coop', playerCount: 2 });
      const config = vi.mocked(local.source.start).mock.calls[0][0];
      expect(config.boards[0].players.map((player) => player.config?.rotationMode)).toEqual(['stable', 'stable']);
      settings.rotationMode = 'srs';
      local.controller.configure(settings);
      expect(config.boards[0].players.map((player) => player.config?.rotationMode)).toEqual(['stable', 'stable']);
      const next = harness({ begin: false, settings });
      next.controller.start(request);
      expect(vi.mocked(next.source.start).mock.calls[0][0].boards[0].players[0].config?.rotationMode).toBe('srs');
    });

    it('allows exactly one local or remote match per instance', () => {
      const local = harness({ begin: false });
      expect(local.controller.start(request)).toBe(7);
      expect(() => local.controller.start(request)).toThrow('only be started once');
      expect(() => local.controller.beginRemote(local.config, 'p1')).toThrow('only be started once');
      expect(local.source.start).toHaveBeenCalledTimes(1);

      const remote = harness();
      expect(() => remote.controller.start(request)).toThrow('only be started once');
      expect(() => remote.controller.beginRemote(remote.config, 'p1')).toThrow('only be started once');
      expect(remote.source.start).not.toHaveBeenCalled();
    });

    it('does not allow a disposed session to start or reattach input', () => {
      const h = harness({ begin: false });
      h.controller.dispose();
      expect(() => h.controller.start(request)).toThrow('disposed');
      expect(() => h.controller.beginRemote(h.config, 'p1')).toThrow('disposed');
      h.controller.setInputEnabled(true);
      h.controller.emit('hardDrop', 'p1', 'keyboard');
      h.controller.pause();
      h.controller.resume();
      expect(h.source.send).not.toHaveBeenCalled();
      expect(h.source.pause).not.toHaveBeenCalled();
      expect(h.source.resume).not.toHaveBeenCalled();
    });

    it('ignores old snapshots, pause acknowledgements and queued frames after replacement', () => {
      const old = harness();
      const oldFrame = vi.mocked(requestAnimationFrame).mock.calls.at(-1)![0];
      old.controller.dispose();
      const next = harness();
      const snapshot = createMatch(next.config).snapshot();
      next.snapshot().onSnapshot(snapshot, []);
      const hud = useMatchStore.getState();
      vi.mocked(publishSnapshot).mockClear();
      const framesScheduled = vi.mocked(requestAnimationFrame).mock.calls.length;

      old.snapshot().onSnapshot({ ...snapshot, finished: true }, []);
      old.snapshot().onPaused?.(true);
      oldFrame(10_000);
      old.controller.emit('hardDrop', 'p1', 'keyboard');

      expect(useMatchStore.getState()).toBe(hud);
      expect(publishSnapshot).not.toHaveBeenCalled();
      expect(requestAnimationFrame).toHaveBeenCalledTimes(framesScheduled);
      expect(old.source.send).not.toHaveBeenCalled();
      expect(next.source.send).not.toHaveBeenCalled();
    });

    it('rejects a snapshot for a different match even while the session is live', () => {
      const h = harness();
      const hud = useMatchStore.getState();
      const snapshot = createMatch(h.config).snapshot();
      h.snapshot().onSnapshot({ ...snapshot, matchId: 'another-match' }, []);
      expect(useMatchStore.getState()).toBe(hud);
    });

    it('disposes owned resources once and cancels a pending countdown', () => {
      const h = harness();
      const renderer = vi.mocked(createRenderer).mock.results.at(-1)!.value;
      const touchDispose = vi.spyOn(h.controller.touchControls, 'dispose');
      h.controller.pause();
      h.controller.resume();
      expect(useMatchStore.getState().resumeCountdown).toBe(3);
      const frame = vi.mocked(requestAnimationFrame).mock.calls.at(-1)![0];
      const resize = resizeCallbacks.at(-1)!;
      renderer.resize.mockClear();

      h.controller.dispose();
      h.controller.dispose();
      for (let time = 0; time <= 5000; time += 100) frame(time);
      resize();
      expect(h.source.dispose).toHaveBeenCalledTimes(1);
      expect(renderer.dispose).toHaveBeenCalledTimes(1);
      expect(touchDispose).toHaveBeenCalledTimes(1);
      expect(h.source.resume).not.toHaveBeenCalled();
      expect(cancelAnimationFrame).toHaveBeenCalledTimes(1);
      expect(renderer.resize).not.toHaveBeenCalled();
    });
  });
});
