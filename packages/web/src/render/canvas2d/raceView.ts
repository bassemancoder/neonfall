import type { Rect } from '../layout';
import type { RaceFrame, RacePass } from '../race';
import type { Theme } from '../theme';

const FONT = 'ui-monospace, monospace';
const BEST_COLOR = '#ffb03a';
/** Falling names in flight; the oldest go first beyond this. */
export const MAX_FALLING_NAMES = 12;
const FALL_SECONDS = 2.6;
const FADE_SECONDS = 1;
const GRAVITY = 420;
/** Names start this far out from the well, so they fall close beside it. */
const WELL_OFFSET = 56;
/** Narrower margins than this draw the names smaller. */
const NARROW_MARGIN = 100;
/** Names passed together leave one after another, a little lower each, so none overprints another. */
const STAGGER_SECONDS = 0.3;
const STAGGER_PIXELS = 22;

interface FallingName {
  name: string;
  best: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  spin: number;
  angle: number;
  age: number;
  life: number;
  moving: boolean;
  small: boolean;
}

export interface RaceViewOptions {
  /** Passed names tumble down beside the well; off fades them where they start. */
  falling: boolean;
  reducedMotion: boolean;
}

/** Passed players' names falling down the margin beside the well, behind the wells. Purely cosmetic. */
export class RaceView {
  private falling: FallingName[] = [];
  private seed = 1;

  get fallingCount(): number {
    return this.falling.length;
  }

  /** Advances the names; `side` is the empty column left of the well. */
  update(frame: RaceFrame, side: Rect, delta: number, options: RaceViewOptions): void {
    frame.passed.forEach((pass, index) => this.drop(pass, index, side, options));
    for (const name of this.falling) {
      name.age += delta;
      if (!name.moving || name.age <= 0) continue;
      name.vy += GRAVITY * delta;
      name.x += name.vx * delta;
      name.y += name.vy * delta;
      name.angle += name.spin * delta;
    }
    this.falling = this.falling.filter((name) => name.age < name.life);
  }

  draw(ctx: CanvasRenderingContext2D, theme: Theme): void {
    if (this.falling.length === 0) return;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `800 18px ${FONT}`;
    ctx.lineWidth = 4;
    ctx.lineJoin = 'round';
    for (const name of this.falling) {
      if (name.age < 0) continue;
      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - name.age / name.life) * 0.85;
      ctx.translate(name.x, name.y);
      ctx.rotate(name.angle);
      if (name.small) ctx.scale(0.7, 0.7);
      ctx.strokeStyle = 'rgba(5, 1, 15, 0.8)';
      ctx.strokeText(name.name, 0, 0);
      ctx.fillStyle = name.best ? BEST_COLOR : theme.text;
      ctx.fillText(name.name, 0, 0);
      ctx.restore();
    }
    ctx.restore();
  }

  reset(): void {
    this.falling = [];
  }

  private drop(pass: RacePass, index: number, side: Rect, options: RaceViewOptions): void {
    const moving = options.falling && !options.reducedMotion;
    this.falling.push({
      name: pass.name, best: pass.best, moving, small: side.width < NARROW_MARGIN,
      x: side.x + Math.max(side.width / 2, side.width - WELL_OFFSET), y: side.y + 12 + index * STAGGER_PIXELS,
      vx: moving ? -6 - this.random() * 10 : 0,
      vy: 0,
      spin: moving ? (this.random() - 0.5) * 1.6 : 0,
      angle: 0, age: -index * STAGGER_SECONDS, life: moving ? FALL_SECONDS : FADE_SECONDS,
    });
    if (this.falling.length > MAX_FALLING_NAMES) this.falling.splice(0, this.falling.length - MAX_FALLING_NAMES);
  }

  /** Cosmetic scatter only; a fixed sequence keeps tests repeatable. */
  private random(): number {
    this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
    return this.seed / 0x100000000;
  }
}
