import type { Backdrop, BackdropOptions } from '../TacticsRenderer';
import { NEON_THEME } from '../theme';
import { BackgroundView } from './background';

const MAX_DPR = 2;
/** A long gap, such as a hidden tab, resumes the drift instead of jumping ahead. */
const MAX_STEP_SECONDS = 0.1;

/** The shared floating-piece scene on its own canvas, for screens that draw no real-time match. */
export class Canvas2DBackdrop implements Backdrop {
  private readonly background = new BackgroundView();
  private ctx: CanvasRenderingContext2D | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private elapsed = 0;
  private last: number | null = null;
  private frame = 0;
  private reducedMotion = false;
  private pieces = true;
  private collisions = true;

  init(surface: HTMLCanvasElement, options: BackdropOptions): void {
    this.canvas = surface;
    this.ctx = surface.getContext('2d', { alpha: false });
    this.reducedMotion = options.reducedMotion;
    this.pieces = options.pieces;
    this.collisions = options.collisions;
    if (!options.reducedMotion && options.pieces) this.frame = requestAnimationFrame(this.tick);
  }

  setCollisions(enabled: boolean): void {
    this.collisions = enabled;
  }

  resize(width: number, height: number, devicePixelRatio: number): void {
    const cssWidth = Math.max(1, Math.floor(width));
    const cssHeight = Math.max(1, Math.floor(height));
    const dpr = Math.min(Math.max(devicePixelRatio, 1), MAX_DPR);
    if (!this.canvas || !this.ctx || (cssWidth === this.width && cssHeight === this.height && dpr === this.dpr)) return;
    this.width = cssWidth;
    this.height = cssHeight;
    this.dpr = dpr;
    this.canvas.width = Math.floor(cssWidth * dpr);
    this.canvas.height = Math.floor(cssHeight * dpr);
    this.background.configure(cssWidth, cssHeight, NEON_THEME);
    this.draw();
  }

  private readonly tick = (time: number): void => {
    if (this.last !== null) this.elapsed += Math.min(MAX_STEP_SECONDS, (time - this.last) / 1000);
    this.last = time;
    this.draw();
    this.frame = requestAnimationFrame(this.tick);
  };

  private draw(): void {
    if (!this.ctx || this.width === 0) return;
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.background.render(this.ctx, this.elapsed, this.reducedMotion, [], this.pieces, this.collisions);
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.background.dispose();
    this.ctx = null;
    this.canvas = null;
  }
}
