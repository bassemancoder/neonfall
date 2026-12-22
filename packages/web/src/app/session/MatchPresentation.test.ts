import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coopMatchConfig, createMatch, soloMatchConfig, teamWarMatchConfig, versusMatchConfig, type MatchConfig, type PlayerId } from '@neonfall/core/game';
import type { CosmicWarning } from '@neonfall/core/engine/cosmic';
import { AudioEngine } from '@/audio/AudioEngine';
import type * as AudioModule from '@/audio/AudioEngine';
import { createRenderer } from '@/render/createRenderer';
import { DEFAULT_INPUT_SETTINGS } from '@/input/settings';
import type { RenderFrame } from '@/render/Renderer';
import { MatchPresentation } from './MatchPresentation';
import { PerformanceMonitor } from '../diagnostics/PerformanceMonitor';
import { i18n, setLanguage } from '@/i18n';

vi.mock('@/render/createRenderer', () => ({
  rendererKindFromSearch: () => 'null',
  createRenderer: vi.fn(() => ({ init: vi.fn(), resize: vi.fn(), render: vi.fn(), dispose: vi.fn() })),
}));
vi.mock('../diagnostics/PerformanceMonitor', () => ({
  PerformanceMonitor: vi.fn(function () {
    return { recordFrame: vi.fn(), recordSimulation: vi.fn(), dispose: vi.fn() };
  }),
}));
vi.mock('@/audio/AudioEngine', async (importOriginal) => ({
  ...await importOriginal<typeof AudioModule>(),
  AudioEngine: vi.fn(function () {
    return {
      configure: vi.fn(), play: vi.fn(), prepareCountdown: () => null,
      startCountdown: vi.fn(), cancelCountdown: vi.fn(), setMusicSuspended: vi.fn(), setHeartbeat: vi.fn(), setBuildUp: vi.fn(), dispose: vi.fn(),
    };
  }),
}));

const presentations = new Set<MatchPresentation>();
const resizeCallbacks: (() => void)[] = [];
let visibility: EventTarget & { hidden: boolean };
beforeEach(() => {
  vi.clearAllMocks();
  resizeCallbacks.length = 0;
  vi.stubGlobal('window', {
    location: { search: '' }, matchMedia: () => ({ matches: false }),
    innerWidth: 800, innerHeight: 600, devicePixelRatio: 1,
  });
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  visibility = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', visibility);
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resizeCallbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => {
  for (const presentation of presentations) presentation.dispose();
  presentations.clear();
  setLanguage('en');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function harness(
  onFrame = vi.fn(),
  source: 'local' | 'online' = 'local',
  config: MatchConfig = soloMatchConfig({ seed: 7, gameMode: 'marathon' }),
  ownerId: PlayerId | null = 'p1',
  allBoardsAudible = source === 'local',
  learnEffects = true,
) {
  const canvas: EventTarget = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ width: 800, height: 600 }),
  });
  const view = { paused: false, identifying: ['p1'], reviewing: false };
  const presentation = new MatchPresentation({
    canvas: canvas as HTMLCanvasElement, config, ownerId, allBoardsAudible, settings: DEFAULT_INPUT_SETTINGS,
    source, snapshotIntervalMs: source === 'online' ? 50 : 16, onFrame, view: () => view, learnEffects,
  });
  presentations.add(presentation);
  const renderer = vi.mocked(createRenderer).mock.results.at(-1)!.value;
  const audio = vi.mocked(AudioEngine).mock.results.at(-1)!.value;
  return {
    presentation, renderer, audio, view, config, onFrame,
    frame: vi.mocked(requestAnimationFrame).mock.calls.at(-1)![0],
    resize: resizeCallbacks.at(-1)!,
  };
}

