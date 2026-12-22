import type { Cell } from '@neonfall/core/engine/pieces';
import { COSMIC_COLORS, type FxEvent } from '../fx';
import type { CosmicWarning } from '@neonfall/core/engine/cosmic';

export interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
}

interface Flash {
  rows: readonly number[];
  life: number;
  maxLife: number;
  intensity: number;
}

interface Trail {
  cells: readonly Cell[];
  distance: number;
  life: number;
  maxLife: number;
}

const MAX_PARTICLES = 420;
const TICK_SECONDS = 1 / 60;

export type ColorResolver = (cell: Cell) => string;

/**
 * Holds the decaying visual state that effects produce. Kept separate from the
 * renderer so it can be reasoned about and reset independently of the canvas.
 */
export class EffectState {
  shakeMagnitude = 0;
  shakeLife = 0;
  shakeMaxLife = 0;
  pulse = 0;
  surge = 0;
  /** Fraction of the particle cap allowed; lowered when frames run late. */
  particleBudget = 1;

  readonly flashes: Flash[] = [];
  readonly trails: Trail[] = [];
  readonly particles: Particle[] = [];
  readonly cosmicImpacts: Array<{ shot: CosmicWarning; life: number }> = [];

  reset(): void {
    this.shakeMagnitude = 0;
    this.shakeLife = 0;
    this.shakeMaxLife = 0;
    this.pulse = 0;
    this.surge = 0;
    this.flashes.length = 0;
    this.trails.length = 0;
    this.particles.length = 0;
    this.cosmicImpacts.length = 0;
  }

  ingest(fx: readonly FxEvent[], resolveColor: ColorResolver, reducedMotion: boolean): void {
    for (const effect of fx) {
      switch (effect.kind) {
        case 'cosmicImpact': {
          if (this.cosmicImpacts.length === 4) this.cosmicImpacts.shift();
          this.cosmicImpacts.push({ shot: effect.shot, life: 0.25 });
          if (!reducedMotion) this.spawnCellParticles(effect.cells, () => COSMIC_COLORS[effect.shot.kind], 0.65);
          break;
        }
        case 'shake': {
          if (reducedMotion) break;
          const duration = effect.durationTicks * TICK_SECONDS;
          if (effect.magnitude >= this.shakeMagnitude) {
            this.shakeMagnitude = effect.magnitude;
            this.shakeMaxLife = duration;
            this.shakeLife = duration;
          }
          break;
        }
        case 'lineFlash': {
          this.flashes.push({
            rows: effect.rows,
            intensity: effect.intensity,
            life: 0.3,
            maxLife: 0.3,
          });
          this.spawnRowParticles(effect.rows, resolveColor, effect.intensity);
          break;
        }
        case 'burst': {
          this.spawnCellParticles(effect.cells, resolveColor, effect.power);
          break;
        }
        case 'trail': {
          this.trails.push({
            cells: effect.cells,
            distance: effect.distance,
            life: 0.22,
            maxLife: 0.22,
          });
          break;
        }
        case 'pulse': {
          if (!reducedMotion) this.pulse = Math.max(this.pulse, effect.strength);
          break;
        }
        case 'levelSurge': {
          this.surge = 1;
          break;
        }
      }
    }
  }

  private push(particle: Particle): void {
    if (this.particles.length >= Math.ceil(MAX_PARTICLES * this.particleBudget)) return;
    this.particles.push(particle);
  }

  private spawnCellParticles(
    cells: readonly Cell[],
    resolveColor: ColorResolver,
    power: number,
  ): void {
    const count = Math.round(3 + power * 6);
    for (const cell of cells) {
      const color = resolveColor(cell);
      for (let i = 0; i < count; i++) {
        this.push({
          x: cell.x + Math.random(),
          y: cell.y + Math.random(),
          vx: (Math.random() - 0.5) * 6 * power,
          vy: -Math.random() * 6 * power,
          life: 0.35 + Math.random() * 0.35,
          maxLife: 0.7,
          size: 0.08 + Math.random() * 0.14,
          color,
        });
      }
    }
  }

  private spawnRowParticles(
    rows: readonly number[],
    resolveColor: ColorResolver,
    intensity: number,
  ): void {
    for (const row of rows) {
      for (let x = 0; x < 10; x++) {
        const color = resolveColor({ x, y: row });
        const count = Math.round(2 * intensity);
        for (let i = 0; i < count; i++) {
          this.push({
            x: x + Math.random(),
            y: row + Math.random(),
            vx: (Math.random() - 0.5) * 14 * intensity,
            vy: (Math.random() - 0.5) * 9 * intensity,
            life: 0.4 + Math.random() * 0.5,
            maxLife: 0.9,
            size: 0.1 + Math.random() * 0.2,
            color,
          });
        }
      }
    }
  }

  update(delta: number): void {
    const step = Math.min(delta, 0.05);

    if (this.shakeLife > 0) {
      this.shakeLife = Math.max(0, this.shakeLife - step);
      if (this.shakeLife === 0) this.shakeMagnitude = 0;
    }

    this.pulse = Math.max(0, this.pulse - step * 3);
    this.surge = Math.max(0, this.surge - step * 1.2);

    for (let index = this.cosmicImpacts.length - 1; index >= 0; index--) {
      const impact = this.cosmicImpacts[index];
      impact.life -= step;
      if (impact.life <= 0) this.cosmicImpacts.splice(index, 1);
    }

    for (let i = this.flashes.length - 1; i >= 0; i--) {
      const flash = this.flashes[i] as Flash;
      flash.life -= step;
      if (flash.life <= 0) this.flashes.splice(i, 1);
    }

    for (let i = this.trails.length - 1; i >= 0; i--) {
      const trail = this.trails[i] as Trail;
      trail.life -= step;
      if (trail.life <= 0) this.trails.splice(i, 1);
    }

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const particle = this.particles[i] as Particle;
      particle.life -= step;
      if (particle.life <= 0) {
        this.particles.splice(i, 1);
        continue;
      }
      particle.x += particle.vx * step;
      particle.y += particle.vy * step;
      particle.vy += 22 * step;
      particle.vx *= 1 - 1.5 * step;
    }
  }

  /** Current shake offset in cell-independent pixels. */
  shakeOffset(): { x: number; y: number } {
    if (this.shakeLife <= 0 || this.shakeMaxLife <= 0) return { x: 0, y: 0 };
    const strength = this.shakeMagnitude * (this.shakeLife / this.shakeMaxLife);
    return {
      x: (Math.random() - 0.5) * 2 * strength,
      y: (Math.random() - 0.5) * 2 * strength,
    };
  }
}
