import {
  pieceCells,
  PIECES,
  type PieceType,
  type Rotation,
} from '@neonfall/core/engine/pieces';
import { projectedFootprint } from '@neonfall/core/engine/projected3d';
import type { PilotSnapshot } from '@neonfall/core/engine/snapshot';
import { cellValue } from '@neonfall/core/engine/board';
import type { PowerId } from '@neonfall/core/engine/powers';
import { isEliminationReason } from '@neonfall/core/engine/types';
import type { BoardSnapshotView } from '@neonfall/core/game';
import type { BoardFrame, RendererLabels } from '../Renderer';
import type { BoardLayout } from '../layout';
import { PILOT_COLORS, type Theme } from '../theme';
import { EffectState } from './effects';
import { bakeSprites, withAlpha, type SpriteSheet } from './glowSprites';
import { heatBreathe, heatColor, heatGlow } from './heatColor';
import { drawChargeCount, drawPowerGlyph } from './powerGlyphs';
import { previewGeometry } from './previewGeometry';
import { COSMIC_COLORS } from '../fx';
import type { CosmicWarning } from '@neonfall/core/engine/cosmic';

interface InterpolatedPiece {
  tick: number;
  type: PieceType;
  rotation: Rotation;
  projectedOrientation: number | undefined;
  x: number;
  y: number;
}