describe('Cosmic event audio', () => {
  const request = { seed: 7, gameMode: 'cosmic' } as const;
  const shot: CosmicWarning = {
    id: 1, kind: 'laser', cells: [{ x: 4, y: 12 }], fromLeft: true, warningTick: 900, impactTick: 945,
  };

  it.each(['local', 'online'] as const)('sounds events once, not warning snapshots or frames (%s)', (source) => {
    const h = harness(vi.fn(), source, soloMatchConfig(request));
    const opening = createMatch(h.config).snapshot();
    const warning = {
      ...opening, tick: 900, boards: opening.boards.map(board => ({ ...board, tick: 900, cosmicWarning: shot })),
    };
    h.presentation.receive(warning, [{ boardId: 'b1', events: [{ kind: 'cosmicWarning', playerId: null, shot }] }], 100);
    h.frame(101);
    h.presentation.receive({ ...warning, tick: 945 }, [], 102);
    h.frame(103);
    h.view.paused = true;
    h.frame(104);
    expect(h.audio.play).toHaveBeenCalledExactlyOnceWith('cosmicWarning');

    h.view.paused = false;
    h.presentation.receive({ ...opening, tick: 960 }, [{
      boardId: 'b1', events: [{ kind: 'cosmicImpact', playerId: null, shot, cells: [] }],
    }], 110);
    expect(h.audio.play.mock.calls).toEqual([['cosmicWarning'], ['cosmicImpact']]);
  });

  it.each([
    { name: 'owned second board', config: versusMatchConfig(requestWithPlayers(2)), owner: 'p2', board: 'b2' },
    { name: 'reordered seat', config: versusMatchConfig({ ...requestWithPlayers(2), playerOrder: [1, 0] }), owner: 'p1', board: 'b2' },
    { name: 'shared well', config: coopMatchConfig(requestWithPlayers(4)), owner: 'p4', board: 'b1' },
    { name: 'wide shared well', config: coopMatchConfig({ ...requestWithPlayers(4), extended: true }), owner: 'p4', board: 'b1' },
    { name: 'second team', config: teamWarMatchConfig(requestWithPlayers(4)), owner: 'p4', board: 'b2' },
    { name: 'viewer', config: versusMatchConfig(requestWithPlayers(2)), owner: null, board: 'b1' },
  ])('uses existing board selection without multiplying cues for $name', ({ config, owner, board }) => {
    const h = harness(vi.fn(), 'online', config, owner);
    const snapshot = createMatch(config).snapshot();
    for (const current of snapshot.boards) {
      h.audio.play.mockClear();
      h.presentation.receive(snapshot, [{
        boardId: current.boardId, events: [
          { kind: 'cosmicWarning', playerId: null, shot },
          { kind: 'cosmicImpact', playerId: null, shot, cells: shot.cells },
        ],
      }], 100);
      expect(h.audio.play.mock.calls).toEqual(
        current.boardId === board ? [['cosmicWarning'], ['cosmicImpact']] : [],
      );
    }
  });

  function requestWithPlayers(playerCount: number) {
    return { ...request, playerCount };
  }

  it('preserves live online effect delivery when backgrounding suspends music', () => {
    const h = harness(vi.fn(), 'online', soloMatchConfig(request));
    visibility.hidden = true;
    visibility.dispatchEvent(new Event('visibilitychange'));
    h.presentation.suspendMusic(true);
    h.presentation.receive(createMatch(h.config).snapshot(), [{
      boardId: 'b1', events: [{ kind: 'cosmicWarning', playerId: null, shot }],
    }], 100);
    expect(h.audio.setMusicSuspended).toHaveBeenCalledExactlyOnceWith(true);
    expect(h.audio.play).toHaveBeenCalledExactlyOnceWith('cosmicWarning');
  });

  it('does not reconstruct sounds from catch-up, seek, or disposed snapshots', () => {
    const h = harness(vi.fn(), 'online', soloMatchConfig(request));
    const opening = createMatch(h.config).snapshot();
    const warning = {
      ...opening, tick: 920, boards: opening.boards.map(board => ({ ...board, cosmicWarning: shot })),
    };
    h.presentation.receive(warning, [], 100);
    h.presentation.seek(warning, 101);
    h.frame(102);
    expect(h.audio.play).not.toHaveBeenCalled();
    h.presentation.dispose();
    h.presentation.receive(warning, [{
      boardId: 'b1', events: [{ kind: 'cosmicWarning', playerId: null, shot }],
    }], 103);
    h.presentation.play('cosmicImpact');
    expect(h.audio.play).not.toHaveBeenCalled();
  });
});

describe('local multiplayer audio', () => {
  const config = versusMatchConfig({ seed: 7, gameMode: 'marathon', playerCount: 3 });
  const lock = { kind: 'lock' as const, playerId: null, cells: [] };
  const clear = {
    kind: 'lineClear' as const, playerId: null, rows: [21], tSpin: 'none' as const,
    backToBack: false, combo: 0, perfectClear: false,
  };

  it('sounds every board, including after the first board tops out', () => {
    const h = harness(vi.fn(), 'local', config, null);
    const snapshot = createMatch(config).snapshot();
    for (const board of ['b1', 'b2', 'b3']) {
      h.audio.play.mockClear();
      h.presentation.receive(snapshot, [{ boardId: board, events: [lock, clear] }], 100);
      expect(h.audio.play.mock.calls).toEqual([['lock'], ['clear']]);
    }
    h.audio.play.mockClear();
    h.presentation.receive(snapshot, [
      { boardId: 'b1', events: [{ kind: 'gameOver', playerId: null, reason: 'blockOut' }] },
      { boardId: 'b2', events: [lock] },
    ], 110);
    h.presentation.receive(snapshot, [{ boardId: 'b3', events: [lock] }], 120);
    expect(h.audio.play.mock.calls).toEqual([['gameOver'], ['lock'], ['lock']]);
  });

  it('plays a cue shared by several boards in one snapshot once', () => {
    const h = harness(vi.fn(), 'local', config, null);
    h.presentation.receive(createMatch(config).snapshot(), [
      { boardId: 'b1', events: [lock] },
      { boardId: 'b2', events: [lock, clear] },
      { boardId: 'b3', events: [lock, clear] },
    ], 100);
    expect(h.audio.play.mock.calls).toEqual([['lock'], ['clear']]);
  });

  it('keeps the owned board alone when every board is not audible', () => {
    const h = harness(vi.fn(), 'local', config, null, false);
    h.presentation.receive(createMatch(config).snapshot(), [
      { boardId: 'b2', events: [lock] },
      { boardId: 'b1', events: [clear] },
    ], 100);
    expect(h.audio.play).toHaveBeenCalledExactlyOnceWith('clear');
  });

  it('sighs once after a lock that leaves a hole, on audible boards only', () => {
    const opening = createMatch(config).snapshot();
    const { width, height } = opening.boards[0]!.dimensions;
    const cells = new Uint8Array(width * height);
    const hanging = [{ x: 0, y: height - 2 }, { x: 1, y: height - 2 }, { x: 2, y: height - 2 }, { x: 1, y: height - 1 }];
    for (const cell of hanging) cells[cell.y * width + cell.x] = 3;
    const snapshot = { ...opening, boards: opening.boards.map((board) => ({ ...board, cells })) };
    const holed = { kind: 'lock' as const, playerId: null, cells: hanging };

    const local = harness(vi.fn(), 'local', config, null);
    local.presentation.receive(snapshot, [{ boardId: 'b1', events: [holed] }, { boardId: 'b2', events: [holed] }], 100);
    expect(local.audio.play.mock.calls).toEqual([['lock'], ['badPlacement']]);
    local.audio.play.mockClear();
    local.presentation.receive(snapshot, [{ boardId: 'b1', events: [holed, clear] }], 110);
    expect(local.audio.play.mock.calls).toEqual([['lock'], ['clear']]);

    const online = harness(vi.fn(), 'online', config, 'p2');
    online.presentation.receive(snapshot, [{ boardId: 'b1', events: [holed] }], 100);
    expect(online.audio.play).not.toHaveBeenCalled();
  });
});

