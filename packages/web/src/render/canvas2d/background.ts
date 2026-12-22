import type { PieceType } from '@neonfall/core/engine/pieces';
import type { Rect } from '../layout';
import type { Theme } from '../theme';
import {
  BackgroundMotion, CELL_INSET, CELL_SIZE, FLOATING_PIECES, SHAPES, TILE_SIZE, floatingBaseSize, spriteCells,
} from './backgroundMotion';
import { withAlpha } from './glowSprites';
import { heatBreathe, heatColor, heatGlow } from './heatColor';

const MAX_CACHE_PIXELS = 2_000_000;
const HEAT_SPEED = 3;
const HEAT_ALPHA = 0.25;
const HEAT_TINT = 0.14;
const MAX_BOOST_STEP = 0.25;
/** Outward spread (tile px) and strength of each halo layer around a hot floating piece. */
const HEAT_HALO_LAYERS: ReadonlyArray<readonly [number, number]> = [[4, 0.45], [10, 0.22], [18, 0.1]];
const HEAT_HALO_REACH = 20;
const BLOCK_RADIUS = 6;
/** Small fixed corners keep the rim squarish at every layer. */
const HALO_CORNER_RADIUS = 4;
const HALO_NOTCH_RADIUS = 2;

/** A local sequence keeps the baked grain independent of gameplay randomness. */
function sceneRandom(): () => number {
  let state = 0x51f15e;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function bakeScene(ctx: CanvasRenderingContext2D, width: number, height: number, theme: Theme): void {
  const sky = ctx.createLinearGradient(0, 0, width * 0.35, height);
  sky.addColorStop(0, '#090d18');
  sky.addColorStop(0.5, theme.background);
  sky.addColorStop(1, '#0d091b');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, height);

  const random = sceneRandom();
  const grainCount = Math.min(12_000, Math.floor(width * height / 32));
  ctx.fillStyle = theme.text;
  ctx.globalAlpha = 0.025;
  for (let i = 0; i < grainCount; i++) {
    const size = 0.5 + random() * 0.7;
    ctx.fillRect(random() * width, random() * height, size, size);
  }
  ctx.globalAlpha = 1;
}

function bakePiece(ctx: CanvasRenderingContext2D, type: PieceType, theme: Theme): void {
  const color = theme.pieceColors[type];
  ctx.fillStyle = withAlpha(color, 0.045);
  ctx.strokeStyle = withAlpha(color, 0.32);
  ctx.lineWidth = 1.5;
  ctx.shadowColor = color;
  ctx.shadowBlur = 10;
  const block = CELL_SIZE - CELL_INSET * 2;
  for (const cell of spriteCells(type)) {
    ctx.beginPath();
    ctx.roundRect(cell.x + CELL_INSET, cell.y + CELL_INSET, block, block, BLOCK_RADIUS);
    ctx.fill();
    ctx.stroke();
  }
}

const SHAPE_CELLS = SHAPES.map((type) => spriteCells(type));

interface Corner { x: number; y: number; convex: boolean }

/** The piece's outline in tile px, corner by corner in clockwise order. */
export function pieceOutline(cells: readonly { x: number; y: number }[]): Corner[] {
  const left = Math.min(...cells.map((cell) => cell.x));
  const top = Math.min(...cells.map((cell) => cell.y));
  const filled = new Set(cells.map((cell) => `${Math.round((cell.x - left) / CELL_SIZE)},${Math.round((cell.y - top) / CELL_SIZE)}`));
  const has = (col: number, row: number) => filled.has(`${col},${row}`);
  // Each exposed cell edge, keyed by its start point; tetrominoes have one loop and no pinch points.
  const edges = new Map<string, [number, number]>();
  for (const key of filled) {
    const [col, row] = key.split(',').map(Number) as [number, number];
    if (!has(col, row - 1)) edges.set(`${col},${row}`, [col + 1, row]);
    if (!has(col + 1, row)) edges.set(`${col + 1},${row}`, [col + 1, row + 1]);
    if (!has(col, row + 1)) edges.set(`${col + 1},${row + 1}`, [col, row + 1]);
    if (!has(col - 1, row)) edges.set(`${col},${row + 1}`, [col, row]);
  }
  const points: [number, number][] = [];
  let at = edges.keys().next().value!;
  do {
    points.push(at.split(',').map(Number) as [number, number]);
    at = edges.get(at)!.join(',');
  } while (points.length <= edges.size && at !== points[0]!.join(','));
  const corners: Corner[] = [];
  points.forEach((point, index) => {
    const before = points[(index + points.length - 1) % points.length]!;
    const after = points[(index + 1) % points.length]!;
    const turn = (point[0] - before[0]) * (after[1] - point[1]) - (point[1] - before[1]) * (after[0] - point[0]);
    if (turn !== 0) corners.push({ x: left + point[0] * CELL_SIZE, y: top + point[1] * CELL_SIZE, convex: turn > 0 });
  });
  return corners;
}

