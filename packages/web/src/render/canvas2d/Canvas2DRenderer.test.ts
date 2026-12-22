import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMatch, localMatchConfig, soloMatchConfig } from '@neonfall/core/game';
import { describeRendererContract } from '../__tests__/rendererContract';
import { computeMatchLayout } from '../layout';
import type { RenderFrame } from '../Renderer';
import { NEON_THEME } from '../theme';
import { BackgroundView } from './background';
import { BoardView } from './BoardView';
import { Celebration } from './celebration';
import { EffectState } from './effects';
import { Canvas2DRenderer } from './Canvas2DRenderer';
import { fxFromEvents, type FxEvent } from '../fx';
import type { CosmicWarning } from '@neonfall/core/engine/cosmic';

/**
 * A recursive no-op stand-in for a 2D context. It lets the real drawing code run
 * end to end in Node, which is what catches crashes; pixel output is verified by eye.
 */
function createContextStub(overrides: Partial<CanvasRenderingContext2D> = {}): CanvasRenderingContext2D {
  const stub: unknown = new Proxy(function noop() {}, {
    get: (_target, property) => property in overrides ? Reflect.get(overrides, property)
      : property === Symbol.toPrimitive ? () => 0 : stub,
    set: () => true,
    apply: () => stub,
  });
  return stub as CanvasRenderingContext2D;
}

const context = createContextStub();

function createFakeCanvas(drawingContext = context): HTMLCanvasElement {
  return { width: 0, height: 0, getContext: () => drawingContext } as unknown as HTMLCanvasElement;
}

const globals = globalThis as unknown as { document?: unknown };
let originalDocument: unknown;

beforeAll(() => {
  originalDocument = globals.document;
  globals.document = { createElement: () => createFakeCanvas() };
});

afterAll(() => {
  globals.document = originalDocument;
});

describeRendererContract('Canvas2DRenderer', {
  create: () => new Canvas2DRenderer(),
  createSurface: createFakeCanvas,
});

describe('localized completion labels', () => {
  it('uses supplied text without rebuilding boards and still hides it during review', () => {
    const text = vi.fn();
    const renderer = new Canvas2DRenderer();
    const snapshot = createMatch(soloMatchConfig({ gameMode: 'ultra', seed: 1 })).snapshot().boards[0];
    const frame: RenderFrame = {
      boards: [{ snapshot: { ...snapshot, status: 'gameOver', endReason: 'timeUp' }, fx: [], rank: null }],
      alpha: 0, delta: 0, reducedMotion: true, backgroundPieces: true, backgroundCollisions: true, wellEffects: true, focusLocal: false, attackMode: false,
      review: false, localPlayerId: null, identifying: [], labels: { knockout: 'KO', done: '完了' },
    };
    renderer.init(createFakeCanvas(createContextStub({ fillText: text })), { theme: NEON_THEME });
    renderer.resize(320, 700, 1);
    try {
      renderer.render(frame);
      expect(text.mock.calls.some(([label]) => label === '完了')).toBe(true);
      const configure = vi.spyOn(BoardView.prototype, 'configure');
      text.mockClear();
      renderer.render({ ...frame, labels: { knockout: 'KO', done: 'ГОТОВО' } });
      expect(text.mock.calls.some(([label]) => label === 'ГОТОВО')).toBe(true);
      expect(configure).not.toHaveBeenCalled();
      configure.mockRestore();
      text.mockClear();
      renderer.render({ ...frame, review: true });
      expect(text.mock.calls.some(([label]) => label === '完了')).toBe(false);
    } finally { renderer.dispose(); }
  });
});

