import { PILOT_COLORS, type Theme } from '../theme';

/**
 * Glow is baked once per cell size instead of drawn with shadowBlur every frame.
 * Runtime shadowBlur is the single biggest Canvas 2D performance trap on mobile.
 */
export interface SpriteSheet {
  cell: number;
  pad: number;
  size: number;
  blocks: HTMLCanvasElement[];
  ghosts: HTMLCanvasElement[];
  /** Indexed by pilot, not by piece: who is flying it matters more than what it is. */
  pilotBlocks: HTMLCanvasElement[];
  pilotGhosts: HTMLCanvasElement[];
}

function createCanvas(size: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  return canvas;
}

function parseHex(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  return [
    parseInt(value.slice(0, 2), 16),
    parseInt(value.slice(2, 4), 16),
    parseInt(value.slice(4, 6), 16),
  ];
}

function mix(hex: string, target: number, amount: number): string {
  const [r, g, b] = parseHex(hex);
  const blend = (c: number) => Math.round(c + (target - c) * amount);
  return `rgb(${blend(r)}, ${blend(g)}, ${blend(b)})`;
}

export function withAlpha(hex: string, alpha: number): string {
  const [r, g, b] = parseHex(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function bakeBlock(color: string, cell: number, pad: number, size: number, theme: Theme) {
  const canvas = createCanvas(size);
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  const radius = Math.max(1, cell * 0.18);
  const inset = Math.max(0.5, cell * 0.06);
  const x = pad + inset;
  const y = pad + inset;
  const box = cell - inset * 2;

  ctx.shadowColor = color;
  ctx.shadowBlur = theme.glowRadius * (cell / 28);

  const gradient = ctx.createLinearGradient(x, y, x, y + box);
  gradient.addColorStop(0, mix(color, 255, 0.35));
  gradient.addColorStop(0.55, color);
  gradient.addColorStop(1, mix(color, 0, 0.35));

  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.roundRect(x, y, box, box, radius);
  ctx.fill();

  // Second pass deepens the bloom without a second full blur of the fill.
  ctx.shadowBlur = theme.glowRadius * (cell / 28) * 0.5;
  ctx.fill();

  ctx.shadowBlur = 0;
  ctx.strokeStyle = mix(color, 255, 0.7);
  ctx.lineWidth = Math.max(1, cell * 0.05);
  ctx.beginPath();
  ctx.roundRect(x, y, box, box, radius);
  ctx.stroke();

  return canvas;
}

function bakeGhost(color: string, cell: number, pad: number, size: number, theme: Theme) {
  const canvas = createCanvas(size);
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  const radius = Math.max(1, cell * 0.18);
  const inset = Math.max(1, cell * 0.12);
  const x = pad + inset;
  const y = pad + inset;
  const box = cell - inset * 2;

  ctx.shadowColor = color;
  ctx.shadowBlur = theme.glowRadius * (cell / 28) * 0.6;
  ctx.fillStyle = withAlpha(color, theme.ghostAlpha * 0.45);
  ctx.beginPath();
  ctx.roundRect(x, y, box, box, radius);
  ctx.fill();

  ctx.shadowBlur = 0;
  ctx.strokeStyle = withAlpha(color, theme.ghostAlpha * 2.4);
  ctx.lineWidth = Math.max(1, cell * 0.07);
  ctx.beginPath();
  ctx.roundRect(x, y, box, box, radius);
  ctx.stroke();

  return canvas;
}

export function bakeSprites(theme: Theme, cell: number): SpriteSheet {
  const pad = Math.ceil(cell * 0.7);
  const size = cell + pad * 2;

  const blocks: HTMLCanvasElement[] = [];
  const ghosts: HTMLCanvasElement[] = [];

  for (let value = 0; value < theme.cellColors.length; value++) {
    const color = theme.cellColors[value] as string;
    if (value === 0) {
      blocks.push(createCanvas(size));
      ghosts.push(createCanvas(size));
      continue;
    }
    blocks.push(bakeBlock(color, cell, pad, size, theme));
    ghosts.push(bakeGhost(color, cell, pad, size, theme));
  }

  const pilotBlocks = PILOT_COLORS.map((color) => bakeBlock(color, cell, pad, size, theme));
  const pilotGhosts = PILOT_COLORS.map((color) => bakeGhost(color, cell, pad, size, theme));

  return { cell, pad, size, blocks, ghosts, pilotBlocks, pilotGhosts };
}
