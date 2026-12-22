import { cellIndex, cellValue, chargeSlot } from '@neonfall/core/engine/board';
import { tacticsOwnerAt } from '@neonfall/core/engine/tactics';
import { PIECES, type Cell } from '@neonfall/core/engine/pieces';
import { TACTICS_HEADROOM_ROWS, type TacticsFrame, type TacticsRenderer } from '../TacticsRenderer';
import { NEON_THEME } from '../theme';
import { bakeSprites, type SpriteSheet } from './glowSprites';

const BURN_COLOR = 'rgba(255, 138, 61, 0.95)';
const BLOW_COLOR = 'rgba(84, 230, 255, 0.95)';
const FALL_COLOR = 'rgba(255, 233, 75, 0.95)';
const GLOWS = { burn: 'rgba(255, 138, 61, 0.6)', blow: 'rgba(84, 230, 255, 0.5)', flash: 'rgba(255, 255, 255, 0.55)' };

/** Paints on demand: a turn-based board redraws when a move is made, never per frame. */
export class TacticsCanvas2DRenderer implements TacticsRenderer {
  private context: CanvasRenderingContext2D | null = null;
  private surface: HTMLCanvasElement | null = null;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private last: TacticsFrame | null = null;
  private sprites: SpriteSheet | null = null;

  init(surface: HTMLCanvasElement): void {
    this.surface = surface;
    this.context = surface.getContext('2d');
  }

  resize(width: number, height: number, devicePixelRatio: number): void {
    const dpr = Math.min(devicePixelRatio, 2);
    if (!this.surface || (width === this.width && height === this.height && dpr === this.dpr)) return;
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    this.surface.width = Math.round(width * dpr);
    this.surface.height = Math.round(height * dpr);
    if (this.last) this.render(this.last);
  }

  render(frame: TacticsFrame): void {
    this.last = frame;
    const ctx = this.context;
    if (!ctx || this.width === 0 || this.height === 0) return;

    const { width: columns, visibleHeight: rows, visibleTop: wellTop } = frame.grid.dimensions;
    const span = rows + TACTICS_HEADROOM_ROWS;
    const size = Math.floor(Math.min(this.width / columns, this.height / span));
    const left = Math.floor((this.width - size * columns) / 2);
    const top = Math.floor((this.height - size * span) / 2) + TACTICS_HEADROOM_ROWS * size;
    const at = (cell: Cell) => ({ x: left + cell.x * size, y: top + (cell.y - wellTop) * size });
    // Pieces may show in the headroom above the well; locked cells there are wiped every turn.
    const visibleTop = wellTop - TACTICS_HEADROOM_ROWS;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.fillStyle = NEON_THEME.wellFill;
    ctx.fillRect(left, top, size * columns, size * rows);

    ctx.fillStyle = 'rgba(255, 47, 185, 0.07)';
    ctx.fillRect(left, top, size * columns, size * frame.dangerRows);

    ctx.strokeStyle = NEON_THEME.gridLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 1; x < columns; x++) {
      ctx.moveTo(left + x * size + 0.5, top);
      ctx.lineTo(left + x * size + 0.5, top + rows * size);
    }
    for (let y = 1; y < rows; y++) {
      ctx.moveTo(left, top + y * size + 0.5);
      ctx.lineTo(left + columns * size, top + y * size + 0.5);
    }
    ctx.stroke();

    const sprites = this.spritesFor(size);
    const draw = (sprite: HTMLCanvasElement | undefined, cell: Cell) => {
      if (!sprite || cell.y < visibleTop) return;
      const point = at(cell);
      const pad = sprites.pad / this.dpr;
      const extent = sprites.size / this.dpr;
      ctx.drawImage(sprite, point.x - pad, point.y - pad, extent, extent);
    };
    const labels: { cell: Cell; seat: number }[] = [];

    if (frame.animated) {
      for (const cell of frame.animated) {
        if (cell.alpha <= 0 || cell.y < visibleTop) continue;
        const point = at(cell);
        const sprite = sprites.blocks[cellValue(cell.packed)];
        const inset = (size * (1 - cell.scale)) / 2;
        ctx.globalAlpha = Math.min(1, cell.alpha);
        if (sprite) {
          const pad = (sprites.pad / this.dpr) * cell.scale;
          const extent = (sprites.size / this.dpr) * cell.scale;
          ctx.drawImage(sprite, point.x + inset - pad, point.y + inset - pad, extent, extent);
        }
        if (cell.glow) {
          ctx.fillStyle = GLOWS[cell.glow];
          ctx.fillRect(point.x + inset, point.y + inset, size - inset * 2, size - inset * 2);
        }
        ctx.globalAlpha = 1;
        const owner = chargeSlot(cell.packed) - 1;
        if (owner >= 0 && cell.alpha > 0.5 && cell.scale > 0.7) labels.push({ cell, seat: owner });
      }
    } else {
      for (let y = wellTop; y < wellTop + rows; y++) {
        for (let x = 0; x < columns; x++) {
          const packed = frame.grid.cells[cellIndex(frame.grid.dimensions, x, y)] as number;
          if (packed === 0) continue;
          draw(sprites.blocks[cellValue(packed)], { x, y });
          const owner = tacticsOwnerAt(frame.grid, x, y);
          if (owner >= 0) labels.push({ cell: { x, y }, seat: owner });
        }
      }
    }

    if (frame.piece) {
      const value = PIECES[frame.piece.type].value;
      for (const cell of frame.ghost ?? []) draw(sprites.ghosts[value], cell);
      for (const cell of frame.piece.cells) {
        draw(sprites.blocks[value], cell);
        labels.push({ cell, seat: frame.piece.seat });
      }
    }

