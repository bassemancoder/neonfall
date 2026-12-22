import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PerformanceMonitor } from './PerformanceMonitor';
import { PerformanceStats, performanceDiagnosticsEnabled } from './performanceStats';

describe('performance diagnostics opt-in', () => {
  it.each(['', '?debug=touch', '?debug=off', '?debug=false', '?perf=1'])(
    'does not enable diagnostics for %s', (search) => {
      expect(performanceDiagnosticsEnabled(search)).toBe(false);
    },
  );

  it('enables diagnostics only with the explicit performance flag', () => {
    expect(performanceDiagnosticsEnabled('?debug=perf')).toBe(true);
    expect(performanceDiagnosticsEnabled('?e2e=1&debug=perf')).toBe(true);
  });
});

describe('performance measurements', () => {
  it('reports measured frame intervals, CPU drawing time, and slow-frame percentage', () => {
    const stats = new PerformanceStats();
    stats.recordFrame(0, 1, true);
    stats.recordFrame(16, 2, true);
    stats.recordFrame(32, 4, true);
    stats.recordFrame(80, 8, true);
    expect(stats.snapshot()).toMatchObject({
      running: true, frames: 4, fps: 37.5, frameP95: 48, frameMax: 48, drawP95: 8,
    });
    expect(stats.snapshot().slowPercent).toBeCloseTo(100 / 3);
  });

  it('retains startup and worst-frame evidence after the rolling window has moved on', () => {
    const stats = new PerformanceStats();
    stats.recordFrame(0, 1, true);
    stats.recordFrame(300, 2, true);
    for (let time = 316; time <= 10_000; time += 16) stats.recordFrame(time, 1, true);
    expect(stats.snapshot()).toMatchObject({
      frameMax: 16,
      startup: { complete: true, frameMax: 300, drawMax: 2 },
      worstFrame: { interval: 300, previousDrawMs: 1, drawMs: 2, atMs: 300 },
    });
    stats.reset();
    expect(stats.snapshot()).toMatchObject({
      startup: { complete: false, frameMax: null, drawMax: null },
      worstFrame: null,
    });
  });

  it('measures simulation ticks per second rather than counting duplicate snapshots', () => {
    const stats = new PerformanceStats();
    stats.recordFrame(1000, 1, true);
    for (const [time, tick] of [[0, 0], [100, 6], [101, 6], [1000, 60]] as const) {
      stats.recordSimulation(time, tick);
    }
    expect(stats.snapshot().simulationHz).toBe(60);
  });

  it('keeps snapshot measurements frozen until the first running frame after resume', () => {
    const stats = new PerformanceStats();
    const initial = stats.snapshot();
    stats.recordSimulation(0, 1);
    expect(stats.snapshot()).toEqual(initial);
    stats.recordFrame(0, 1, true);
    stats.recordSimulation(0, 1);
    stats.recordFrame(20, 1, true);
    stats.recordSimulation(20, 2);
    stats.recordFrame(30, 0, false);
    const frozen = stats.snapshot();
    stats.recordSimulation(60_000, 100);
    stats.recordSimulation(60_300, 118);
    expect(stats.snapshot()).toEqual(frozen);
    stats.recordFrame(60_320, 1, true);
    stats.recordSimulation(60_321, 119);
    stats.recordSimulation(60_341, 120);
    stats.recordFrame(60_341, 1, true);
    expect(stats.snapshot()).toMatchObject({
      running: true, simulationHz: 50, snapshotGapMax: 20,
      startup: { snapshotGapMax: 20 },
    });
  });

  it('separates late callbacks and timer delivery from the previous frame CPU cost', () => {
    const stats = new PerformanceStats();
    stats.recordFrame(0, 1, true, { callbackMs: 3, callbackDelayMs: 1 });
    stats.recordSimulation(1, 1);
    stats.recordTimer(300, 250);
    stats.recordSimulation(300, 19);
    stats.recordFrame(300, 2, true, { callbackMs: 4, callbackDelayMs: 280 });
    expect(stats.snapshot()).toMatchObject({
      callbackP95: 4, callbackMax: 4, callbackDelayMax: 280,
      timerDelayMax: 250, snapshotGapMax: 299,
      startup: { callbackMax: 4, callbackDelayMax: 280, timerDelayMax: 250, snapshotGapMax: 299 },
      worstFrame: { interval: 300, previousCallbackMs: 3, previousDrawMs: 1, callbackMs: 4, callbackDelayMs: 280 },
    });
    for (let time = 316; time <= 10_000; time += 16) {
      stats.recordFrame(time, 1, true, { callbackMs: 2, callbackDelayMs: 0 });
      stats.recordTimer(time, 0);
      stats.recordSimulation(time, Math.floor(time * 0.06));
    }
    expect(stats.snapshot()).toMatchObject({
      callbackMax: 2, callbackDelayMax: 0, timerDelayMax: 0, snapshotGapMax: 16,
      startup: { callbackMax: 4, callbackDelayMax: 280, timerDelayMax: 250, snapshotGapMax: 299 },
      worstFrame: { interval: 300, previousCallbackMs: 3 },
    });
  });

  it('excludes pause and hidden gaps from retained startup and resumed simulation timing', () => {
    const stats = new PerformanceStats();
    stats.recordFrame(0, 1, true);
    stats.recordSimulation(0, 1);
    stats.recordFrame(20, 2, true);
    stats.recordSimulation(20, 2);
    stats.recordTimer(20, 3);
    const before = stats.snapshot();
    stats.recordFrame(30, 0, false);
    stats.recordTimer(120_000, 119_970);
    expect(stats.snapshot()).toEqual({ ...before, running: false });
    stats.recordFrame(120_000, 1, true);
    stats.recordSimulation(120_000, 2);
    stats.recordSimulation(120_020, 3);
    stats.recordFrame(120_020, 1, true);
    expect(stats.snapshot()).toMatchObject({
      frameMax: 20, snapshotGapMax: 20, simulationHz: 50,
      startup: { complete: false, elapsedMs: 40, frameMax: 20, timerDelayMax: 3 },
      worstFrame: { interval: 20, atMs: 20 },
    });
  });

  it('measures touch dispatch delay with monotonic and legacy epoch timestamps', () => {
    const stats = new PerformanceStats();
    const origin = 1_700_000_000_000;
    stats.recordFrame(0, 1, true);
    stats.recordTouch(100, 96, origin);
    stats.recordTouch(200, origin + 190, origin);
    expect(stats.snapshot()).toMatchObject({ touches: 2, touchP95: 10 });
  });

  it('freezes the last live measurements while paused and ignores the resume gap', () => {
    const stats = new PerformanceStats();
    stats.recordFrame(0, 1, true);
    stats.recordFrame(20, 2, true);
    stats.recordTouch(21, 20, 1_700_000_000_000);
    const before = stats.snapshot();
    stats.recordFrame(10_000, 100, false);
    stats.recordTouch(10_001, 10_000, 1_700_000_000_000);
    expect(stats.snapshot()).toEqual({ ...before, running: false });
    stats.recordFrame(10_020, 3, true);
    stats.recordFrame(10_040, 4, true);
    expect(stats.snapshot()).toMatchObject({ frames: 2, fps: 50, frameMax: 20, touches: 0 });
  });

  it('bounds the sample window and storage even on very high refresh-rate devices', () => {
    const stats = new PerformanceStats();
    for (let time = 0; time <= 1000; time++) stats.recordFrame(time, 1, true);
    expect(stats.snapshot().frames).toBe(600);
    stats.recordFrame(10_000, 1, true);
    expect(stats.snapshot().frames).toBe(1);
  });

  it('clears measurements on reset instead of carrying them across games', () => {
    const stats = new PerformanceStats();
    stats.recordFrame(0, 2, true);
    stats.recordFrame(20, 3, true);
    stats.recordSimulation(20, 1);
    stats.recordTouch(21, 20, 1_700_000_000_000);
    stats.reset();
    expect(stats.snapshot()).toMatchObject({
      running: false, frames: 0, touches: 0, fps: null, frameP95: null,
      drawP95: null, touchP95: null, simulationHz: null,
    });
  });
});