describe('danger heartbeat', () => {
  /** A snapshot whose given boards have a block this many rows below the top visible row. */
  function stacked(config: MatchConfig, rows: Record<string, number>) {
    const opening = createMatch(config).snapshot();
    return {
      ...opening,
      boards: opening.boards.map((board) => {
        const row = rows[board.boardId];
        if (row === undefined) return board;
        const cells = new Uint8Array(board.cells.length);
        cells[(board.dimensions.visibleTop + row) * board.dimensions.width] = 8;
        return { ...board, cells };
      }),
    };
  }

  it('starts in the top five rows and quickens toward the top, then stops', () => {
    const config = soloMatchConfig({ seed: 7, gameMode: 'marathon' });
    const h = harness(vi.fn(), 'local', config);
    for (const row of [10, 5, 4, 2, 0]) h.presentation.receive(stacked(config, { b1: row }), [], row);
    expect(h.audio.setHeartbeat.mock.calls).toEqual([[70, 0.2], [120, 0.6], [170, 1]]);
    h.presentation.receive(stacked(config, { b1: 12 }), [], 20);
    expect(h.audio.setHeartbeat).toHaveBeenLastCalledWith(0, 0);
    h.presentation.receive(stacked(config, { b1: 0 }), [], 30);
    h.presentation.receive({ ...stacked(config, { b1: 0 }), finished: true }, [], 40);
    expect(h.audio.setHeartbeat).toHaveBeenLastCalledWith(0, 0);
  });

  it('stops the heartbeat on a seek', () => {
    const config = soloMatchConfig({ seed: 7, gameMode: 'marathon' });
    const h = harness(vi.fn(), 'local', config);
    h.presentation.receive(stacked(config, { b1: 2 }), [], 0);
    h.presentation.seek(createMatch(config).snapshot(), 1);
    expect(h.audio.setHeartbeat).toHaveBeenLastCalledWith(0, 0);
  });

  it('follows human boards locally, and the owned board online', () => {
    const versus = versusMatchConfig({ seed: 7, gameMode: 'marathon', playerCount: 2 });
    const config: MatchConfig = {
      ...versus,
      boards: versus.boards.map((board, index) => index === 0 ? board : {
        ...board, players: board.players.map((player) => ({ ...player, bot: { difficulty: 'ace' as const } })),
      }),
    };
    const local = harness(vi.fn(), 'local', config, null);
    local.presentation.receive(stacked(config, { b2: 0 }), [], 0);
    expect(local.audio.setHeartbeat).not.toHaveBeenCalled();
    local.presentation.receive(stacked(config, { b1: 3, b2: 0 }), [], 1);
    expect(local.audio.setHeartbeat).toHaveBeenLastCalledWith(95, 0.4);

    const online = harness(vi.fn(), 'online', versus, 'p2');
    online.presentation.receive(stacked(versus, { b1: 0 }), [], 0);
    expect(online.audio.setHeartbeat).not.toHaveBeenCalled();
    online.presentation.receive(stacked(versus, { b2: 1 }), [], 1);
    expect(online.audio.setHeartbeat).toHaveBeenLastCalledWith(145, 0.8);
  });
});