describe('piece presence', () => {
  it.each([
    { matchMode: 'solo', playerId: 'p1', seatFonts: 0 },
    { matchMode: 'versus', playerId: 'p2', seatFonts: 0 },
    { matchMode: 'teamWar', playerId: 'p3', seatFonts: 1 },
  ] as const)('skips badge font setup on connected single-pilot and reduced-chrome wells in $matchMode', ({ matchMode, playerId, seatFonts }) => {
    const match = createMatch(localMatchConfig({ matchMode, gameMode: 'marathon', seed: 7,
      playerCount: matchMode === 'solo' ? 1 : matchMode === 'teamWar' ? 4 : 2 }));
    match.advance();
    const font = vi.fn();
    const output = new Proxy(createContextStub({ measureText: () => ({ width: 12 }) as TextMetrics }), {
      set(target, property, value) {
        if (property === 'font') font(value);
        return Reflect.set(target, property, value);
      },
    });
    const renderer = new Canvas2DRenderer();
    try {
      renderer.init(createFakeCanvas(output), { theme: NEON_THEME });
      renderer.resize(390, 844, 2);
      const render = () => {
        font.mockClear();
        renderer.render({
          boards: match.snapshot().boards.map(snapshot => ({ snapshot, fx: [], rank: null })),
          alpha: 1, delta: 0, reducedMotion: true, backgroundPieces: true, backgroundCollisions: true, wellEffects: true, localPlayerId: 'p1',
          focusLocal: true, identifying: [], attackMode: false, review: false,
        });
      };
      render();
      expect(font).toHaveBeenCalledTimes(seatFonts);
      match.setConnected(playerId, false);
      render();
      expect(font).toHaveBeenCalledTimes(seatFonts + 1);
      match.setConnected(playerId, true);
      render();
      expect(font).toHaveBeenCalledTimes(seatFonts);
    } finally { renderer.dispose(); }
  });

  it.each(['solo', 'coop', 'versus', 'versusWar', 'teamWar'] as const)(
    'marks only absent live pieces without a whole-pit warning in %s', (matchMode) => {
      const config = localMatchConfig({ matchMode, gameMode: 'marathon', seed: 7,
        playerCount: matchMode === 'solo' ? 1 : matchMode === 'teamWar' ? 4 : 2 });
      const match = createMatch(config);
      match.advance();
      match.setConnected('p1', false);
      const text = vi.fn();
      const arc = vi.fn();
      const output = createContextStub({ fillText: text, arc, measureText: () => ({ width: 12 }) as TextMetrics });
      const renderer = new Canvas2DRenderer();
      const surface = createFakeCanvas(output);
      try {
        renderer.init(surface, { theme: NEON_THEME });
        renderer.resize(390, 844, 2);
        const render = () => {
          text.mockClear();
          arc.mockClear();
          renderer.render({
            boards: match.snapshot().boards.map(snapshot => ({ snapshot, fx: [], rank: null })),
            alpha: 1, delta: 0, reducedMotion: true, backgroundPieces: true, backgroundCollisions: true, wellEffects: true, localPlayerId: 'p2',
            focusLocal: true, identifying: [], attackMode: false, review: false,
          });
        };
        render();
        expect(text.mock.calls.some(([value]) => value === 'DISCONNECTED')).toBe(false);
        expect(arc.mock.calls.filter(([, , radius]) => radius === 0.72)).toHaveLength(1);
        match.setConnected('p1', true);
        render();
        expect(arc.mock.calls.filter(([, , radius]) => radius === 0.72)).toHaveLength(0);
      } finally {
        renderer.dispose();
      }
    },
  );

  it('uses pilot IDs and keeps rotated edge markers inside the well, omitting invisible pieces', () => {
    const match = createMatch(localMatchConfig({ matchMode: 'coop', gameMode: 'marathon', seed: 7,
      playerCount: 2, playerOrder: [1, 0] }));
    match.advance();
    match.setConnected('p2', false);
    const snapshot = match.snapshot().boards[0];
    const board = { ...snapshot, players: [...snapshot.players].reverse(), pilots: snapshot.pilots.map((pilot) => ({ ...pilot })) };
    const absent = board.pilots.find((pilot) => pilot.playerId === 'p2')!;
    const active = absent.active!;
    const well = computeMatchLayout(844, 390, [{ dimensions: board.dimensions, pilotCount: 2 }], 2).boards[0].well;
    let chip: number[] = [];
    const markers: number[][] = [];
    const text = vi.fn();
    const output = createContextStub({
      fillRect: (...bounds) => { chip = bounds; },
      fillText: text,
      measureText: () => ({ width: 12 }) as TextMetrics,
      arc: (_x, _y, radius) => { if (radius === 0.72) markers.push(chip); },
    });
    const renderer = new Canvas2DRenderer();
    try {
      renderer.init(createFakeCanvas(output), { theme: NEON_THEME });
      renderer.resize(844, 390, 2);
      const render = () => {
        markers.length = 0;
        text.mockClear();
        renderer.render({ boards: [{ snapshot: board, fx: [], rank: null }],
          alpha: 1, delta: 0, reducedMotion: true, backgroundPieces: true, backgroundCollisions: true, wellEffects: true, localPlayerId: 'p1',
          focusLocal: false, identifying: [], attackMode: false, review: false });
      };
      render();
      expect(text.mock.calls.map(([label]) => label)).toEqual(['P2', 'P1']);
      expect(markers).toHaveLength(1);
      expect(markers[0][0]).toBeLessThan(well.x + well.width / 2);
      for (const rotation of [0, 1, 2, 3] as const) {
        for (const x of [0, board.dimensions.width - 4]) {
          for (const y of [board.dimensions.visibleTop - 1, board.dimensions.height - 3]) {
            absent.active = { ...active, x, y, rotation };
            render();
            expect(markers).toHaveLength(1);
            const [left, top, width, height] = markers[0];
            expect(left).toBeGreaterThanOrEqual(well.x);
            expect(top).toBeGreaterThanOrEqual(well.y);
            expect(left + width).toBeLessThanOrEqual(well.x + well.width);
            expect(top + height).toBeLessThanOrEqual(well.y + well.height);
          }
        }
      }
      for (const next of [null, { ...active, y: -10 }, { ...active, y: board.dimensions.height + 1 }]) {
        absent.active = next;
        render();
        expect(markers).toHaveLength(0);
      }
    } finally { renderer.dispose(); }
  });
});

