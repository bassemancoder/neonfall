import type { BoardFrame } from '../Renderer';
import type { Rect } from '../layout';
import { heatColor } from './heatColor';

interface Rocket { x: number; y: number; vy: number; burstY: number; color: string; heat: number }
interface Spark { x: number; y: number; vx: number; vy: number; life: number; maxLife: number; size: number; color: string }

const MAX_ROCKETS = 16;
const MAX_SPARKS = 1260;
const SPARKS_PER_BURST = 43;
const GRAVITY = 80;
const DRAG = 0.9;
const SIDE_REACH = 180;
/** Seconds a spark lives: at least the minimum, plus up to the spread. */
const SPARK_LIFE_MIN = 1.8;
const SPARK_LIFE_SPREAD = 1.4;
const ON_FIRE = 0.85;
/** Heat from which line clears and the steady launches begin. */
const FIREWORKS_START = 0.3;
/** Seconds between steady launches at the start heat, shrinking to the fastest at full heat. */
const AUTO_SLOWEST_SECONDS = 2.4;
const AUTO_FASTEST_SECONDS = 0.5;
const SPARK_COLORS = ['#ffffff', '#ffe066', '#ff5ad1', '#22f0ff', '#b6ff3a'] as const;

function pick<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)]!;
}

/** Order does not matter, so a dead entry takes the last one's place instead of shifting the rest. */
function swapRemove<T>(items: T[], index: number): void {
  items[index] = items[items.length - 1]!;
  items.pop();
}

/** Streak fireworks behind the wells; purely cosmetic. */
export class Celebration {
  private readonly rockets: Rocket[] = [];
  private readonly sparks: Spark[] = [];
  private autoTimer = 0;
  /** Fraction of the rocket and spark caps allowed, lowered for crowded or small screens. */
  budget = 1;

  get sparkCount(): number {
    return this.sparks.length;
  }

  get rocketCount(): number {
    return this.rockets.length;
  }

  reset(): void {
    this.rockets.length = 0;
    this.sparks.length = 0;
    this.autoTimer = 0;
  }

  update(delta: number, boards: readonly BoardFrame[], wells: readonly Rect[], width: number, height: number): void {
    const step = Math.min(delta, 0.05);

    let hottest = 0;
    let hottestIndex = 0;
    boards.forEach((board, index) => {
      if (board.subtleHeat) return;
      const heat = board.heat ?? 0;
      if (heat > hottest) {
        hottest = heat;
        hottestIndex = index;
      }
      const well = wells[index];
      for (const fx of board.fx) {
        if (fx.kind === 'streak') {
          for (let rocket = 0; rocket < 1 + fx.tier * 2; rocket++) this.launch(well, width, height, Math.max(heat, fx.tier / 3));
        } else if (fx.kind === 'lineFlash' && heat >= FIREWORKS_START) {
          this.launch(well, width, height, heat);
          if (heat >= ON_FIRE || fx.rows.length >= 4) this.launch(well, width, height, heat);
        }
      }
    });

    if (hottest >= FIREWORKS_START) {
      const build = Math.min(1, (hottest - FIREWORKS_START) / (1 - FIREWORKS_START));
      this.autoTimer += step;
      if (this.autoTimer >= AUTO_SLOWEST_SECONDS - (AUTO_SLOWEST_SECONDS - AUTO_FASTEST_SECONDS) * build) {
        this.autoTimer = 0;
        this.launch(wells[hottestIndex], width, height, hottest);
      }
    } else {
      this.autoTimer = 0;
    }

    for (let index = this.rockets.length - 1; index >= 0; index--) {
      const rocket = this.rockets[index]!;
      rocket.y += rocket.vy * step;
      if (rocket.y <= rocket.burstY) {
        swapRemove(this.rockets, index);
        this.burst(rocket);
      }
    }
    for (let index = this.sparks.length - 1; index >= 0; index--) {
      const spark = this.sparks[index]!;
      spark.life -= step;
      if (spark.life <= 0) {
        swapRemove(this.sparks, index);
        continue;
      }
      spark.vx -= spark.vx * DRAG * step;
      spark.vy += (GRAVITY - spark.vy * DRAG) * step;
      spark.x += spark.vx * step;
      spark.y += spark.vy * step;
    }
  }

  drawFireworks(ctx: CanvasRenderingContext2D): void {
    if (this.rockets.length === 0 && this.sparks.length === 0) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const rocket of this.rockets) {
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = rocket.color;
      ctx.fillRect(rocket.x - 1.5, rocket.y - 1.5, 3, 3);
      ctx.globalAlpha = 0.35;
      ctx.fillRect(rocket.x - 0.75, rocket.y, 1.5, 14);
    }
    for (const spark of this.sparks) {
      // Full brightness for the first half of its life, then a fade.
      ctx.globalAlpha = Math.min(1, (2 * spark.life) / spark.maxLife);
      ctx.fillStyle = spark.color;
      ctx.fillRect(spark.x - spark.size / 2, spark.y - spark.size / 2, spark.size, spark.size);
    }
    ctx.restore();
  }

  /** Launches beside a well where there is room, so the bursts frame play rather than cover it. */
  private launch(well: Rect | undefined, width: number, height: number, heat: number): void {
    if (this.rockets.length >= Math.ceil(MAX_ROCKETS * this.budget)) return;
    let x = Math.random() * width;
    if (well) {
      const left = Math.min(well.x, SIDE_REACH);
      const right = Math.min(width - (well.x + well.width), SIDE_REACH);
      const useLeft = right < 24 || (left >= 24 && Math.random() < 0.5);
      if (useLeft && left >= 24) x = well.x - 12 - Math.random() * (left - 12);
      else if (right >= 24) x = well.x + well.width + 12 + Math.random() * (right - 12);
    }
    this.rockets.push({
      x,
      y: height + 4,
      vy: -height * (0.9 + Math.random() * 0.5),
      burstY: height * (0.12 + Math.random() * 0.35),
      color: heatColor(heat),
      heat,
    });
  }

  private burst(rocket: Rocket): void {
    const main = heatColor(rocket.heat);
    const accent = pick(SPARK_COLORS);
    const speed = 90 + rocket.heat * 120;
    const cap = Math.ceil(MAX_SPARKS * this.budget);
    for (let index = 0; index < SPARKS_PER_BURST && this.sparks.length < cap; index++) {
      const angle = (index / SPARKS_PER_BURST) * Math.PI * 2 + Math.random() * 0.2;
      const velocity = speed * (0.55 + Math.random() * 0.45);
      const maxLife = SPARK_LIFE_MIN + Math.random() * SPARK_LIFE_SPREAD;
      this.sparks.push({
        x: rocket.x,
        y: rocket.y,
        vx: Math.cos(angle) * velocity,
        vy: Math.sin(angle) * velocity,
        life: maxLife,
        maxLife,
        size: 2 + Math.random() * 1.5,
        color: index % 3 === 0 ? accent : main,
      });
    }
  }
}