describe('performance panel probes', () => {
  const monitors = new Set<PerformanceMonitor>();
  const timing = { callbackMs: 2, callbackDelayMs: 0 };
  let now: number;
  let visibility: EventTarget & { hidden: boolean; visibilityState: string };
  let elements: Array<{ textContent: string; remove: () => void }>;

  beforeEach(() => {
    now = 0;
    elements = [];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('performance', { now: () => now, timeOrigin: 1_700_000_000_000 });
    vi.stubGlobal('__APP_VERSION__', 'test');
    vi.stubGlobal('window', { devicePixelRatio: 1, matchMedia: () => ({ matches: false }) });
    visibility = Object.assign(new EventTarget(), {
      hidden: false, visibilityState: 'visible', hasFocus: () => !visibility.hidden,
      body: { append: vi.fn() },
      createElement: () => {
        const element = Object.assign(new EventTarget(), {
          style: { cssText: '' }, type: '', textContent: '',
          append: vi.fn(), setAttribute: vi.fn(), remove: vi.fn(),
        });
        elements.push(element);
        return element;
      },
    });
    vi.stubGlobal('document', visibility);
  });

  afterEach(() => {
    for (const monitor of monitors) monitor.dispose();
    monitors.clear();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function monitor(): PerformanceMonitor {
    const canvas = Object.assign(new EventTarget(), {
      width: 320, height: 568, getBoundingClientRect: () => ({ width: 320, height: 568 }),
    });
    const current = new PerformanceMonitor(canvas as HTMLCanvasElement, { renderer: 'canvas2d', source: 'local' });
    monitors.add(current);
    return current;
  }

  function content(): string {
    return elements.map((element) => element.textContent).join('\n');
  }

  it('measures a delayed timer, excludes hidden time, and removes its timer and listener', () => {
    const removeListener = vi.spyOn(visibility, 'removeEventListener');
    const current = monitor();
    current.recordFrame(0, 1, true, timing);
    expect(vi.getTimerCount()).toBe(1);
    now = 600;
    vi.advanceTimersByTime(250);
    current.recordFrame(now, 1, true, timing);
    now = 1_000;
    vi.advanceTimersByTime(250);
    current.recordFrame(now, 1, true, timing);
    expect(content()).toContain('Timer late 350.0ms');

    visibility.hidden = true;
    visibility.visibilityState = 'hidden';
    visibility.dispatchEvent(new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    const frozen = content();
    now = 121_000;
    vi.advanceTimersByTime(120_000);
    current.recordSimulation(now, 100);
    current.recordFrame(now, 500, true, timing);
    expect(content()).toBe(frozen);

    visibility.hidden = false;
    visibility.visibilityState = 'visible';
    visibility.dispatchEvent(new Event('visibilitychange'));
    current.recordFrame(now, 1, true, timing);
    for (let step = 0; step < 4; step++) {
      now += 250;
      current.recordFrame(now, 1, true, timing);
      vi.advanceTimersByTime(250);
    }
    expect(content()).toContain('Timer late 0.0ms');
    expect(content()).toContain('timer 350.0ms');
    expect(vi.getTimerCount()).toBe(1);
    current.dispose();
    current.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(removeListener).toHaveBeenCalledExactlyOnceWith('visibilitychange', expect.any(Function));
    expect(elements[0].remove).toHaveBeenCalledOnce();
    visibility.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(5_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not arm a probe until an initially hidden page becomes visible', () => {
    visibility.hidden = true;
    visibility.visibilityState = 'hidden';
    const current = monitor();
    expect(vi.getTimerCount()).toBe(0);
    visibility.hidden = false;
    visibility.visibilityState = 'visible';
    visibility.dispatchEvent(new Event('visibilitychange'));
    visibility.dispatchEvent(new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(1);
    current.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