describe('background integration', () => {
  function frame(): RenderFrame {
    const snapshot = createMatch(soloMatchConfig({ gameMode: 'marathon', seed: 1 })).snapshot();
    return {
      boards: snapshot.boards.map(board => ({ snapshot: board, fx: [], rank: null })),
      alpha: 0, delta: 1 / 60, reducedMotion: false, backgroundPieces: true, backgroundCollisions: true, wellEffects: true,
      localPlayerId: 'p1', focusLocal: false, identifying: [], attackMode: false, review: false,
    };
  }

  it('renders Cosmic warnings over the original animated background without rebuilding resources', () => {
    const renderer = new Canvas2DRenderer();
    const rectangles = vi.fn();
    renderer.init(createFakeCanvas(createContextStub({ strokeRect: rectangles })), { theme: NEON_THEME });
    renderer.resize(390, 844, 2);
    const current = frame();
    const shot: CosmicWarning = { id: 1, kind: 'splash', cells: [{ x: 4, y: 28 }], fromLeft: true, warningTick: 900, impactTick: 945 };
    const snapshot = { ...current.boards[0].snapshot, tick: 920, cosmicWarning: shot };
    const cosmic: RenderFrame = { ...current, boards: [{ snapshot, fx: [], rank: null }] };
    try {
      renderer.render(cosmic);
      const configure = vi.spyOn(BoardView.prototype, 'configure');
      const configureBackground = vi.spyOn(BackgroundView.prototype, 'configure');
      const background = vi.spyOn(BackgroundView.prototype, 'render');
      rectangles.mockClear();
      renderer.render({ ...cosmic, reducedMotion: true });
      expect(rectangles).toHaveBeenCalled();
      expect(configure).not.toHaveBeenCalled();
      expect(configureBackground).not.toHaveBeenCalled();
      expect(background.mock.calls[0][1]).toBeCloseTo(2 / 60);
      expect(background.mock.calls[0][2]).toBe(true);
      renderer.render({ ...cosmic, discontinuity: true });
      expect(configure).not.toHaveBeenCalled();
      expect(configureBackground).not.toHaveBeenCalled();
      expect(background.mock.calls[1][1]).toBeCloseTo(3 / 60);
      expect(background.mock.calls[1][2]).toBe(false);
      expect(snapshot.cosmicWarning).toEqual(shot);
    } finally { renderer.dispose(); vi.restoreAllMocks(); }
  });

  it('bounds Cosmic impact effects, suppresses reduced-motion particles and clears effects on seeks', () => {
    const effects = new EffectState();
    const shot: CosmicWarning = { id: 1, kind: 'laser', cells: [{ x: 4, y: 28 }], fromLeft: false, warningTick: 900, impactTick: 945 };
    expect(fxFromEvents([{ kind: 'cosmicWarning', playerId: null, shot }])).toEqual([]);
    const fx = fxFromEvents([{ kind: 'cosmicImpact', playerId: null, shot, cells: shot.cells }]);
    effects.ingest(Array.from({ length: 200 }, () => fx[0]), () => '#ffffff', true);
    expect(effects.cosmicImpacts).toHaveLength(4);
    expect(effects.particles).toHaveLength(0);
    for (let tick = 0; tick < 6; tick++) effects.update(0.05);
    expect(effects.cosmicImpacts).toHaveLength(0);
    effects.ingest(fx, () => '#ffffff', false);
    expect(effects.particles.length).toBeGreaterThan(0);
    effects.reset();
    expect(effects.cosmicImpacts).toHaveLength(0);
    expect(effects.particles).toHaveLength(0);
  });

  it('preserves canvas buffers and baked sprites when the effective size has not changed', () => {
    const configureBackground = vi.spyOn(BackgroundView.prototype, 'configure');
    const configureBoard = vi.spyOn(BoardView.prototype, 'configure');
    const sizeWrites = vi.fn();
    const surface = new Proxy(createFakeCanvas(), {
      set(target, property, value) {
        if (property === 'width' || property === 'height') sizeWrites(property, value);
        return Reflect.set(target, property, value);
      },
    });
    const renderer = new Canvas2DRenderer();
    try {
      renderer.init(surface, { theme: NEON_THEME });
      renderer.resize(390, 844, 3);
      renderer.render(frame());
      configureBackground.mockClear();
      configureBoard.mockClear();
      sizeWrites.mockClear();
      for (const scale of [2, 3, 4]) renderer.resize(390.9, 844.9, scale);
      renderer.render(frame());
      expect(sizeWrites).not.toHaveBeenCalled();
      expect(configureBackground).not.toHaveBeenCalled();
      expect(configureBoard).not.toHaveBeenCalled();
      renderer.resize(390, 844, 1.25);
      expect(surface.width).toBe(487);
      expect(surface.height).toBe(1055);
      expect(sizeWrites).toHaveBeenCalledTimes(2);
      expect(configureBoard).toHaveBeenCalledExactlyOnceWith(expect.anything(), NEON_THEME, 1.25);
      renderer.resize(844, 390, 1.25);
      expect(surface.width).toBe(1055);
      expect(surface.height).toBe(487);
      expect(sizeWrites).toHaveBeenCalledTimes(4);
      expect(configureBoard).toHaveBeenCalledTimes(2);
      expect(configureBackground).toHaveBeenLastCalledWith(844, 390, NEON_THEME);
    } finally {
      renderer.dispose();
      vi.restoreAllMocks();
    }
  });

  it('clears board effects on a replay discontinuity without rebuilding canvas resources', () => {
    const reset = vi.spyOn(EffectState.prototype, 'reset');
    const configure = vi.spyOn(BoardView.prototype, 'configure');
    const renderer = new Canvas2DRenderer();
    try {
      renderer.init(createFakeCanvas(), { theme: NEON_THEME });
      renderer.resize(390, 844, 2);
      const current = frame();
      renderer.render(current);
      reset.mockClear();
      configure.mockClear();
      renderer.render({ ...current, discontinuity: true });
      expect(reset).toHaveBeenCalledOnce();
      expect(configure).not.toHaveBeenCalled();
      renderer.render(current);
      expect(reset).toHaveBeenCalledOnce();
    } finally {
      renderer.dispose();
      vi.restoreAllMocks();
    }
  });

  it('shares one background across frames and board focus changes and forwards reduced motion', () => {
    const configure = vi.spyOn(BackgroundView.prototype, 'configure');
    const render = vi.spyOn(BackgroundView.prototype, 'render');
    const renderer = new Canvas2DRenderer();
    try {
      renderer.init(createFakeCanvas(), { theme: NEON_THEME });
      renderer.resize(390, 844, 3);
      configure.mockClear();
      const current = frame();
      renderer.render(current);
      renderer.render({ ...current, focusLocal: true, reducedMotion: true });
      expect(configure).not.toHaveBeenCalled();
      expect(render).toHaveBeenCalledTimes(2);
      expect(render.mock.calls[1]![2]).toBe(true);
      expect(render.mock.calls[1]![3]).toHaveLength(1);
      expect(render.mock.instances[0]).toBe(render.mock.instances[1]);
      renderer.render({ ...current, backgroundPieces: false });
      expect(render.mock.calls[2]![4]).toBe(false);
      expect(configure).not.toHaveBeenCalled();
    } finally {
      renderer.dispose();
      vi.restoreAllMocks();
    }
  });

  it('drops cosmetic well effects but keeps a still Cosmic warning when well effects are off', () => {
    const ingest = vi.spyOn(EffectState.prototype, 'ingest');
    const shake = vi.spyOn(EffectState.prototype, 'shakeOffset');
    const strokes = vi.fn();
    const lines = vi.fn();
    const renderer = new Canvas2DRenderer();
    try {
      renderer.init(createFakeCanvas(createContextStub({ strokeRect: strokes, lineTo: lines })), { theme: NEON_THEME });
      renderer.resize(390, 844, 2);
      const current = frame();
      const shot: CosmicWarning = { id: 1, kind: 'splash', cells: [{ x: 4, y: 28 }], fromLeft: true, warningTick: 900, impactTick: 945 };
      const snapshot = { ...current.boards[0].snapshot, tick: 920, cosmicWarning: shot };
      const fx: FxEvent[] = [
        { kind: 'cosmicImpact', shot, cells: shot.cells },
        { kind: 'shake', magnitude: 6, durationTicks: 14 },
        { kind: 'lineFlash', rows: [30], intensity: 1 },
      ];
      const still: RenderFrame = { ...current, wellEffects: false, boards: [{ snapshot, fx, rank: null }] };
      renderer.render(still);
      expect(ingest).not.toHaveBeenCalled();
      expect(shake).not.toHaveBeenCalled();
      expect(strokes).toHaveBeenCalled();
      lines.mockClear();
      renderer.render({ ...still, boards: [{ snapshot, fx: [], rank: null }] });
      const stillLines = lines.mock.calls.length;
      lines.mockClear();
      renderer.render({ ...still, wellEffects: true, boards: [{ snapshot, fx: [], rank: null }] });
      expect(lines.mock.calls.length).toBeGreaterThan(stillLines);
      expect(ingest).toHaveBeenCalledOnce();
    } finally {
      renderer.dispose();
      vi.restoreAllMocks();
    }
  });

  it('honors resize before init and rebuilds after disposal or reinitialization', () => {
    const configure = vi.spyOn(BackgroundView.prototype, 'configure');
    const render = vi.spyOn(BackgroundView.prototype, 'render');
    const renderer = new Canvas2DRenderer();
    try {
      renderer.resize(844, 390, 3);
      expect(configure).not.toHaveBeenCalled();
      for (let cycle = 0; cycle < 3; cycle++) {
        const surface = createFakeCanvas();
        renderer.init(surface, { theme: NEON_THEME });
        expect(surface.width).toBe(1688);
        expect(surface.height).toBe(780);
        renderer.render(frame());
        if (cycle === 0) renderer.dispose();
      }
      expect(configure).toHaveBeenCalledTimes(3);
      expect(render).toHaveBeenCalledTimes(3);
      expect(configure).toHaveBeenLastCalledWith(844, 390, NEON_THEME);
    } finally {
      renderer.dispose();
      vi.restoreAllMocks();
    }
  });
});

