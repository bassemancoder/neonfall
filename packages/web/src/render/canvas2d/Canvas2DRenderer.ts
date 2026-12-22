import type { EffectReport, Renderer, RenderFrame, RendererOptions } from '../Renderer';
import { boardSideColumn, computeMatchLayout, type BoardSpec, type MatchLayout, type Rect } from '../layout';
import { NEON_THEME, type Theme } from '../theme';
import { BackgroundView } from './background';
import { BoardView } from './BoardView';
import { Celebration } from './celebration';
import { FrameGovernor } from './frameGovernor';
import { RaceView } from './raceView';
import { renderScaleFor } from '../effectQuality';

/** Device pixel ratio above this buys nothing visible and costs a lot of fill rate. */
const MAX_DPR = 2;
/** Streak particle caps are halved from this many boards, or below this width. */
const CROWDED_BOARDS = 5;
const NARROW_WIDTH = 600;

/** Which board to enlarge. Null when this device owns several, since none of them wins. */
export function focusedBoardIndex(frame: RenderFrame): number | null {
  const owner = frame.localPlayerId;
  if (owner === null) return null;

  const index = frame.boards.findIndex((board) =>
    board.snapshot.pilots.some((pilot) => pilot.playerId === owner),
  );
  return index >= 0 ? index : null;
}

/**
 * Composite renderer: owns one BoardView per player and draws the shared background
 * around them. Adding a second or third board needs no change here beyond a relayout.
 */
export class Canvas2DRenderer implements Renderer {
  readonly name = 'canvas2d';

  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private theme: Theme = NEON_THEME;
  private layout: MatchLayout = computeMatchLayout(1, 1, []);
  private views: BoardView[] = [];
  private specs: BoardSpec[] = [];
  private focusIndex: number | null = null;
  private readonly background = new BackgroundView();
  private readonly celebration = new Celebration();
  private readonly race = new RaceView();
  /** Steps streak effects down while frames miss 60 Hz; a renderer lives for one match. */
  private governor = new FrameGovernor();
  private crowdBudget = 1;
  /** Share of the device pixel ratio drawn; the governor lowers it, never below one pixel per CSS pixel. */
  private renderScale = 1;
  private deviceDpr = 1;
  private startQuality = 1;
  private wellRects: readonly Rect[] = [];

  private cssWidth = 0;
  private cssHeight = 0;
  private dpr = 1;
  private sizeConfigured = false;
  private elapsed = 0;
  private disposed = false;

  init(surface: HTMLCanvasElement, options: RendererOptions): void {
    this.dispose();
    this.disposed = false;
    this.governor = new FrameGovernor(options.effectQuality);
    this.startQuality = this.governor.quality;
    this.renderScale = renderScaleFor(this.governor.quality);
    this.canvas = surface;
    this.theme = options.theme;
    this.ctx = surface.getContext('2d', { alpha: false });
    this.resize(this.cssWidth, this.cssHeight, this.deviceDpr);
    this.applyEffectBudget();
  }

  effectReport(): EffectReport {
    return {
      start: this.startQuality, quality: this.governor.quality, judgedFrames: this.governor.judged,
      smooth: this.governor.missedWindows === 0,
    };
  }

  resize(width: number, height: number, devicePixelRatio: number): void {
    const cssWidth = Math.max(1, Math.floor(width));
    const cssHeight = Math.max(1, Math.floor(height));
    this.deviceDpr = devicePixelRatio;
    const dpr = Math.max(1, Math.min(Math.max(devicePixelRatio, 1), MAX_DPR) * this.renderScale);
    if (this.sizeConfigured && cssWidth === this.cssWidth && cssHeight === this.cssHeight && dpr === this.dpr) return;
    this.cssWidth = cssWidth;
    this.cssHeight = cssHeight;
    this.dpr = dpr;

    if (this.canvas) {
      this.canvas.width = Math.floor(this.cssWidth * this.dpr);
      this.canvas.height = Math.floor(this.cssHeight * this.dpr);
    }
    if (this.ctx) this.background.configure(this.cssWidth, this.cssHeight, this.theme);

    this.relayout(this.specs);
    this.sizeConfigured = this.ctx !== null;
  }