describe('match presentation lifetime', () => {
  it('starts the renderer at the learned effect level and records how the match went', () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
    });
    stored.set('neonfall.v1', JSON.stringify({ learnedEffects: { quality: 0.75, clean: 0 } }));
    const effectReport = vi.fn(() => ({ start: 0.75, quality: 0.5, judgedFrames: 700, smooth: false }));
    vi.mocked(createRenderer).mockReturnValueOnce({
      name: 'canvas2d', init: vi.fn(), resize: vi.fn(), render: vi.fn(), dispose: vi.fn(), effectReport,
    });
    const h = harness();
    expect(h.renderer.init).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ effectQuality: 0.75 }));
    h.presentation.dispose();
    h.presentation.dispose();
    expect(effectReport).toHaveBeenCalledOnce();
    expect(JSON.parse(stored.get('neonfall.v1')!).learnedEffects).toEqual({ quality: 0.5, clean: 0 });
  });

  it('never writes storage while viewing a replay', () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem });
    const effectReport = vi.fn(() => ({ start: 1, quality: 0.5, judgedFrames: 700, smooth: false }));
    vi.mocked(createRenderer).mockReturnValueOnce({
      name: 'canvas2d', init: vi.fn(), resize: vi.fn(), render: vi.fn(), dispose: vi.fn(), effectReport,
    });
    const h = harness(vi.fn(), 'local', undefined, null, false, false);
    h.presentation.dispose();
    expect(effectReport).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });
  const effects = [{ boardId: 'b1', events: [{ kind: 'levelUp' as const, playerId: null, level: 2 }] }];

  it('caches translated renderer labels without restarting the match and unsubscribes on disposal', () => {
    setLanguage('ja');
    const current = harness();
    const snapshot = createMatch(current.config).snapshot();
    current.presentation.receive(snapshot, [], 0);
    current.frame(1);
    const first = current.renderer.render.mock.calls.at(-1)![0];
    expect(first.labels).toEqual({ knockout: 'KO', done: '完了' });
    current.frame(2);
    expect(current.renderer.render.mock.calls.at(-1)![0].labels).toBe(first.labels);
    setLanguage('ru');
    current.frame(3);
    const next = current.renderer.render.mock.calls.at(-1)![0];
    expect(next.labels).toEqual({ knockout: 'KO', done: 'ГОТОВО' });
    expect(next.boards[0].snapshot).toBe(snapshot.boards[0]);
    expect(current.renderer.init).toHaveBeenCalledOnce();
    const remove = vi.spyOn(i18n, 'off');
    current.presentation.dispose();
    expect(remove).toHaveBeenCalledWith('languageChanged', expect.any(Function));
  });

  it('clears queued effects and resets interpolation for exactly the first frame after seeking', () => {
    const current = harness();
    const opening = createMatch(current.config).snapshot();
    current.presentation.receive({ ...opening, tick: 120 }, effects, 100);
    current.presentation.seek(opening, 101);
    current.frame(102);
    expect(current.renderer.render).toHaveBeenLastCalledWith(expect.objectContaining({
      discontinuity: true, alpha: 0, boards: [{ snapshot: opening.boards[0], fx: [], rank: null }],
    }));
    current.frame(103);
    expect(current.renderer.render).toHaveBeenLastCalledWith(expect.objectContaining({ discontinuity: false }));
    current.presentation.dispose();
    current.presentation.seek({ ...opening, tick: 60 }, 104);
    current.frame(105);
    expect(current.renderer.render).toHaveBeenCalledTimes(2);
  });

  it('measures callback and drawing work separately only with performance diagnostics enabled', () => {
    window.location.search = '?debug=perf';
    let now = 104;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const current = harness(vi.fn(() => { now += 6; }));
    current.presentation.receive({ ...createMatch(current.config).snapshot(), tick: 1 }, [], 0);
    current.renderer.render.mockImplementation(() => { now += 4; });
    current.frame(100);
    const monitor = vi.mocked(PerformanceMonitor).mock.results.at(-1)!.value;
    expect(monitor.recordFrame).toHaveBeenCalledExactlyOnceWith(
      100, 4, true, { callbackMs: 10, callbackDelayMs: 4 },
    );
    current.presentation.dispose();
    expect(monitor.dispose).toHaveBeenCalledOnce();
  });

  it('does not add diagnostic timing reads to ordinary rendering', () => {
    const current = harness();
    current.presentation.receive({ ...createMatch(current.config).snapshot(), tick: 1 }, [], 0);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(104);
    current.frame(100);
    expect(PerformanceMonitor).not.toHaveBeenCalled();
    expect(clock).toHaveBeenCalledOnce();
  });

  it.each([false, true])('discards hidden effects and retains the newest online state (initially hidden: %s)', (initiallyHidden) => {
    visibility.hidden = initiallyHidden;
    const current = harness(vi.fn(), 'online');
    const snapshot = createMatch(current.config).snapshot();
    current.presentation.receive(snapshot, effects, 0);
    visibility.hidden = true;
    visibility.dispatchEvent(new Event('visibilitychange'));
    for (let tick = 1; tick <= 1_000; tick++) {
      current.presentation.receive({ ...snapshot, tick, boards: snapshot.boards.map((board) => ({ ...board, tick })) }, effects, tick * 50);
    }
    visibility.hidden = false;
    visibility.dispatchEvent(new Event('visibilitychange'));
    current.frame(50_000);
    expect(current.renderer.render).toHaveBeenLastCalledWith(expect.objectContaining({
      boards: [expect.objectContaining({ snapshot: expect.objectContaining({ tick: 1_000 }), fx: [] })],
    }));
    current.presentation.receive(snapshot, effects, 50_010);
    current.frame(50_020);
    expect(current.renderer.render).toHaveBeenLastCalledWith(expect.objectContaining({
      boards: [expect.objectContaining({ fx: [{ kind: 'levelSurge', level: 2 }] })],
    }));
  });

  it('bounds effects between frames without dropping the latest snapshot', () => {
    const current = harness();
    const snapshot = createMatch(current.config).snapshot();
    for (let tick = 1; tick <= 1_000; tick++) {
      current.presentation.receive({ ...snapshot, tick, boards: snapshot.boards.map((board) => ({ ...board, tick })) }, effects, 100);
    }
    current.frame(101);
    const rendered = vi.mocked(current.renderer.render).mock.calls.at(-1)![0];
    expect(rendered.boards[0].snapshot.tick).toBe(1_000);
    expect(rendered.boards[0].fx).toHaveLength(128);
    current.frame(102);
    expect(vi.mocked(current.renderer.render).mock.calls.at(-1)![0].boards[0].fx).toEqual([]);
  });

  it('expires stale batches on receipt and before drawing after a stalled frame', () => {
    const current = harness();
    const snapshot = createMatch(current.config).snapshot();
    current.presentation.receive(snapshot, effects, 1);
    current.presentation.receive(snapshot, effects, 300);
    current.frame(301);
    expect(vi.mocked(current.renderer.render).mock.calls.at(-1)![0].boards[0].fx).toHaveLength(1);
    current.presentation.receive(snapshot, effects, 400);
    current.frame(1_000);
    expect(vi.mocked(current.renderer.render).mock.calls.at(-1)![0].boards[0].fx).toEqual([]);
  });

  it.each([false, true])('preserves recent effects within a slow visible frame (later snapshot: %s)', (laterSnapshot) => {
    const current = harness();
    const snapshot = createMatch(current.config).snapshot();
    current.frame(0);
    current.presentation.receive(snapshot, effects, 10);
    current.presentation.receive(snapshot, [{ boardId: 'b1', events: [
      { kind: 'levelUp', playerId: null, level: 3 },
    ] }], 249);
    if (laterSnapshot) current.presentation.receive(snapshot, [{ boardId: 'b1', events: [
      { kind: 'levelUp', playerId: null, level: 4 },
    ] }], 301);
    current.frame(400);
    expect(vi.mocked(current.renderer.render).mock.calls.at(-1)![0].boards[0].fx).toEqual([
      { kind: 'levelSurge', level: 3 }, ...(laterSnapshot ? [{ kind: 'levelSurge', level: 4 }] : []),
    ]);
  });

  it('removes the visibility listener on disposal', () => {
    const remove = vi.spyOn(visibility, 'removeEventListener');
    const current = harness();
    current.presentation.dispose();
    expect(remove).toHaveBeenCalledExactlyOnceWith('visibilitychange', expect.any(Function));
  });

  it('renders only its own snapshots and advances playback before drawing', () => {
    const h = harness();
    h.frame(100);
    expect(h.renderer.render).not.toHaveBeenCalled();
    h.presentation.receive(createMatch(h.config).snapshot(), [], performance.now());
    h.onFrame.mockImplementation(() => { h.view.paused = true; });
    h.frame(116);
    expect(h.renderer.render).toHaveBeenCalledWith(expect.objectContaining({
      alpha: 0, localPlayerId: 'p1', identifying: ['p1'], review: false,
    }));
  });

  it('keeps presentation settings local to the match and uses the current view', () => {
    const h = harness();
    h.presentation.receive(createMatch(h.config).snapshot(), [], performance.now());
    h.presentation.configure({ ...DEFAULT_INPUT_SETTINGS, focusLocalBoard: true });
    h.view.reviewing = true;
    h.frame(100);
    expect(h.renderer.render).toHaveBeenCalledWith(expect.objectContaining({ focusLocal: true, review: true }));
  });

  it('forwards the graphics settings to every frame', () => {
    const h = harness();
    h.presentation.receive(createMatch(h.config).snapshot(), [], performance.now());
    h.frame(100);
    expect(h.renderer.render).toHaveBeenLastCalledWith(expect.objectContaining({
      backgroundPieces: true, backgroundCollisions: true, wellEffects: true,
    }));
    h.presentation.configure({
      ...DEFAULT_INPUT_SETTINGS, backgroundAnimation: false, backgroundCollisions: false, wellEffects: false,
    });
    h.frame(116);
    expect(h.renderer.render).toHaveBeenLastCalledWith(expect.objectContaining({
      backgroundPieces: false, backgroundCollisions: false, wellEffects: false,
    }));
  });

  it.each([
    { system: true, setting: 'system', reduced: true },
    { system: false, setting: 'system', reduced: false },
    { system: true, setting: 'off', reduced: false },
    { system: false, setting: 'on', reduced: true },
  ] as const)('reduces motion for $setting with the system preference $system', ({ system, setting, reduced }) => {
    window.matchMedia = vi.fn(() => ({ matches: system })) as unknown as typeof window.matchMedia;
    const h = harness();
    h.presentation.receive(createMatch(h.config).snapshot(), [], performance.now());
    h.frame(100);
    expect(h.renderer.render).toHaveBeenLastCalledWith(expect.objectContaining({ reducedMotion: system }));
    h.presentation.configure({ ...DEFAULT_INPUT_SETTINGS, reduceMotion: setting });
    h.frame(116);
    expect(h.renderer.render).toHaveBeenLastCalledWith(expect.objectContaining({ reducedMotion: reduced }));
  });

  it('ignores stale frame, snapshot and resize callbacks after disposal', () => {
    const old = harness();
    old.presentation.dispose();
    old.presentation.dispose();
    old.renderer.resize.mockClear();
    const next = harness();
    const scheduled = vi.mocked(requestAnimationFrame).mock.calls.length;
    old.presentation.receive(createMatch(old.config).snapshot(), [], performance.now());
    old.frame(100);
    old.resize();
    expect(old.renderer.render).not.toHaveBeenCalled();
    expect(old.renderer.resize).not.toHaveBeenCalled();
    expect(old.renderer.dispose).toHaveBeenCalledOnce();
    expect(requestAnimationFrame).toHaveBeenCalledTimes(scheduled);
    next.frame(100);
    expect(next.renderer.render).not.toHaveBeenCalled();
  });

  it('does not draw or re-arm a frame when playback disposes the session mid-frame', () => {
    const h = harness();
    h.presentation.receive(createMatch(h.config).snapshot(), [], performance.now());
    h.onFrame.mockImplementation(() => h.presentation.dispose());
    const scheduled = vi.mocked(requestAnimationFrame).mock.calls.length;
    h.frame(100);
    expect(h.renderer.render).not.toHaveBeenCalled();
    expect(requestAnimationFrame).toHaveBeenCalledTimes(scheduled);
  });
});