describe('streak heat', () => {
  function frame(heat?: number, fx: FxEvent[] = []): RenderFrame {
    const snapshot = createMatch(soloMatchConfig({ gameMode: 'marathon', seed: 1 })).snapshot();
    return {
      boards: snapshot.boards.map(board => ({ snapshot: board, fx, rank: null, ...(heat === undefined ? {} : { heat }) })),
      alpha: 0, delta: 1 / 60, reducedMotion: false, backgroundPieces: true, backgroundCollisions: true, wellEffects: true,
      localPlayerId: 'p1', focusLocal: false, identifying: [], attackMode: false, review: false,
      ...(heat === undefined ? {} : { backgroundHeat: heat }),
    };
  }

  function strokesFor(render: (renderer: Canvas2DRenderer) => void): number {
    const strokes = vi.fn();
    const renderer = new Canvas2DRenderer();
    try {
      renderer.init(createFakeCanvas(createContextStub({ strokeRect: strokes })), { theme: NEON_THEME });
      renderer.resize(390, 844, 2);
      render(renderer);
      return strokes.mock.calls.length;
    } finally { renderer.dispose(); }
  }

  it('glows the well only while hot and with well effects on, never rebuilding the board', () => {
    const cold = strokesFor((renderer) => renderer.render(frame()));
    expect(strokesFor((renderer) => renderer.render(frame(0.1)))).toBe(cold);
    expect(strokesFor((renderer) => renderer.render(frame(0.7)))).toBe(cold + 5);
    expect(strokesFor((renderer) => renderer.render({ ...frame(0.7), wellEffects: false }))).toBe(cold);
    const configure = vi.spyOn(BoardView.prototype, 'configure');
    strokesFor((renderer) => {
      renderer.render(frame());
      configure.mockClear();
      renderer.render(frame(0.9));
      renderer.render(frame(0.3));
    });
    expect(configure).not.toHaveBeenCalled();
    configure.mockRestore();
  });

  it('forwards background heat and skips fireworks for reduced motion or still wells', () => {
    const background = vi.spyOn(BackgroundView.prototype, 'render');
    const update = vi.spyOn(Celebration.prototype, 'update');
    const reset = vi.spyOn(Celebration.prototype, 'reset');
    const rise: FxEvent[] = [{ kind: 'streak', tier: 2 }];
    try {
      strokesFor((renderer) => {
        renderer.render(frame(0.7, rise));
        expect(background.mock.calls.at(-1)![6]).toBe(0.7);
        expect(update).toHaveBeenCalledOnce();
        reset.mockClear();
        renderer.render({ ...frame(0.7, rise), reducedMotion: true });
        renderer.render({ ...frame(0.7, rise), wellEffects: false });
        renderer.render({ ...frame(0.7, rise), discontinuity: true });
        expect(update).toHaveBeenCalledOnce();
        expect(reset).toHaveBeenCalledTimes(3);
      });
    } finally { vi.restoreAllMocks(); }
  });

  it('draws every glow before any well, clipped out of all wells, so a hot board never covers a neighbour', () => {
    const calls: string[] = [];
    const clip = vi.fn((rule?: unknown) => { calls.push(`clip:${String(rule)}`); });
    const glow = vi.spyOn(BoardView.prototype, 'drawGlow').mockImplementation(function () { calls.push('glow'); });
    const render = vi.spyOn(BoardView.prototype, 'render').mockImplementation(function () { calls.push('render'); });
    const snapshot = createMatch(localMatchConfig({ matchMode: 'versus', gameMode: 'marathon', seed: 1, playerCount: 2 })).snapshot();
    const renderer = new Canvas2DRenderer();
    try {
      renderer.init(createFakeCanvas(createContextStub({ clip })), { theme: NEON_THEME });
      renderer.resize(390, 900, 1);
      const hot: RenderFrame = {
        ...frame(), boards: snapshot.boards.map((board, index) => ({ snapshot: board, fx: [], rank: null, ...(index === 1 ? { heat: 0.9 } : {}) })),
      };
      renderer.render(hot);
      expect(calls.filter((call) => call !== 'clip:undefined')).toEqual(['clip:evenodd', 'clip:evenodd', 'glow', 'glow', 'render', 'render']);
      calls.length = 0;
      renderer.render({ ...hot, boards: hot.boards.map((board) => ({ ...board, heat: 0 })) });
      expect(calls.filter((call) => call === 'glow')).toEqual([]);
    } finally {
      renderer.dispose();
      glow.mockRestore();
      render.mockRestore();
    }
  });

  it('halves the particle budget for five or more boards or a narrow screen', () => {
    const budgets = (width: number, players: number) => {
      const renderer = new Canvas2DRenderer();
      const config = players === 1
        ? soloMatchConfig({ gameMode: 'marathon', seed: 1 })
        : localMatchConfig({ matchMode: 'versus', gameMode: 'marathon', seed: 1, playerCount: players });
      const snapshot = createMatch(config).snapshot();
      try {
        renderer.init(createFakeCanvas(), { theme: NEON_THEME });
        renderer.resize(width, 900, 1);
        renderer.render({ ...frame(), boards: snapshot.boards.map(board => ({ snapshot: board, fx: [], rank: null })) });
        const internals = renderer as unknown as { celebration: Celebration; views: BoardView[] };
        return [internals.celebration.budget, ...new Set(internals.views.map((view) => view.effectBudget))];
      } finally { renderer.dispose(); }
    };
    expect(budgets(1440, 1)).toEqual([1, 1]);
    expect(budgets(390, 1)).toEqual([0.5, 0.5]);
    expect(budgets(1440, 4)).toEqual([1, 1]);
    expect(budgets(1440, 5)).toEqual([0.5, 0.5]);
  });

  it('trims effects and render resolution once streak frames keep missing 60 Hz, and only for this match', () => {
    const snapshot = createMatch(soloMatchConfig({ gameMode: 'marathon', seed: 1 })).snapshot();
    const renderer = new Canvas2DRenderer();
    const internals = renderer as unknown as { celebration: Celebration; views: BoardView[]; background: BackgroundView };
    const canvas = createFakeCanvas();
    const levels = () => [internals.celebration.budget, internals.views[0]!.effectBudget,
      internals.views[0]!.glowLayers, internals.background.haloLayers, canvas.width];
    try {
      renderer.init(canvas, { theme: NEON_THEME });
      renderer.resize(1440, 900, 1.25);
      const play = (frames: number, delta: number, heat = 0.7) => {
        for (let index = 0; index < frames; index++) {
          renderer.render({
            ...frame(), delta, boards: snapshot.boards.map(board => ({ snapshot: board, fx: [], rank: null, ...(heat ? { heat } : {}) })),
          });
        }
      };
      play(600, 1 / 30, 0);
      expect(levels()).toEqual([1, 1, 4, 3, 1800]);
      play(200, 1 / 60);
      expect(levels()).toEqual([1, 1, 4, 3, 1800]);
      play(30, 1 / 30);
      expect(levels()).toEqual([0.75, 0.75, 3, 2, 1620]);
      expect(internals.views[0]!['effects'].particleBudget).toBe(0.75);
      play(600, 1 / 30);
      expect(levels()).toEqual([0.25, 0.25, 2, 1, 1440]);
      expect(internals.views[0]!['effects'].particleBudget).toBe(0.25);
      expect(internals.views[0]!['splitPulse']).toBe(false);
      expect(internals.background['tint']).toBe(false);
      play(600, 1 / 60);
      expect(levels()).toEqual([0.25, 0.25, 2, 1, 1440]);
      renderer.resize(1440, 900, 1.25);
      expect(canvas.width).toBe(1440);
      renderer.init(canvas, { theme: NEON_THEME });
      play(1, 1 / 60);
      expect(levels()).toEqual([1, 1, 4, 3, 1800]);

      renderer.init(canvas, { theme: NEON_THEME, effectQuality: 0.5 });
      play(100, 1 / 60);
      expect(levels()).toEqual([0.5, 0.5, 2, 2, 1440]);
      expect(renderer.effectReport()).toEqual({ start: 0.5, quality: 0.5, judgedFrames: 10, smooth: true });
    } finally { renderer.dispose(); }
  });

  it('judges the raw frame interval, so long gaps are skipped even though animation deltas are capped', () => {
    const snapshot = createMatch(soloMatchConfig({ gameMode: 'marathon', seed: 1 })).snapshot();
    const renderer = new Canvas2DRenderer();
    try {
      renderer.init(createFakeCanvas(), { theme: NEON_THEME });
      renderer.resize(1440, 900, 1);
      for (let index = 0; index < 400; index++) {
        renderer.render({
          ...frame(), delta: 0.1, frameInterval: index % 2 === 0 ? 2 : 1 / 60,
          boards: snapshot.boards.map(board => ({ snapshot: board, fx: [], rank: null, heat: 0.7 })),
        });
      }
      expect(renderer.effectReport()).toEqual({ start: 1, quality: 1, judgedFrames: 110, smooth: true });
    } finally { renderer.dispose(); }
  });

  it('ignores background heat while the floating pieces are off, since no streak effect is drawn', () => {
    const snapshot = createMatch(soloMatchConfig({ gameMode: 'marathon', seed: 1 })).snapshot();
    const renderer = new Canvas2DRenderer();
    const play = (patch: Partial<RenderFrame>) => {
      renderer.init(createFakeCanvas(), { theme: NEON_THEME });
      renderer.resize(1440, 900, 1);
      for (let index = 0; index < 300; index++) {
        renderer.render({
          ...frame(), delta: 1 / 30, backgroundHeat: 0.7, ...patch,
          boards: snapshot.boards.map(board => ({ snapshot: board, fx: [], rank: null, heat: 0.7 })),
        });
      }
      return renderer.effectReport().judgedFrames;
    };
    try {
      expect(play({ wellEffects: false, backgroundPieces: false })).toBe(0);
      expect(play({ wellEffects: false, backgroundPieces: true })).toBe(210);
      expect(play({ wellEffects: true, backgroundPieces: false })).toBe(210);
    } finally { renderer.dispose(); }
  });
});