const SHAPE_OUTLINES = SHAPE_CELLS.map(pieceOutline);

/** Adds the outline pushed `offset` outward to the path, every corner rounded. */
function traceOutline(ctx: CanvasRenderingContext2D, outline: readonly Corner[], origin: number, offset: number): void {
  const count = outline.length;
  const points = outline.map((corner, index) => {
    const before = outline[(index + count - 1) % count]!;
    const after = outline[(index + 1) % count]!;
    const inX = Math.sign(corner.x - before.x);
    const inY = Math.sign(corner.y - before.y);
    const outX = Math.sign(after.x - corner.x);
    const outY = Math.sign(after.y - corner.y);
    // A clockwise edge heading (dx, dy) faces outward along (dy, -dx).
    return {
      x: origin + corner.x + offset * (inY + outY),
      y: origin + corner.y - offset * (inX + outX),
      radius: corner.convex ? HALO_CORNER_RADIUS : HALO_NOTCH_RADIUS,
    };
  });
  const last = points[count - 1]!;
  ctx.moveTo((last.x + points[0]!.x) / 2, (last.y + points[0]!.y) / 2);
  points.forEach((point, index) => {
    const next = points[(index + 1) % count]!;
    ctx.arcTo(point.x, point.y, next.x, next.y, point.radius);
  });
  ctx.closePath();
}

/** Layered fills of the piece's own outline, clipped out of its blocks so only the rim glows. */
function drawHalo(
  ctx: CanvasRenderingContext2D, outline: readonly Corner[], size: number, strength: number, color: string, layers: number,
): void {
  const scale = size / TILE_SIZE;
  const origin = -TILE_SIZE / 2;
  const alpha = ctx.globalAlpha;
  ctx.save();
  ctx.scale(scale, scale);
  ctx.beginPath();
  ctx.rect(origin - HEAT_HALO_REACH, origin - HEAT_HALO_REACH, TILE_SIZE + HEAT_HALO_REACH * 2, TILE_SIZE + HEAT_HALO_REACH * 2);
  traceOutline(ctx, outline, origin, 0);
  ctx.clip('evenodd');
  ctx.fillStyle = color;
  for (let index = 0; index < layers; index++) {
    const [spread, layer] = HEAT_HALO_LAYERS[index]!;
    ctx.globalAlpha = alpha * layer * strength;
    ctx.beginPath();
    traceOutline(ctx, outline, origin, spread);
    ctx.fill();
  }
  ctx.restore();
}

/** Cache small sprites and clip their expensive transparent pixels out of the playfields. */
export class BackgroundView {
  private canvas: HTMLCanvasElement | null = null;
  private sprites: HTMLCanvasElement[] = [];
  private readonly motion = new BackgroundMotion();
  private width = 0;
  private height = 0;
  private palette = '';
  /** Extra scene seconds gained while hot; zero keeps the ordinary path exactly. */
  private boost = 0;
  /** How many halo layers hot pieces get, innermost first; lowered when frames run late. */
  haloLayers = HEAT_HALO_LAYERS.length;
  /** The full-screen heat tint, dropped first when frames run late since it touches every pixel. */
  private tint = true;

  setEffectQuality(quality: number): void {
    this.haloLayers = Math.max(1, Math.round(HEAT_HALO_LAYERS.length * quality));
    this.tint = quality > 0.5;
  }
  private lastTime: number | null = null;