describe('streak heat', () => {
  type Snapshot = ReturnType<ReturnType<typeof createMatch>['snapshot']>;

  function streakHarness(
    config: MatchConfig = soloMatchConfig({ seed: 7, gameMode: 'marathon' }),
    { ownerId = 'p1' as PlayerId | null, source = 'local' as 'local' | 'online', settings = DEFAULT_INPUT_SETTINGS } = {},
  ) {
    const canvas = Object.assign(new EventTarget(), { getBoundingClientRect: () => ({ width: 800, height: 600 }) });
    const publishStreaks = vi.fn();
    const presentation = new MatchPresentation({
      canvas: canvas as unknown as HTMLCanvasElement, config, ownerId, allBoardsAudible: source === 'local', settings,
      source, snapshotIntervalMs: 50, onFrame: vi.fn(), view: () => ({ paused: false, identifying: [], reviewing: false }),
      publishStreaks,
    });
    presentations.add(presentation);
    const opening = createMatch(config).snapshot();
    const pieces = new Map<string, number>();
    let tick = 0;
    /** Plays `seconds` of snapshots, placing four pieces a second (and a line every third) on `hot` boards. */
    const play = (seconds: number, hot: readonly string[] = opening.boards.map((board) => board.boardId), cells?: Uint8Array) => {
      for (let step = 0; step < seconds * 20; step++) {
        tick += 3;
        const snapshot: Snapshot = {
          ...opening, tick, boards: opening.boards.map((board) => {
            const placed = (pieces.get(board.boardId) ?? 0) + (hot.includes(board.boardId) && tick % 15 === 0 ? 1 : 0);
            pieces.set(board.boardId, placed);
            return {
              ...board, tick, stats: { ...board.stats, piecesPlaced: placed, lines: Math.floor(placed / 3) },
              ...(cells ? { cells } : {}),
            };
          }),
        };
        presentation.receive(snapshot, [], tick * 16);
        frame(tick * 16);
      }
    };
    const frame = vi.mocked(requestAnimationFrame).mock.calls.at(-1)![0];
    /** One catch-up snapshot `ticks` later, as a reconnect delivers, with chain stats applied to every board. */
    const jump = (ticks: number, chains: { combo: number; backToBack: boolean }, placed = 0) => {
      tick += ticks;
      for (const board of opening.boards) pieces.set(board.boardId, (pieces.get(board.boardId) ?? 0) + placed);
      presentation.receive({
        ...opening, tick, boards: opening.boards.map((board) => ({
          ...board, tick, stats: { ...board.stats, ...chains, piecesPlaced: pieces.get(board.boardId) ?? 0 },
        })),
      }, [], tick * 16);
      frame(tick * 16);
    };
    const renderer = vi.mocked(createRenderer).mock.results.at(-1)!.value;
    const audio = vi.mocked(AudioEngine).mock.results.at(-1)!.value;
    const rendered = () => renderer.render.mock.calls.map(([frame]: [RenderFrame]) => frame) as RenderFrame[];
    return { presentation, publishStreaks, audio, rendered, play, jump, opening, frame: (time: number) => frame(time) };
  }

  it('raises a tier silently on reconnect catch-up, then celebrates live tier-ups again', () => {
    const h = streakHarness();
    h.play(1, []);
    h.jump(600, { combo: 6, backToBack: true }, 20);
    expect(h.publishStreaks.mock.calls.at(-1)![0].b1).toEqual({ tier: 1, rises: 0 });
    const fx = () => h.rendered().flatMap((frame) => frame.boards[0]!.fx.map((effect) => effect.kind));
    expect(fx()).not.toContain('streak');
    h.play(8);
    expect(fx()).toContain('streak');
    expect(h.publishStreaks.mock.calls.at(-1)![0].b1.rises).toBeGreaterThanOrEqual(1);
  });

  it('builds tiers, queues tier-up fireworks and quickens the build-up', () => {
    const h = streakHarness();
    h.play(8);
    const tiers = h.publishStreaks.mock.calls.map(([streaks]) => streaks.b1?.tier ?? 0);
    expect(Math.max(...tiers)).toBeGreaterThanOrEqual(2);
    expect(h.publishStreaks.mock.calls.at(-1)![0].b1.rises).toBeGreaterThanOrEqual(2);
    const fx = h.rendered().flatMap((frame) => frame.boards[0]!.fx.map((effect) => effect.kind));
    expect(fx).toContain('streak');
    expect(fx).toContain('pulse');
    const last = h.rendered().at(-1)!;
    expect(last.boards[0]!.heat).toBeGreaterThan(0.6);
    expect(last.backgroundHeat).toBe(last.boards[0]!.heat);
    const tempos = h.audio.setBuildUp.mock.calls.map(([bpm]: [number]) => bpm);
    expect(tempos[0]).toBeGreaterThanOrEqual(60);
    expect(tempos.at(-1)).toBeGreaterThan(tempos[0]);
  });

  it('forgets heat silently on a seek', () => {
    const h = streakHarness();
    h.play(8);
    h.presentation.seek(h.opening, 10_000);
    expect(h.publishStreaks).toHaveBeenLastCalledWith({});
    expect(h.audio.setBuildUp).toHaveBeenLastCalledWith(0, 0);
    h.frame(10_001);
    expect(h.rendered().at(-1)!.boards[0]!.heat).toBeUndefined();
    expect(h.rendered().at(-1)!.backgroundHeat).toBeUndefined();
  });

  it('hands over to the heartbeat while the stack is in danger, then resumes', () => {
    const h = streakHarness();
    h.play(8);
    expect(h.audio.setBuildUp.mock.calls.at(-1)![0]).toBeGreaterThan(60);
    const { width, visibleTop } = h.opening.boards[0]!.dimensions;
    const danger = new Uint8Array(h.opening.boards[0]!.cells.length);
    danger[(visibleTop + 1) * width] = 8;
    h.play(1, undefined, danger);
    expect(h.audio.setHeartbeat).toHaveBeenLastCalledWith(145, 0.8);
    expect(h.audio.setBuildUp).toHaveBeenLastCalledWith(0, 0);
    h.play(1);
    expect(h.audio.setHeartbeat).toHaveBeenLastCalledWith(0, 0);
    expect(h.audio.setBuildUp.mock.calls.at(-1)![0]).toBeGreaterThan(60);
  });

  it('cools a finished board and stops the build-up', () => {
    const h = streakHarness();
    h.play(8);
    h.presentation.receive({ ...h.opening, tick: 100_000, finished: true }, [], 20_000);
    expect(h.publishStreaks.mock.calls.at(-1)![0].b1.tier).toBe(0);
    expect(h.audio.setBuildUp).toHaveBeenLastCalledWith(0, 0);
  });

  it('turns everything off with the setting, live and from the start', () => {
    const h = streakHarness();
    h.play(8);
    h.presentation.configure({ ...DEFAULT_INPUT_SETTINGS, streakEffects: false });
    expect(h.publishStreaks).toHaveBeenLastCalledWith({});
    expect(h.audio.setBuildUp).toHaveBeenLastCalledWith(0, 0);
    const published = h.publishStreaks.mock.calls.length;
    h.play(8);
    expect(h.publishStreaks).toHaveBeenCalledTimes(published);
    expect(h.rendered().at(-1)!.boards[0]!.heat).toBeUndefined();

    const off = streakHarness(undefined, { settings: { ...DEFAULT_INPUT_SETTINGS, streakEffects: false } });
    off.play(8);
    expect(off.publishStreaks).not.toHaveBeenCalled();
    expect(off.audio.setBuildUp).not.toHaveBeenCalled();
    expect(off.rendered().every((frame) => frame.boards.every((board) => board.heat === undefined))).toBe(true);
  });

  it('heats CPU boards too, with the build-up following the hottest board locally', () => {
    const versus = versusMatchConfig({ seed: 7, gameMode: 'marathon', playerCount: 2 });
    const config: MatchConfig = {
      ...versus,
      boards: versus.boards.map((board) => ({
        ...board, players: board.players.map((player) => ({ ...player, bot: { difficulty: 'ace' as const } })),
      })),
    };
    const h = streakHarness(config, { ownerId: null });
    h.play(8, ['b2']);
    expect(h.rendered().at(-1)!.boards[1]!.heat).toBeGreaterThan(0.6);
    expect(h.rendered().at(-1)!.boards[0]!.heat ?? 0).toBeLessThan(0.15);
    expect(h.audio.setBuildUp.mock.calls.at(-1)![0]).toBeGreaterThan(60);
  });

  it('keeps the build-up on the owned board online while every board can glow', () => {
    const config = versusMatchConfig({ seed: 7, gameMode: 'marathon', playerCount: 2 });
    const h = streakHarness(config, { ownerId: 'p2', source: 'online' });
    h.play(8, ['b1']);
    expect(h.rendered().at(-1)!.boards[0]!.heat).toBeGreaterThan(0.6);
    expect(h.audio.setBuildUp).not.toHaveBeenCalled();
    h.play(8, ['b2']);
    expect(h.audio.setBuildUp.mock.calls.at(-1)![0]).toBeGreaterThan(60);
  });

  it('keeps full effects on the owned board online and quiets rivals to an outline and an alert', () => {
    const config = versusMatchConfig({ seed: 7, gameMode: 'marathon', playerCount: 2 });
    const h = streakHarness(config, { ownerId: 'p2', source: 'online' });
    h.play(8, ['b1']);
    const last = h.rendered().at(-1)!;
    expect(last.boards[0]!.heat).toBeGreaterThan(0.6);
    expect(last.boards[0]!.subtleHeat).toBe(true);
    expect(last.boards[1]!.subtleHeat).toBeUndefined();
    expect(last.backgroundHeat ?? 0).toBeLessThan(0.15);
    const rivalFx = h.rendered().flatMap((frame) => frame.boards[0]!.fx.map((effect) => effect.kind));
    expect(rivalFx).not.toContain('streak');
    expect(rivalFx).not.toContain('pulse');
    const rival = h.publishStreaks.mock.calls.at(-1)![0].b1;
    expect(rival).toMatchObject({ rival: true, alert: true });
    expect(rival.rises).toBeGreaterThanOrEqual(2);
    expect(h.publishStreaks.mock.calls.at(-1)![0].b2.rival).toBeUndefined();

    h.play(8, ['b2']);
    const own = h.rendered().at(-1)!;
    expect(own.backgroundHeat).toBe(own.boards[1]!.heat);
    expect(h.rendered().flatMap((frame) => frame.boards[1]!.fx.map((effect) => effect.kind))).toContain('streak');
  });

  it('shows every board in full for online watchers and does not alert on catch-up', () => {
    const config = versusMatchConfig({ seed: 7, gameMode: 'marathon', playerCount: 2 });
    const watcher = streakHarness(config, { ownerId: null, source: 'online' });
    watcher.play(8, ['b1']);
    expect(watcher.rendered().every((frame) => frame.boards.every((board) => board.subtleHeat === undefined))).toBe(true);
    expect(watcher.publishStreaks.mock.calls.at(-1)![0].b1.rival).toBeUndefined();

    const player = streakHarness(config, { ownerId: 'p2', source: 'online' });
    player.play(1, []);
    player.jump(600, { combo: 6, backToBack: true }, 20);
    expect(player.publishStreaks.mock.calls.at(-1)![0].b1).toEqual({ tier: 1, rises: 0, rival: true });
  });

  it('never re-alerts a cooled rival that a reconnect catch-up warms again', () => {
    const config = versusMatchConfig({ seed: 7, gameMode: 'marathon', playerCount: 2 });
    const h = streakHarness(config, { ownerId: 'p2', source: 'online' });
    h.play(8, ['b1']);
    expect(h.publishStreaks.mock.calls.at(-1)![0].b1).toMatchObject({ alert: true });
    h.play(10, []);
    expect(h.publishStreaks.mock.calls.at(-1)![0].b1).toMatchObject({ tier: 0 });
    expect(h.publishStreaks.mock.calls.at(-1)![0].b1.alert).toBeUndefined();
    h.jump(600, { combo: 6, backToBack: true }, 20);
    const warmed = h.publishStreaks.mock.calls.at(-1)![0].b1;
    expect(warmed.tier).toBeGreaterThan(0);
    expect(warmed.alert).toBeUndefined();
  });
});