    // Arrows go under the numbers so every moving block keeps its readable owner.
    if (frame.animated) {
      const moving = (arrow: 'left' | 'right' | 'down') =>
        frame.animated!.filter((cell) => cell.arrow === arrow && cell.alpha > 0.3);
      this.drawArrows(ctx, moving('left'), -1, 0, BLOW_COLOR, size, visibleTop, at);
      this.drawArrows(ctx, moving('right'), 1, 0, BLOW_COLOR, size, visibleTop, at);
      this.drawArrows(ctx, moving('down'), 0, 1, FALL_COLOR, size, visibleTop, at);
    }
    if (frame.burnTargets && frame.burnFalling?.length) this.drawArrows(ctx, frame.burnFalling, 0, 1, FALL_COLOR, size, visibleTop, at);
    if (frame.blow) {
      this.drawArrows(ctx, frame.blow.left, -1, 0, BLOW_COLOR, size, visibleTop, at);
      this.drawArrows(ctx, frame.blow.right, 1, 0, BLOW_COLOR, size, visibleTop, at);
      this.drawArrows(ctx, frame.blow.falling, 0, 1, FALL_COLOR, size, visibleTop, at);
    }

    // Numbers go on last so a neighbour's baked glow never washes one out.
    if (size >= 12) {
      ctx.font = `700 ${Math.round(size * 0.46)}px 'Cascadia Mono', 'SF Mono', ui-monospace, monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.lineWidth = Math.max(1.5, size / 10);
      ctx.strokeStyle = 'rgba(5, 1, 15, 0.55)';
      ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
      for (const { cell, seat } of labels) {
        if (cell.y < visibleTop) continue;
        const point = at(cell);
        const text = String(seat + 1);
        ctx.strokeText(text, point.x + size / 2, point.y + size / 2 + size * 0.03);
        ctx.fillText(text, point.x + size / 2, point.y + size / 2 + size * 0.03);
      }
    }

    if (frame.burnTargets) this.drawAim(ctx, frame.ghost ?? [], frame.burnTargets, BURN_COLOR, size, visibleTop, at);
    if (frame.blow) this.drawAim(ctx, frame.ghost ?? [], frame.blow.knocked, BLOW_COLOR, size, visibleTop, at);

    const dangerY = top + frame.dangerRows * size + 0.5;
    ctx.strokeStyle = NEON_THEME.horizon;
    ctx.lineWidth = 1;
    ctx.setLineDash([Math.max(2, size / 4), Math.max(2, size / 4)]);
    ctx.beginPath();
    ctx.moveTo(left, dangerY);
    ctx.lineTo(left + columns * size, dangerY);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.strokeStyle = NEON_THEME.wellBorder;
    ctx.lineWidth = 2;
    ctx.strokeRect(left - 1, top - 1, columns * size + 2, rows * size + 2);
  }

  /** A dashed ghost outline and a cross on each block the burn destroys or the blow knocks out. */
  private drawAim(
    ctx: CanvasRenderingContext2D, ghost: readonly Cell[], crossed: readonly Cell[], color: string, size: number,
    visibleTop: number, at: (cell: Cell) => { x: number; y: number },
  ): void {
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(1.5, size / 10);
    ctx.setLineDash([Math.max(2, size / 5), Math.max(2, size / 8)]);
    for (const cell of ghost) {
      if (cell.y < visibleTop) continue;
      const point = at(cell);
      ctx.strokeRect(point.x + 1.5, point.y + 1.5, size - 3, size - 3);
    }
    ctx.setLineDash([]);
    const inset = size * 0.22;
    ctx.beginPath();
    for (const cell of crossed) {
      if (cell.y < visibleTop) continue;
      const point = at(cell);
      ctx.moveTo(point.x + inset, point.y + inset);
      ctx.lineTo(point.x + size - inset, point.y + size - inset);
      ctx.moveTo(point.x + size - inset, point.y + inset);
      ctx.lineTo(point.x + inset, point.y + size - inset);
    }
    ctx.stroke();
  }

  /** An arrow pointing (dx, dy) on each block, outlined so it reads over any block colour. */
  private drawArrows(
    ctx: CanvasRenderingContext2D, cells: readonly Cell[], dx: number, dy: number, color: string, size: number,
    visibleTop: number, at: (cell: Cell) => { x: number; y: number },
  ): void {
    if (cells.length === 0) return;
    ctx.beginPath();
    for (const cell of cells) {
      if (cell.y < visibleTop) continue;
      const point = at(cell);
      const cx = point.x + size / 2;
      const cy = point.y + size / 2;
      const reach = size * 0.3;
      const wing = size * 0.22;
      const tipX = cx + dx * reach;
      const tipY = cy + dy * reach;
      ctx.moveTo(cx - dx * reach, cy - dy * reach);
      ctx.lineTo(tipX, tipY);
      ctx.moveTo(tipX - dx * wing - dy * wing, tipY - dy * wing - dx * wing);
      ctx.lineTo(tipX, tipY);
      ctx.lineTo(tipX - dx * wing + dy * wing, tipY - dy * wing + dx * wing);
    }
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(5, 1, 15, 0.7)';
    ctx.lineWidth = Math.max(3, size / 5);
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(1.5, size / 10);
    ctx.stroke();
    ctx.lineCap = 'butt';
  }

  /** The normal game's baked glow blocks, rebuilt only when the cell size changes. */
  private spritesFor(size: number): SpriteSheet {
    const cell = size * this.dpr;
    if (!this.sprites || this.sprites.cell !== cell) this.sprites = bakeSprites(NEON_THEME, cell);
    return this.sprites;
  }

  dispose(): void {
    this.context = null;
    this.surface = null;
    this.last = null;
    this.sprites = null;
  }
}