  configure(width: number, height: number, theme: Theme): void {
    width = Math.max(1, Math.floor(width));
    height = Math.max(1, Math.floor(height));
    const palette = [theme.background, theme.text, ...SHAPES.map(type => theme.pieceColors[type])].join('|');
    if (this.canvas && this.width === width && this.height === height && this.palette === palette) return;

    this.canvas ??= document.createElement('canvas');
    const backdropPixels = MAX_CACHE_PIXELS - TILE_SIZE * TILE_SIZE * SHAPES.length;
    const scale = Math.min(1, Math.sqrt(backdropPixels / (width * height)));
    this.canvas.width = Math.max(1, Math.min(backdropPixels, Math.floor(width * scale)));
    this.canvas.height = Math.max(1, Math.min(
      Math.floor(backdropPixels / this.canvas.width), Math.floor(height * scale),
    ));
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('Could not create the background drawing context.');
    ctx.setTransform(this.canvas.width / width, 0, 0, this.canvas.height / height, 0, 0);
    bakeScene(ctx, width, height, theme);

    if (this.sprites.length === 0 || this.palette !== palette) {
      this.sprites = SHAPES.map((type, index) => {
        const sprite = this.sprites[index] ?? document.createElement('canvas');
        sprite.width = TILE_SIZE;
        sprite.height = TILE_SIZE;
        const spriteCtx = sprite.getContext('2d');
        if (!spriteCtx) throw new Error('Could not create the background sprite context.');
        bakePiece(spriteCtx, type, theme);
        return sprite;
      });
    }
    this.width = width;
    this.height = height;
    this.palette = palette;
    this.motion.configure(width, height);
  }

  render(
    ctx: CanvasRenderingContext2D, time: number, reducedMotion: boolean, wells: readonly Rect[] = [], pieces = true,
    collisions = true, heat = 0,
  ): void {
    if (!this.canvas || this.sprites.length !== SHAPES.length) {
      throw new Error('Background must be configured before rendering.');
    }
    const animate = pieces && !reducedMotion;
    if (animate && heat > 0 && this.lastTime !== null && time > this.lastTime) {
      this.boost += Math.min(time - this.lastTime, MAX_BOOST_STEP) * HEAT_SPEED * heat;
    }
    this.lastTime = time;
    const sceneTime = time + this.boost;
    this.motion.collisions = collisions;
    if (animate) this.motion.step(sceneTime);
    else this.motion.synchronize(sceneTime);

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.canvas, 0, 0, this.width, this.height);
    if (!pieces) {
      ctx.restore();
      return;
    }
    if (wells.length > 0) {
      ctx.beginPath();
      ctx.rect(0, 0, this.width, this.height);
      for (const well of wells) ctx.rect(well.x, well.y, well.width, well.height);
      ctx.clip('evenodd');
    }
    const baseSize = floatingBaseSize(this.width);
    const glow = heatGlow(heat) * heatBreathe(heat, time, reducedMotion);
    for (let index = 0; index < FLOATING_PIECES.length; index++) {
      const piece = FLOATING_PIECES[index]!;
      let x: number;
      let y: number;
      let angle: number;
      let size: number;
      if (animate) {
        ({ x, y, angle, size } = this.motion.pieceAt(index));
      } else {
        size = baseSize * piece.scale;
        const span = this.height + size * 2;
        y = ((piece.y * this.height + size) % span + span) % span - size;
        x = this.width * piece.x + Math.sin(piece.tile) * this.width * 0.045;
        angle = piece.angle + Math.sin(piece.tile) * 0.12;
      }
      const reach = size * 0.72;
      if (x + reach < 0 || x - reach > this.width || y + reach < 0 || y - reach > this.height) continue;
      ctx.save();
      ctx.globalAlpha = 0.75 + HEAT_ALPHA * heat;
      ctx.translate(x, y);
      ctx.rotate(angle);
      if (glow > 0) drawHalo(ctx, SHAPE_OUTLINES[piece.tile]!, size, glow, heatColor(heat), this.haloLayers);
      ctx.drawImage(this.sprites[piece.tile]!, -size / 2, -size / 2, size, size);
      ctx.restore();
    }
    if (heat > 0.02 && this.tint) {
      ctx.globalAlpha = HEAT_TINT * heat;
      ctx.fillStyle = heatColor(heat);
      ctx.fillRect(0, 0, this.width, this.height);
    }
    ctx.restore();
  }

  dispose(): void {
    this.motion.clear();
    for (const canvas of [this.canvas, ...this.sprites]) {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
    this.canvas = null;
    this.sprites = [];
    this.width = 0;
    this.height = 0;
    this.palette = '';
  }
}