describe('Daily race', () => {
  const config = soloMatchConfig({ seed: 7, gameMode: 'marathon' });
  const row = { playerCount: 1, country: 'XX', lines: 0, level: 1, elapsedTicks: 60, piecesPlaced: 1, createdAt: 0, controlType: 'keyboard' as const };
  const rival = (name: string, score: number, isMine = false) => ({ ...row, name, score, rank: 0, isMine });
  const standings = { entries: [rival('Alpha', 300), rival('Bravo', 200), rival('Charlie', 100)], own: [rival('Me', 150, true)] };

  function raceHarness(settings = DEFAULT_INPUT_SETTINGS) {
    const canvas = Object.assign(new EventTarget(), { getBoundingClientRect: () => ({ width: 800, height: 600 }) });
    const publishRace = vi.fn();
    const publishRaceChip = vi.fn();
    const presentation = new MatchPresentation({
      canvas: canvas as unknown as HTMLCanvasElement, config, ownerId: 'p1', allBoardsAudible: true, settings,
      source: 'local', snapshotIntervalMs: 16, onFrame: vi.fn(), view: () => ({ paused: false, identifying: [], reviewing: false }),
      publishRace, publishRaceChip,
    });
    presentations.add(presentation);
    const opening = createMatch(config).snapshot();
    const frame = vi.mocked(requestAnimationFrame).mock.calls.at(-1)![0];
    const renderer = vi.mocked(createRenderer).mock.results.at(-1)!.value;
    const audio = vi.mocked(AudioEngine).mock.results.at(-1)!.value;
    let tick = 0;
    const score = (value: number, time: number) => {
      tick++;
      presentation.receive({ ...opening, tick, boards: opening.boards.map((board) => ({
        ...board, tick, stats: { ...board.stats, score: value },
      })) }, [], time);
    };
    const rendered = () => renderer.render.mock.calls.map(([drawn]: [RenderFrame]) => drawn) as RenderFrame[];
    return { presentation, publishRace, publishRaceChip, audio, score, frame, rendered };
  }

  it('sounds, announces and draws each pass once, with its own cue for the player\'s best below the top rows', () => {
    const h = raceHarness();
    h.score(0, 0);
    h.presentation.setRace(standings);
    expect(h.publishRaceChip).toHaveBeenLastCalledWith({ rank: '#4', next: 'Charlie', gap: '+101' });
    h.score(250, 1000);
    expect(h.audio.play).toHaveBeenCalledExactlyOnceWith('personalBest');
    expect(h.publishRace).toHaveBeenLastCalledWith('Passed 3 players. Now #2.');
    h.frame(1001);
    h.frame(1002);
    expect(h.rendered().map((drawn) => drawn.race?.passed.map((pass) => pass.name))).toEqual([
      ['Bravo', 'Your best', 'Charlie'], [],
    ]);
    h.score(301, 2000);
    expect(h.audio.play.mock.calls).toEqual([['personalBest'], ['overtake']]);
    expect(h.publishRaceChip).toHaveBeenLastCalledWith({ rank: '#1', next: null, gap: null });
  });

  it('never announces rivals already behind when standings arrive late, and stays silent while hidden', () => {
    const h = raceHarness();
    h.score(250, 0);
    h.presentation.setRace(standings);
    expect(h.publishRaceChip).toHaveBeenLastCalledWith({ rank: '#2', next: 'Alpha', gap: '+51' });
    h.presentation.setRace({ ...standings, entries: [...standings.entries, rival('Late', 120)] });
    visibility.hidden = true;
    h.score(301, 1000);
    expect(h.audio.play).not.toHaveBeenCalled();
    expect(h.publishRace).not.toHaveBeenCalled();
    expect(h.publishRaceChip).toHaveBeenLastCalledWith({ rank: '#1', next: null, gap: null });
  });

  it('holds gap-only chip changes to the HUD cadence but shows a new rival at once', () => {
    const h = raceHarness();
    h.score(0, 0);
    h.presentation.setRace(standings);
    h.publishRaceChip.mockClear();
    // A whole millisecond: with a fractional base, (base + 100) - base can round just below the 100ms cadence.
    const base = Math.ceil(performance.now()) + 1000;
    h.score(10, base);
    h.score(20, base + 16);
    h.score(30, base + 32);
    expect(h.publishRaceChip.mock.calls).toEqual([[{ rank: '#4', next: 'Charlie', gap: '+91' }]]);
    h.frame(base + 50);
    expect(h.publishRaceChip).toHaveBeenCalledTimes(1);
    h.frame(base + 100);
    expect(h.publishRaceChip).toHaveBeenLastCalledWith({ rank: '#4', next: 'Charlie', gap: '+71' });
    h.score(101, base + 110);
    expect(h.publishRaceChip).toHaveBeenLastCalledWith({ rank: '#3', next: 'Your best', gap: '+50' });
  });

  it('ends the race when the setting turns off', () => {
    const h = raceHarness();
    h.presentation.setRace(standings);
    h.presentation.configure({ ...DEFAULT_INPUT_SETTINGS, leaderboardRace: false });
    expect(h.publishRaceChip).toHaveBeenLastCalledWith(null);
    expect(h.publishRace).toHaveBeenLastCalledWith(null);
    h.score(400, 100);
    h.frame(101);
    expect(h.audio.play).not.toHaveBeenCalled();
    expect(h.rendered().at(-1)?.race).toBeUndefined();
  });
});