function activeCells(active: NonNullable<PilotSnapshot['active']>) {
  return active.projectedOrientation === undefined
    ? pieceCells(active.type, active.rotation)
    : projectedFootprint(active.type, active.projectedOrientation, active.rotation);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Ghost sprites are already faint, so they need less taking away than a solid piece. */
const OTHER_PILOT_PIECE_ALPHA = 0.28;
const OTHER_PILOT_GHOST_ALPHA = 0.14;
const OTHER_PILOT_BADGE_ALPHA = 0.5;
/** Outward spread, strength and line width (px) of each streak glow outline. */
const HEAT_GLOW_LAYERS: ReadonlyArray<readonly [number, number, number]> = [
  [1.5, 1, 3], [5, 0.5, 4], [10, 0.25, 6], [17, 0.1, 8],
];
const HEAT_WASH_ALPHA = 0.3;
const HEAT_WASH_HEIGHT = 0.6;
/** Heat from which embers rise; their rate grows linearly with heat. */
const EMBER_START = 0.08;
const EMBER_RATE = 36;
const MAX_EMBERS = 162;
const EMBER_LIFE_MIN = 1.4;
const EMBER_LIFE_SPREAD = 1.6;

interface Ember { x: number; y: number; vx: number; vy: number; life: number; maxLife: number; size: number }

/** Whose piece to keep at full strength, or null when the board has no one to favour. */
function focusPilot(snapshot: BoardSnapshotView, owner: string | null): string | null {
  if (snapshot.pilots.length <= 1 || owner === null) return null;
  return snapshot.pilots.some((pilot) => pilot.playerId === owner) ? owner : null;
}

/**
 * Draws one board into its slice of the surface, including every pilot flying on it.
 * One instance per board, with its own baked sprites and effect state.
 */
export class BoardView {
  private layout: BoardLayout;
  private theme: Theme;
  private dpr = 1;

  private field: HTMLCanvasElement | null = null;
  private fieldCtx: CanvasRenderingContext2D | null = null;
  private scratch: HTMLCanvasElement | null = null;
  private scratchCtx: CanvasRenderingContext2D | null = null;

  private sprites: SpriteSheet | null = null;
  private readonly effects = new EffectState();
  private readonly previous = new Map<string, InterpolatedPiece>();
  private lastLevel = 1;
  private identifyPhase = 0;
  private readonly embers: Ember[] = [];
  private emberDebt = 0;
  /** Fraction of the ember cap allowed, lowered for crowded or small screens. */
  effectBudget = 1;
  /** How many streak glow outlines to stroke, innermost first; lowered when frames run late. */
  glowLayers = HEAT_GLOW_LAYERS.length;

  /** Scales the streak embers and glow: `budget` for crowded screens, `quality` from the frame governor. */
  setEffectQuality(budget: number, quality: number): void {
    this.effectBudget = budget * quality;
    this.glowLayers = Math.max(2, Math.round(HEAT_GLOW_LAYERS.length * quality));
    this.effects.particleBudget = quality;
    this.splitPulse = quality > 0.5;
  }

  /** The combo pulse's colour split redraws the whole well three times, so it goes first under load. */
  private splitPulse = true;
  private wash: { key: string; gradient: CanvasGradient } | null = null;

  constructor(layout: BoardLayout, theme: Theme, dpr: number) {
    this.layout = layout;
    this.theme = theme;
    this.dpr = dpr;
    this.field = document.createElement('canvas');
    this.fieldCtx = this.field.getContext('2d');
    this.scratch = document.createElement('canvas');
    this.scratchCtx = this.scratch.getContext('2d');
    this.configure(layout, theme, dpr);
  }

  configure(layout: BoardLayout, theme: Theme, dpr: number): void {
    this.layout = layout;
    this.theme = theme;
    this.dpr = dpr;

    const fieldWidth = Math.max(1, Math.floor(layout.well.width * dpr));
    const fieldHeight = Math.max(1, Math.floor(layout.well.height * dpr));
    for (const canvas of [this.field, this.scratch]) {
      if (!canvas) continue;
      canvas.width = fieldWidth;
      canvas.height = fieldHeight;
    }

    this.sprites = this.fieldCtx ? bakeSprites(theme, layout.cell * dpr) : null;
    this.previous.clear();
  }

  render(
    ctx: CanvasRenderingContext2D,
    frame: BoardFrame,
    alpha: number,
    delta: number,
    reducedMotion: boolean,
    owner: string | null = null,
    review = false,
    identifying: readonly string[] = [],
    discontinuity = false,
    labels?: RendererLabels,
    wellEffects = true,
  ): void {
    if (!this.sprites) return;

    const { snapshot } = frame;
    if (discontinuity) {
      this.effects.reset();
      this.embers.length = 0;
      this.previous.clear();
      this.lastLevel = snapshot.stats.level;
    }
    if (wellEffects) this.effects.ingest(frame.fx, (cell) => this.colorAt(snapshot, cell), reducedMotion);
    else this.effects.reset();
    this.effects.update(delta);
    this.identifyPhase += delta;
    const heat = wellEffects ? frame.heat ?? 0 : 0;
    const glow = heatGlow(heat);
    const subtle = frame.subtleHeat === true;
    this.updateEmbers(delta, heat >= EMBER_START && !reducedMotion && !subtle ? heat : 0);

    ctx.save();
    const shake = reducedMotion || !wellEffects ? { x: 0, y: 0 } : this.effects.shakeOffset();
    ctx.translate(shake.x, shake.y);

    this.drawField(snapshot, alpha, owner, identifying, reducedMotion);
    this.compositeField(ctx);
    if (glow > 0 && !subtle) this.drawHeatWash(ctx, heat, glow);
    this.drawWellFrame(ctx, heat, glow);
    this.drawEmbers(ctx, heat);
    this.drawCosmic(ctx, snapshot, reducedMotion || !wellEffects, review);
    this.drawPilotBadges(ctx, snapshot, alpha, owner);
    this.drawStatusOverlay(ctx, frame, review, labels);
    this.drawParticles(ctx);
    this.drawPanels(ctx, snapshot);
    this.drawIncoming(ctx, snapshot);

    ctx.restore();
    this.remember(snapshot);
  }

  dispose(): void {
    this.effects.reset();
    this.field = null;
    this.fieldCtx = null;
    this.scratch = null;
    this.scratchCtx = null;
    this.sprites = null;
    this.previous.clear();
  }

  get level(): number {
    return this.lastLevel;
  }

  private colorAt(snapshot: BoardSnapshotView, cell: { x: number; y: number }): string {
    const value = cellValue(snapshot.cells[cell.y * snapshot.dimensions.width + cell.x] ?? 0);
    return (this.theme.cellColors[value] ?? this.theme.cellColors[1]) as string;
  }

  private drawCosmic(ctx: CanvasRenderingContext2D, snapshot: BoardSnapshotView, reducedMotion: boolean, review: boolean): void {
    if (review || snapshot.status !== 'playing') return;
    const warning = snapshot.cosmicWarning;
    if (!warning && this.effects.cosmicImpacts.length === 0) return;
    ctx.save();
    if (warning) this.drawCosmicShot(ctx, warning, snapshot.tick, reducedMotion, 0);
    for (const impact of this.effects.cosmicImpacts) {
      this.drawCosmicShot(ctx, impact.shot, snapshot.tick, reducedMotion, impact.life / 0.25);
    }
    ctx.restore();
  }

  private drawCosmicShot(ctx: CanvasRenderingContext2D, shot: CosmicWarning, tick: number, reducedMotion: boolean, impact: number): void {
    const anchor = shot.cells[0];
    if (!anchor) return;
    const { cell, well, dimensions } = this.layout;
    const color = COSMIC_COLORS[shot.kind];
    const targetX = well.x + (anchor.x + 0.5) * cell;
    const targetY = well.y + (anchor.y - dimensions.visibleTop + 0.5) * cell;
    const progress = Math.max(0, Math.min(1, (tick - shot.warningTick) / Math.max(1, shot.impactTick - shot.warningTick)));
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = Math.max(1.5, cell * 0.06);
    ctx.globalAlpha = impact > 0 ? impact * 0.85 : 0.55 + progress * 0.35;
    for (const position of shot.cells) {
      const left = well.x + position.x * cell;
      const top = well.y + (position.y - dimensions.visibleTop) * cell;
      if (shot.kind === 'laser') {
        ctx.beginPath();
        ctx.moveTo(left + cell * 0.3, top + cell * 0.3);
        ctx.lineTo(left + cell * 0.7, top + cell * 0.7);
        ctx.moveTo(left + cell * 0.7, top + cell * 0.3);
        ctx.lineTo(left + cell * 0.3, top + cell * 0.7);
        ctx.stroke();
      } else {
        ctx.strokeRect(left + cell * 0.2, top + cell * 0.2, cell * 0.6, cell * 0.6);
        ctx.fillRect(left + cell * 0.44, top + cell * 0.32, cell * 0.12, cell * 0.36);
        ctx.fillRect(left + cell * 0.32, top + cell * 0.44, cell * 0.36, cell * 0.12);
      }
    }
    if (reducedMotion) return;
    const originX = shot.fromLeft ? well.x - cell * 1.8 : well.x + well.width + cell * 1.8;
    const originY = Math.max(well.y + cell, targetY - cell * 2);
    const head = impact > 0 ? 1 : progress * progress;
    const tail = impact > 0 ? 0 : Math.max(0, head - 0.16);
    ctx.beginPath();
    ctx.moveTo(originX + (targetX - originX) * tail, originY + (targetY - originY) * tail);
    ctx.lineTo(originX + (targetX - originX) * head, originY + (targetY - originY) * head);
    ctx.lineWidth = Math.max(2, cell * 0.09);
    ctx.stroke();
    if (impact > 0) {
      ctx.beginPath();
      ctx.arc(targetX, targetY, cell * (0.4 + (1 - impact) * 0.8), 0, Math.PI * 2);
      ctx.lineWidth = Math.max(1, cell * 0.05);
      ctx.stroke();
    }
  }

  private remember(snapshot: BoardSnapshotView): void {
    this.lastLevel = snapshot.stats.level;
    this.previous.clear();
    for (const pilot of snapshot.pilots) {
      if (!pilot.active) continue;
      this.previous.set(pilot.playerId, {
        tick: snapshot.tick,
        type: pilot.active.type,
        rotation: pilot.active.rotation,
        projectedOrientation: pilot.active.projectedOrientation,
        x: pilot.active.x,
        y: pilot.active.y,
      });
    }
  }

  /** Interpolates only between consecutive ticks of the same piece, never across a spawn. */
  private interpolatedY(tick: number, pilot: PilotSnapshot, alpha: number): number {
    const active = pilot.active;
    if (!active) return 0;

    const previous = this.previous.get(pilot.playerId);
    if (
      !previous ||
      previous.tick !== tick - 1 ||
      previous.type !== active.type ||
      previous.rotation !== active.rotation ||
      previous.projectedOrientation !== active.projectedOrientation ||
      previous.x !== active.x
    ) {
      return active.y;
    }
    return previous.y + (active.y - previous.y) * alpha;
  }

  private drawField(
    snapshot: BoardSnapshotView,
    alpha: number,
    owner: string | null,
    identifying: readonly string[],
    reducedMotion: boolean,
  ): void {
    const ctx = this.fieldCtx;
    const sprites = this.sprites;
    if (!ctx || !sprites || !this.field) return;

    const { width, visibleHeight, visibleTop } = snapshot.dimensions;
    const scaled = this.layout.cell * this.dpr;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.field.width, this.field.height);

    ctx.strokeStyle = this.theme.gridLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 1; x < width; x++) {
      ctx.moveTo(x * scaled, 0);
      ctx.lineTo(x * scaled, this.field.height);
    }
    for (let y = 1; y < visibleHeight; y++) {
      ctx.moveTo(0, y * scaled);
      ctx.lineTo(this.field.width, y * scaled);
    }
    ctx.stroke();

    for (let y = visibleTop; y < visibleTop + visibleHeight; y++) {
      for (let x = 0; x < width; x++) {
        // The top nibble carries a power, so only the low one names the block.
        const value = cellValue(snapshot.cells[y * width + x] ?? 0);
        if (value === 0) continue;
        this.blitCell(ctx, sprites.blocks[value] as HTMLCanvasElement, x, y, scaled, sprites.pad, visibleTop, visibleHeight);
      }
    }

    this.drawCharged(ctx, snapshot, scaled, visibleTop, visibleHeight);

    this.drawFlashes(ctx, scaled, visibleTop);

    // Nothing to tell apart when a board has one pilot, or when none of them is mine.
    const focus = focusPilot(snapshot, owner);
    // Sharing a well means the piece colour has to say who, not what. Locked cells revert.
    const shared = snapshot.pilots.length > 1;

    snapshot.pilots.forEach((pilot, index) => {
      const active = pilot.active;
      if (!active) return;

      const slot = index % PILOT_COLORS.length;
      const mine = focus === null || pilot.playerId === focus;
      // Asking which piece is mine answers with the tetromino's own colour, not the pilot's.
      const claiming = identifying.includes(pilot.playerId);
      const wobble = claiming && !reducedMotion ? Math.sin(this.identifyPhase * 44) * scaled * 0.09 : 0;

      ctx.save();
      ctx.translate(wobble, 0);

      ctx.globalAlpha = claiming || mine ? 1 : OTHER_PILOT_GHOST_ALPHA;
      const ghost = (
        shared && !claiming ? sprites.pilotGhosts[slot] : sprites.ghosts[PIECES[active.type].value]
      ) as HTMLCanvasElement;
      for (const offset of activeCells(active)) {
        this.blitCell(ctx, ghost, active.x + offset.x, pilot.ghostY + offset.y, scaled, sprites.pad, visibleTop, visibleHeight);
      }

      ctx.globalAlpha = claiming || mine ? 1 : OTHER_PILOT_PIECE_ALPHA;
      const block = (
        shared && !claiming ? sprites.pilotBlocks[slot] : sprites.blocks[PIECES[active.type].value]
      ) as HTMLCanvasElement;
      const y = this.interpolatedY(snapshot.tick, pilot, alpha);
      for (const offset of activeCells(active)) {
        this.blitCell(ctx, block, active.x + offset.x, y + offset.y, scaled, sprites.pad, visibleTop, visibleHeight);
      }

      // A charge is worth spotting while it is still steerable, not only once it lands.
      if (pilot.activePower) {
        for (const offset of activeCells(active)) {
          const screenY = y + offset.y - visibleTop;
          if (screenY < 0 || screenY >= visibleHeight) continue;
          drawPowerGlyph(
            ctx,
            pilot.activePower,
            (active.x + offset.x) * scaled,
            screenY * scaled,
            scaled,
          );
        }
      }

      ctx.restore();
    });

    ctx.globalAlpha = 1;

    this.drawTrails(ctx, scaled, visibleTop);
  }

  /** Pieces pass through each other in coop, so each pilot's piece is tagged. */
  private drawPilotBadges(
    ctx: CanvasRenderingContext2D,
    snapshot: BoardSnapshotView,
    alpha: number,
    owner: string | null,
  ): void {
    const showSeat = snapshot.pilots.length > 1 && this.layout.chrome;
    if (!showSeat && (snapshot.status !== 'playing' || !snapshot.players.some((player) => player.connected === false))) return;
    const focus = focusPilot(snapshot, owner);

    const { cell, well, dimensions } = this.layout;
    const size = Math.max(9, cell * 0.42);
    const padX = size * 0.4;
    const padY = size * 0.22;

    ctx.save();
    ctx.font = `700 ${size}px ui-monospace, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    snapshot.pilots.forEach((pilot, index) => {
      const active = pilot.active;
      if (!active) return;
      const disconnected = snapshot.status === 'playing' &&
        snapshot.players.find((player) => player.id === pilot.playerId)?.connected === false;
      if (!showSeat && !disconnected) return;

      const cells = activeCells(active);
      const y = this.interpolatedY(snapshot.tick, pilot, alpha);
      const left = Math.min(...cells.map((offset) => active.x + offset.x));
      const right = Math.max(...cells.map((offset) => active.x + offset.x)) + 1;
      const top = Math.min(...cells.map((offset) => y + offset.y)) - dimensions.visibleTop;
      const bottom = Math.max(...cells.map((offset) => y + offset.y)) + 1 - dimensions.visibleTop;
      if (bottom <= 0 || top >= dimensions.visibleHeight) return;

      const player = snapshot.players.find((entry) => entry.id === pilot.playerId);
      const text = showSeat ? `P${(player?.seat ?? index) + 1}` : '';
      ctx.globalAlpha = disconnected || focus === null || pilot.playerId === focus ? 1 : OTHER_PILOT_BADGE_ALPHA;
      const textWidth = text ? ctx.measureText(text).width : 0;
      const glyphWidth = disconnected ? size + (text ? padX : 0) : 0;
      const chipWidth = textWidth + glyphWidth + padX * 2;
      const chipHeight = size + padY * 2;
      const chipX = clamp(
        well.x + ((left + right) / 2) * cell - chipWidth / 2,
        well.x,
        well.x + well.width - chipWidth,
      );
      // Sits above the piece, and flips below it rather than leaving the well.
      const above = well.y + top * cell - chipHeight - 2;
      const chipY = clamp(above >= well.y ? above : well.y + bottom * cell + 2,
        well.y, well.y + well.height - chipHeight);

      ctx.fillStyle = 'rgba(6, 2, 20, 0.82)';
      ctx.fillRect(chipX, chipY, chipWidth, chipHeight);
      ctx.fillStyle = PILOT_COLORS[index % PILOT_COLORS.length] as string;
      if (text) ctx.fillText(text, chipX + padX + textWidth / 2, chipY + chipHeight / 2);
      if (disconnected) {
        this.drawDisconnected(ctx, chipX + chipWidth - padX - size, chipY + padY, size);
      }
    });

    ctx.restore();
  }

  private drawDisconnected(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): void {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(size, size);
    ctx.strokeStyle = this.theme.text;
    ctx.lineWidth = 0.12;
    ctx.lineCap = 'round';
    for (const radius of [0.25, 0.48, 0.72]) {
      ctx.beginPath();
      ctx.arc(0.5, 0.85, radius, -Math.PI * 0.75, -Math.PI * 0.25);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(0.08, 0.08);
    ctx.lineTo(0.92, 0.92);
    ctx.stroke();
    ctx.restore();
  }

  private blitCell(
    ctx: CanvasRenderingContext2D,
    sprite: HTMLCanvasElement,
    x: number,
    y: number,
    scaled: number,
    pad: number,
    visibleTop: number,
    visibleHeight: number,
  ): void {
    const screenY = y - visibleTop;
    if (screenY < -2 || screenY > visibleHeight + 1) return;
    ctx.drawImage(sprite, x * scaled - pad, screenY * scaled - pad);
  }

  /** Marks charged cells, with the countdown shown once per charge rather than per cell. */
  private drawCharged(
    ctx: CanvasRenderingContext2D,
    snapshot: BoardSnapshotView,
    scaled: number,
    visibleTop: number,
    visibleHeight: number,
  ): void {
    const charged = snapshot.charged;
    if (!charged || charged.length === 0) return;

    const counted = new Set<string>();

    ctx.save();
    for (const cell of charged) {
      const screenY = cell.y - visibleTop;
      if (screenY < 0 || screenY >= visibleHeight) continue;

      const x = cell.x * scaled;
      const y = screenY * scaled;
      drawPowerGlyph(ctx, cell.power, x, y, scaled);

      const key = `${cell.power}:${cell.placementsLeft}`;
      if (!counted.has(key)) {
        counted.add(key);
        drawChargeCount(ctx, cell.power, cell.placementsLeft, x, y, scaled);
      }
    }
    ctx.restore();
  }

  private drawFlashes(ctx: CanvasRenderingContext2D, scaled: number, visibleTop: number): void {
    if (this.effects.flashes.length === 0 || !this.field) return;

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const flash of this.effects.flashes) {
      const progress = flash.life / flash.maxLife;
      ctx.fillStyle = withAlpha('#ffffff', Math.min(0.85, progress * flash.intensity * 0.7));
      for (const row of flash.rows) {
        ctx.fillRect(0, (row - visibleTop) * scaled, this.field.width, scaled);
      }
    }
    ctx.restore();
  }

  private drawTrails(ctx: CanvasRenderingContext2D, scaled: number, visibleTop: number): void {
    if (this.effects.trails.length === 0) return;

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const trail of this.effects.trails) {
      const progress = trail.life / trail.maxLife;
      for (const cell of trail.cells) {
        const x = cell.x * scaled;
        const bottom = (cell.y - visibleTop) * scaled;
        const top = bottom - trail.distance * scaled;
        const clampedTop = Math.max(top, 0);
        const gradient = ctx.createLinearGradient(0, top, 0, bottom);
        gradient.addColorStop(0, withAlpha('#ffffff', 0));
        gradient.addColorStop(1, withAlpha('#ffffff', 0.35 * progress));
        ctx.fillStyle = gradient;
        ctx.fillRect(x, clampedTop, scaled, bottom - clampedTop);
      }
    }
    ctx.restore();
  }

  /**
   * Normally a single blit. While a combo pulse is live the field is split into
   * R/G/B passes and re-composited with a horizontal offset, a cheap stand-in for
   * true chromatic aberration.
   */
  private compositeField(ctx: CanvasRenderingContext2D): void {
    const field = this.field;
    if (!field) return;

    const { x, y, width, height } = this.layout.well;
    const pulse = this.effects.pulse;

    // Keep the backing outside the additive pulse so scenery stays behind the well.
    ctx.fillStyle = this.theme.wellFill;
    ctx.fillRect(x, y, width, height);

    if (pulse <= 0.01 || !this.splitPulse || !this.scratch || !this.scratchCtx) {
      ctx.drawImage(field, x, y, width, height);
      return;
    }

    const offset = pulse * 3;
    const channels: Array<[string, number]> = [
      ['#ff0000', -offset],
      ['#00ff00', 0],
      ['#0000ff', offset],
    ];

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const [tint, shift] of channels) {
      const scratchCtx = this.scratchCtx;
      scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
      scratchCtx.globalCompositeOperation = 'source-over';
      scratchCtx.clearRect(0, 0, this.scratch.width, this.scratch.height);
      scratchCtx.drawImage(field, 0, 0);
      scratchCtx.globalCompositeOperation = 'multiply';
      scratchCtx.fillStyle = tint;
      scratchCtx.fillRect(0, 0, this.scratch.width, this.scratch.height);
      scratchCtx.globalCompositeOperation = 'destination-in';
      scratchCtx.drawImage(field, 0, 0);
      ctx.drawImage(this.scratch, x + shift, y, width, height);
    }
    ctx.restore();
  }

  /** The outer streak glow; the renderer draws every board's first, clipped out of all wells. */
  drawGlow(ctx: CanvasRenderingContext2D, frame: BoardFrame, wellEffects: boolean, reducedMotion: boolean): void {
    const heat = wellEffects ? frame.heat ?? 0 : 0;
    const glow = heatGlow(heat);
    if (glow > 0) this.drawHeatGlow(ctx, heat, glow, reducedMotion);
  }

  /** Layered outlines instead of shadowBlur, so a hot well costs four strokes. */
  private drawHeatGlow(ctx: CanvasRenderingContext2D, heat: number, glow: number, reducedMotion: boolean): void {
    const { x, y, width, height } = this.layout.well;
    const breathe = heatBreathe(heat, this.identifyPhase, reducedMotion);
    ctx.save();
    ctx.strokeStyle = heatColor(heat);
    for (let index = 0; index < this.glowLayers; index++) {
      const [spread, strength, lineWidth] = HEAT_GLOW_LAYERS[index]!;
      ctx.globalAlpha = strength * glow * breathe;
      ctx.lineWidth = lineWidth;
      ctx.strokeRect(x - 1 - spread, y - 1 - spread, width + 2 + spread * 2, height + 2 + spread * 2);
    }
    ctx.restore();
  }

  /** Heat rising from the floor of the well, added over the stack. */
  private drawHeatWash(ctx: CanvasRenderingContext2D, heat: number, glow: number): void {
    const { x, y, width, height } = this.layout.well;
    const color = heatColor(heat);
    const top = y + height * (1 - HEAT_WASH_HEIGHT);
    const key = `${color}|${top}|${y + height}`;
    if (this.wash?.key !== key) {
      const gradient = ctx.createLinearGradient(0, y + height, 0, top);
      gradient.addColorStop(0, color);
      gradient.addColorStop(1, withAlpha(color, 0));
      this.wash = { key, gradient };
    }
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = HEAT_WASH_ALPHA * glow;
    ctx.fillStyle = this.wash.gradient;
    ctx.fillRect(x, top, width, y + height - top);
    ctx.restore();
  }

  private updateEmbers(delta: number, heat: number): void {
    const step = Math.min(delta, 0.05);
    const { dimensions } = this.layout;
    for (let index = this.embers.length - 1; index >= 0; index--) {
      const ember = this.embers[index]!;
      ember.life -= step;
      if (ember.life <= 0) {
        this.embers[index] = this.embers[this.embers.length - 1]!;
        this.embers.pop();
        continue;
      }
      ember.x += ember.vx * step;
      ember.y += ember.vy * step;
    }
    if (heat <= 0) {
      this.emberDebt = 0;
      return;
    }
    this.emberDebt += step * EMBER_RATE * heat;
    const cap = Math.ceil(MAX_EMBERS * this.effectBudget);
    while (this.emberDebt >= 1) {
      this.emberDebt--;
      if (this.embers.length >= cap) continue;
      const maxLife = EMBER_LIFE_MIN + Math.random() * EMBER_LIFE_SPREAD;
      this.embers.push({
        x: Math.random() * dimensions.width,
        y: dimensions.visibleHeight + Math.random() * 0.5,
        vx: (Math.random() - 0.5) * 1.5,
        vy: -(3 + Math.random() * 4 + heat * 5),
        life: maxLife,
        maxLife,
        size: 0.1 + Math.random() * 0.18,
      });
    }
  }

  private drawEmbers(ctx: CanvasRenderingContext2D, heat: number): void {
    if (this.embers.length === 0) return;
    const { cell, well } = this.layout;
    ctx.save();
    ctx.beginPath();
    ctx.rect(well.x, well.y, well.width, well.height);
    ctx.clip();
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = heatColor(Math.max(heat, 0.35));
    for (const ember of this.embers) {
      const size = ember.size * cell;
      ctx.globalAlpha = Math.min(0.9, (1.8 * ember.life) / ember.maxLife);
      ctx.fillRect(well.x + ember.x * cell - size / 2, well.y + ember.y * cell - size / 2, size, size);
    }
    ctx.restore();
  }

  private drawWellFrame(ctx: CanvasRenderingContext2D, heat: number, glow: number): void {
    const { x, y, width, height } = this.layout.well;
    ctx.save();
    ctx.strokeStyle = this.theme.background;
    ctx.lineWidth = 4;
    ctx.strokeRect(x - 1, y - 1, width + 2, height + 2);
    ctx.strokeStyle = this.theme.wellBorder;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x - 1, y - 1, width + 2, height + 2);
    if (glow > 0) {
      ctx.globalAlpha = glow;
      ctx.strokeStyle = heatColor(heat);
      ctx.strokeRect(x - 1, y - 1, width + 2, height + 2);
    }
    ctx.restore();
  }

  /** Marks a board that is out, so the others can be seen playing on. */
  private drawStatusOverlay(
    ctx: CanvasRenderingContext2D,
    frame: BoardFrame,
    review: boolean,
    labels?: RendererLabels,
  ): void {
    const { snapshot, rank } = frame;

    if (snapshot.status === 'playing') return;

    // The veil is what hides the stack the player wants to study.
    if (review) return;

    const { x, y, width, height } = this.layout.well;
    const out = isEliminationReason(snapshot.endReason);
    const size = Math.max(14, this.layout.cell * 1.4);
    const centerX = x + width / 2;
    const centerY = y + height / 2;

    ctx.save();
    ctx.fillStyle = 'rgba(6, 2, 20, 0.68)';
    ctx.fillRect(x, y, width, height);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = out ? this.theme.textDim : this.theme.text;
    ctx.font = `700 ${size}px ui-monospace, monospace`;
    ctx.fillText(out ? labels?.knockout ?? 'KO' : labels?.done ?? 'DONE', centerX, rank === null ? centerY : centerY - size * 0.4, width * 0.9);

    if (rank !== null) {
      ctx.fillStyle = this.theme.textDim;
      ctx.font = `600 ${size * 0.5}px ui-monospace, monospace`;
      ctx.fillText(`#${rank}`, centerX, centerY + size * 0.5);
    }
    ctx.restore();
  }

  private drawParticles(ctx: CanvasRenderingContext2D): void {
    const particles = this.effects.particles;
    if (particles.length === 0) return;

    const { cell, well, dimensions } = this.layout;
    ctx.save();
    ctx.beginPath();
    ctx.rect(well.x, well.y, well.width, well.height);
    ctx.clip();
    ctx.globalCompositeOperation = 'lighter';

    for (const particle of particles) {
      const alpha = Math.max(0, particle.life / particle.maxLife);
      const size = particle.size * cell;
      ctx.fillStyle = withAlpha(particle.color, alpha);
      ctx.fillRect(
        well.x + particle.x * cell - size / 2,
        well.y + (particle.y - dimensions.visibleTop) * cell - size / 2,
        size,
        size,
      );
    }
    ctx.restore();
  }

  /**
   * Lines already sent and waiting to land. Drawn a segment per line rather than as one bar,
   * so the count reads at a glance instead of having to be judged from a height.
   */
  private drawIncoming(ctx: CanvasRenderingContext2D, snapshot: BoardSnapshotView): void {
    const { garbage, cell, dimensions } = this.layout;
    if (garbage.width === 0) return;

    const queued = Math.min(snapshot.garbageQueue, dimensions.visibleHeight);

    ctx.save();
    ctx.globalAlpha = 0.4;
    ctx.strokeStyle = this.theme.wellBorder;
    ctx.lineWidth = 1;
    ctx.strokeRect(garbage.x + 0.5, garbage.y + 0.5, garbage.width - 1, garbage.height - 1);
    ctx.restore();

    if (queued === 0) return;

    const gap = Math.max(1, Math.round(cell * 0.12));
    ctx.save();
    // Urgent once it is deep enough to bury a piece.
    ctx.fillStyle = queued >= 4 ? this.theme.danger : this.theme.warning;
    ctx.shadowColor = ctx.fillStyle;
    ctx.shadowBlur = cell * 0.35;

    for (let line = 0; line < queued; line++) {
      const height = cell - gap;
      const y = garbage.y + garbage.height - (line + 1) * cell + gap / 2;
      ctx.fillRect(garbage.x, y, garbage.width, height);
    }
    ctx.restore();
  }

  private drawPanels(ctx: CanvasRenderingContext2D, snapshot: BoardSnapshotView): void {
    const sheet = this.sprites;
    if (!sheet || !this.layout.chrome) return;

    const { previewCell, slotCells, slotGapCells, nextCount } = this.layout;

    snapshot.pilots.forEach((pilot, index) => {
      const panels = this.layout.pilots[index];
      if (!panels) return;

      this.drawSlotFrame(ctx, panels.hold.x, panels.hold.y, slotCells * previewCell, panels.hold.height);
      if (pilot.hold) {
        this.drawPreviewPiece(
          ctx,
          sheet,
          pilot.hold,
          panels.hold.x,
          panels.hold.y,
          previewCell,
          pilot.holdLocked ? 0.3 : 1,
          pilot.holdPower,
        );
      }

      const step = previewCell * (slotCells + slotGapCells);
      pilot.next.slice(0, nextCount).forEach((piece, slot) => {
        const slotX = panels.next.x + slot * step;
        const cellSize = previewCell * (slot === 0 ? 1 : 0.82);
        const inset = (previewCell * slotCells - cellSize * slotCells) / 2;

        this.drawSlotFrame(ctx, slotX, panels.next.y, slotCells * previewCell, panels.next.height);
        this.drawPreviewPiece(
          ctx,
          sheet,
          piece.type,
          slotX + inset,
          panels.next.y + (panels.next.height - cellSize * 2) / 2,
          cellSize,
          slot === 0 ? 1 : 0.62,
          piece.power,
        );
      });
    });
  }

  private drawSlotFrame(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    width: number,
    height: number,
  ): void {
    ctx.save();
    ctx.fillStyle = 'rgba(10, 4, 32, 0.35)';
    ctx.strokeStyle = 'rgba(157, 75, 255, 0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, Math.max(2, this.layout.previewCell * 0.25));
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  /** Centres the piece inside a fixed four-by-two slot so pieces never overlap. */
  private drawPreviewPiece(
    ctx: CanvasRenderingContext2D,
    sheet: SpriteSheet,
    type: PieceType,
    slotX: number,
    slotY: number,
    cellSize: number,
    alpha: number,
    power: PowerId | null = null,
  ): void {
    const { cells, minX, minY, width: pieceWidth, height: pieceHeight } = previewGeometry(type);

    const offsetX = (this.layout.slotCells - pieceWidth) / 2 - minX;
    const offsetY = (2 - pieceHeight) / 2 - minY;

    const sprite = sheet.blocks[PIECES[type].value] as HTMLCanvasElement;
    const scale = cellSize / sheet.cell;
    const drawSize = sheet.size * scale;
    const pad = sheet.pad * scale;

    ctx.save();
    ctx.globalAlpha = alpha;
    for (const cell of cells) {
      const x = slotX + (cell.x + offsetX) * cellSize;
      const y = slotY + (cell.y + offsetY) * cellSize;
      ctx.drawImage(sprite, x - pad, y - pad, drawSize, drawSize);

      if (power) drawPowerGlyph(ctx, power, x, y, cellSize);
    }
    ctx.restore();
  }
}