  render(frame: RenderFrame): void {
    const ctx = this.ctx;
    if (!ctx || this.disposed) return;

    const specs: BoardSpec[] = frame.boards.map((board) => ({
      dimensions: board.snapshot.dimensions,
      pilotCount: board.snapshot.pilots.length,
      gutter: frame.attackMode,
    }));

    const focusIndex = frame.focusLocal ? focusedBoardIndex(frame) : null;

    if (this.specsChanged(specs) || focusIndex !== this.focusIndex) {
      this.focusIndex = focusIndex;
      this.relayout(specs);
    }
    if (this.views.length === 0) return;

    this.elapsed += frame.delta;
    // Only frames actually drawing streak effects are judged: those are what the governor can make cheaper.
    const streaking = (frame.backgroundPieces && (frame.backgroundHeat ?? 0) > 0) ||
      (frame.wellEffects && frame.boards.some((board) => (board.heat ?? 0) > 0));
    if (this.governor.observe(streaking ? frame.frameInterval ?? frame.delta : 0, frame.discontinuity)) {
      this.renderScale = renderScaleFor(this.governor.quality);
      this.resize(this.cssWidth, this.cssHeight, this.deviceDpr);
      this.applyEffectBudget();
    }

    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.imageSmoothingEnabled = false;

    this.background.render(
      ctx,
      this.elapsed,
      frame.reducedMotion,
      this.wellRects,
      frame.backgroundPieces,
      frame.backgroundCollisions,
      frame.backgroundHeat ?? 0,
    );

    const raceBoard = this.layout.boards[focusIndex ?? 0];
    if (frame.race && raceBoard) {
      this.race.update(frame.race, boardSideColumn(raceBoard), frame.discontinuity ? 0 : frame.delta,
        { falling: frame.backgroundPieces, reducedMotion: frame.reducedMotion });
      this.race.draw(ctx, this.theme);
    } else if (this.race.fallingCount > 0) {
      this.race.reset();
    }

    const celebrate = frame.wellEffects && !frame.reducedMotion && !frame.discontinuity;
    if (celebrate) {
      this.celebration.update(frame.delta, frame.boards, this.wellRects, this.cssWidth, this.cssHeight);
      this.celebration.drawFireworks(ctx);
    } else {
      this.celebration.reset();
    }

    if (frame.wellEffects && frame.boards.some((board) => (board.heat ?? 0) > 0)) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, this.cssWidth, this.cssHeight);
      for (const well of this.wellRects) ctx.rect(well.x, well.y, well.width, well.height);
      ctx.clip('evenodd');
      frame.boards.forEach((board, index) => this.views[index]?.drawGlow(ctx, board, frame.wellEffects, frame.reducedMotion));
      ctx.restore();
    }

    frame.boards.forEach((board, index) => {
      this.views[index]?.render(
        ctx,
        board,
        frame.alpha,
        frame.delta,
        frame.reducedMotion,
        frame.localPlayerId,
        frame.review,
        frame.identifying,
        frame.discontinuity,
        frame.labels,
        frame.wellEffects,
      );
    });

    ctx.restore();

    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    this.drawOverlay(ctx);
    ctx.restore();
  }

  dispose(): void {
    this.disposed = true;
    for (const view of this.views) view.dispose();
    this.views = [];
    this.specs = [];
    this.focusIndex = null;
    this.sizeConfigured = false;
    this.elapsed = 0;
    this.background.dispose();
    this.celebration.reset();
    this.race.reset();
    this.wellRects = [];
    this.ctx = null;
    this.canvas = null;
  }

  private specsChanged(specs: BoardSpec[]): boolean {
    if (specs.length !== this.specs.length) return true;
    return specs.some((spec, index) => {
      const current = this.specs[index];
      return (
        !current ||
        current.pilotCount !== spec.pilotCount ||
        current.gutter !== spec.gutter ||
        current.dimensions.width !== spec.dimensions.width ||
        current.dimensions.visibleHeight !== spec.dimensions.visibleHeight
      );
    });
  }

  private relayout(specs: BoardSpec[]): void {
    this.specs = specs;
    this.layout = computeMatchLayout(this.cssWidth, this.cssHeight, specs, 2, this.focusIndex);
    this.wellRects = this.layout.boards.map(board => board.well);
    if (!this.ctx || specs.length === 0) return;

    for (const view of this.views.slice(specs.length)) view.dispose();
    this.views = this.views.slice(0, specs.length);

    this.layout.boards.forEach((boardLayout, index) => {
      const existing = this.views[index];
      if (existing) existing.configure(boardLayout, this.theme, this.dpr);
      else this.views.push(new BoardView(boardLayout, this.theme, this.dpr));
    });

    this.crowdBudget = specs.length >= CROWDED_BOARDS || this.cssWidth < NARROW_WIDTH ? 0.5 : 1;
    this.applyEffectBudget();
  }

  private applyEffectBudget(): void {
    const quality = this.governor.quality;
    this.celebration.budget = this.crowdBudget * quality;
    for (const view of this.views) view.setEffectQuality(this.crowdBudget, quality);
    this.background.setEffectQuality(quality);
  }

  private drawOverlay(ctx: CanvasRenderingContext2D): void {
    const vignette = ctx.createRadialGradient(
      this.cssWidth / 2,
      this.cssHeight / 2,
      Math.min(this.cssWidth, this.cssHeight) * 0.25,
      this.cssWidth / 2,
      this.cssHeight / 2,
      Math.max(this.cssWidth, this.cssHeight) * 0.75,
    );
    vignette.addColorStop(0, 'rgba(0,0,0,0)');
    vignette.addColorStop(1, 'rgba(0,0,0,0.55)');
    ctx.fillStyle = vignette;
    ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);
  }
}
