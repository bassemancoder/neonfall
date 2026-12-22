import { PerformanceStats, type FrameTiming } from './performanceStats';

const PROBE_INTERVAL_MS = 250;
const UPDATE_INTERVAL_MS = 1_000;

function number(value: number | null): string {
  return value === null ? '--' : value.toFixed(1);
}

interface MonitorOptions {
  renderer: string;
  source: 'local' | 'online';
}

/** Opt-in, local-only diagnostics. DOM text refreshes once a second, not once per frame. */
export class PerformanceMonitor {
  private readonly panel = document.createElement('section');
  private readonly stats = new PerformanceStats();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextProbeAt = 0;
  private nextUpdateAt = 0;
  private disposed = false;
  private readonly lines: HTMLElement[] = [];
  private readonly canvas: HTMLCanvasElement;
  private readonly options: MonitorOptions;

  constructor(canvas: HTMLCanvasElement, options: MonitorOptions) {
    this.canvas = canvas;
    this.options = options;
    this.panel.setAttribute('aria-label', 'Performance diagnostics');
    this.panel.style.cssText =
      'position:fixed;bottom:calc(env(safe-area-inset-bottom,0px) + 6px);left:6px;z-index:9999;' +
      'width:360px;max-width:calc(100vw - 12px);padding:8px;border:1px solid #7dffb0;' +
      'border-radius:6px;background:rgba(0,0,0,.9);color:#7dffb0;pointer-events:none;' +
      'font:11px/1.5 ui-monospace,monospace;white-space:normal;text-align:left;';
    for (let index = 0; index < 13; index++) {
      const line = document.createElement('div');
      this.lines.push(line);
      this.panel.append(line);
    }
    const controls = document.createElement('div');
    controls.style.cssText = 'display:flex;gap:14px;align-items:center;margin-top:4px;';
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.textContent = 'Reset stats';
    reset.style.cssText = 'pointer-events:auto;color:inherit;background:#18221c;border:1px solid currentColor;padding:5px;';
    reset.addEventListener('click', () => this.reset());
    controls.append(reset);
    this.panel.append(controls);
    const note = document.createElement('div');
    note.textContent = 'Last 5s; startup/worst kept until reset. Pause to freeze. CPU/delay measurements, not GPU or GC time.';
    this.panel.append(note);
    document.body.append(this.panel);
    canvas.addEventListener('pointerdown', this.onPointer, { capture: true, passive: true });
    canvas.addEventListener('pointermove', this.onPointer, { capture: true, passive: true });
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.update();
    this.nextUpdateAt = performance.now() + UPDATE_INTERVAL_MS;
    this.scheduleProbe();
  }

  private onPointer = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') {
      this.stats.recordTouch(performance.now(), event.timeStamp, performance.timeOrigin);
    }
  };

  recordFrame(time: number, drawMs: number, running: boolean, timing: FrameTiming): void {
    if (!this.disposed) this.stats.recordFrame(time, drawMs, running && !document.hidden, timing);
  }

  recordSimulation(time: number, tick: number): void {
    if (!this.disposed && !document.hidden) this.stats.recordSimulation(time, tick);
  }

  reset(): void {
    if (this.disposed) return;
    this.stats.reset();
    this.update();
  }

  private scheduleProbe(): void {
    if (this.disposed || document.hidden) return;
    this.nextProbeAt = performance.now() + PROBE_INTERVAL_MS;
    this.timer = setTimeout(this.probe, PROBE_INTERVAL_MS);
  }

  private probe = (): void => {
    this.timer = null;
    if (this.disposed || document.hidden) return;
    const now = performance.now();
    this.stats.recordTimer(now, now - this.nextProbeAt);
    if (now >= this.nextUpdateAt) {
      this.update();
      this.nextUpdateAt = now + UPDATE_INTERVAL_MS;
    }
    this.scheduleProbe();
  };

  private onVisibilityChange = (): void => {
    if (this.disposed) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (document.hidden) this.stats.recordFrame(performance.now(), 0, false);
    this.nextUpdateAt = performance.now() + UPDATE_INTERVAL_MS;
    this.update();
    this.scheduleProbe();
  };

  private update(): void {
    const stats = this.stats.snapshot();
    const startup = stats.startup;
    const worst = stats.worstFrame;
    const rect = this.canvas.getBoundingClientRect();
    const dpr = rect.width > 0 ? this.canvas.width / rect.width : 0;
    const display = window.matchMedia('(display-mode: standalone)').matches ? 'PWA' : 'browser tab';
    const content = [
      `PERF | ${stats.running ? 'playing' : 'frozen'} | ${document.visibilityState}/${document.hasFocus() ? 'focused' : 'unfocused'}`,
      `FPS ${number(stats.fps)} | frame p95 ${number(stats.frameP95)}ms | max ${number(stats.frameMax)}ms`,
      `Draw CPU p95 ${number(stats.drawP95)}ms | >33ms ${number(stats.slowPercent)}%`,
      `Callback p95 ${number(stats.callbackP95)}ms | late max ${number(stats.callbackDelayMax)}ms`,
      `Timer late ${number(stats.timerDelayMax)}ms | snapshot gap ${number(stats.snapshotGapMax)}ms`,
      `Sim ${number(stats.simulationHz)} ticks/s | touch dispatch p95 ${number(stats.touchP95)}ms`,
      `First 5s ${startup.complete ? 'kept' : 'partial'} | FPS ${number(startup.fps)} | max ${number(startup.frameMax)}ms`,
      `Start max CPU ${number(startup.callbackMax)}ms | draw ${number(startup.drawMax)}ms | timer ${number(startup.timerDelayMax)}ms`,
      `Worst +${number(worst === null ? null : worst.atMs / 1000)}s: ${number(worst?.interval ?? null)}ms | rAF late ${number(worst?.callbackDelayMs ?? null)}ms`,
      `Prior CPU ${number(worst?.previousCallbackMs ?? null)}ms | draw ${number(worst?.previousDrawMs ?? null)}ms`,
      `Samples: ${stats.frames} frames, ${stats.touches} touch events`,
      `Canvas ${this.canvas.width}x${this.canvas.height} | DPR ${window.devicePixelRatio.toFixed(2)} -> ${dpr.toFixed(2)}`,
      `${__APP_VERSION__} | ${import.meta.env.DEV ? 'dev' : 'optimized'} | ${this.options.source}/${this.options.renderer} | ${display}`,
    ];
    for (const [index, text] of content.entries()) this.lines[index]!.textContent = text;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.canvas.removeEventListener('pointerdown', this.onPointer, true);
    this.canvas.removeEventListener('pointermove', this.onPointer, true);
    this.panel.remove();
  }
}
