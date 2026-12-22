import { pieceCells, type PieceType } from '@neonfall/core/engine/pieces';

/** Sprite tile edge, cell pitch and block inset shared by the baked sprites and their collision shapes. */
export const TILE_SIZE = 200;
export const CELL_SIZE = 42;
export const CELL_INSET = 3;
/** Collision half-extent in tile pixels: the 36px block plus half its 1.5px outline. */
const CELL_HALF = 18.75;

export const SHAPES: readonly PieceType[] = ['I', 'J', 'L', 'O', 'S', 'T', 'Z'];
export const FLOATING_PIECES = [
  { tile: 5, x: 0.08, y: 0.08, scale: 1.05, speed: 0.012, angle: -0.2 },
  { tile: 2, x: 0.9, y: 0.22, scale: 0.9, speed: 0.018, angle: 0.18 },
  { tile: 0, x: 0.18, y: 0.63, scale: 1.15, speed: 0.014, angle: -0.45 },
  { tile: 4, x: 0.82, y: 0.73, scale: 1.2, speed: 0.011, angle: 0.28 },
  { tile: 3, x: 0.03, y: 0.94, scale: 0.85, speed: 0.02, angle: 0.12 },
  { tile: 6, x: 0.97, y: 0.47, scale: 0.8, speed: 0.016, angle: -0.32 },
] as const;

const SWAY_RATE = 0.22;
const SWAY_WIDTH = 0.045;
const TILT_RATE = 0.18;
const TILT_RANGE = 0.12;

/** Integration step and the most time one call may simulate, so hidden tabs never replay a burst. */
const MAX_SUBSTEP = 1 / 30;
const MAX_CATCH_UP = 0.25;
/** Sideways and tilt offsets return to the original path through critically damped springs (rad/s). */
const LANE_RETURN = 0.35;
const TILT_RETURN = 0.9;
/** Vertical speed relaxes back to each piece's own drift (per second). */
const DRIFT_RETURN = 0.4;
const RESTITUTION = 0.8;
/** Approach speeds below this (px/s) settle without bouncing, so resting contact never chatters. */
const BOUNCE_SLOP = 2;
const PENETRATION_SLOP = 0.25;
const CORRECTION_RATE = 0.6;
/** Overlaps from re-entry or resize separate gently rather than popping apart. */
const MAX_CORRECTION = 1.5;
const MAX_OFFSET_SPEED = 60;
const MAX_SPIN = 1.2;
const MAX_TILT = 1;
/** How much each contact normal leans toward the line between the two piece centers. */
const ROUNDING = 0.6;
/** Sideways weighting of that center line, since pieces share near-vertical lanes. */
const SIDE_BIAS = 2.5;
/** Below this agreement between block normals, separation falls back to the center line. */
const COHERENCE = 0.5;
const SEPARATION_PASSES = 24;
/** Overlaps deeper than this share of a block's half-size separate without a rebound. */
const DEEP_OVERLAP = 0.25;

/** Top-left corner of each block in its sprite tile, exactly as the sprite is baked. */
export function spriteCells(type: PieceType): readonly { x: number; y: number }[] {
  const cells = pieceCells(type, 0);
  const left = Math.min(...cells.map(offset => offset.x));
  const top = Math.min(...cells.map(offset => offset.y));
  const width = Math.max(...cells.map(offset => offset.x)) - left + 1;
  const height = Math.max(...cells.map(offset => offset.y)) - top + 1;
  const x = (TILE_SIZE - width * CELL_SIZE) / 2;
  const y = (TILE_SIZE - height * CELL_SIZE) / 2;
  return cells.map(offset => ({ x: x + (offset.x - left) * CELL_SIZE, y: y + (offset.y - top) * CELL_SIZE }));
}

export function floatingBaseSize(width: number): number {
  return Math.max(220, Math.min(360, width * 0.32));
}

/** A rigid sprite: four squares at its block centers, sharing its rotation. */
export interface Body {
  x: number;
  y: number;
  angle: number;
  cos: number;
  sin: number;
  vx: number;
  vy: number;
  spin: number;
  invMass: number;
  invInertia: number;
  /** Half the side of each block square. */
  cellHalf: number;
  /** Bounding circle around every block square. */
  bound: number;
  readonly local: Float64Array;
  readonly world: Float64Array;
}

/** `nx/ny` steers the rebound; `gx/gy` is the true separating axis used to remove overlap. */
export interface Contact {
  nx: number;
  ny: number;
  gx: number;
  gy: number;
  px: number;
  py: number;
  depth: number;
}

export function createBody(type: PieceType, size: number): Body {
  const body: Body = {
    x: 0, y: 0, angle: 0, cos: 1, sin: 0, vx: 0, vy: 0, spin: 0, invMass: 0, invInertia: 0, cellHalf: 0, bound: 0,
    local: new Float64Array(8), world: new Float64Array(8),
  };
  shapeBody(body, type, size);
  return body;
}

function shapeBody(body: Body, type: PieceType, size: number): void {
  const scale = size / TILE_SIZE;
  const center = TILE_SIZE / 2;
  const half = CELL_SIZE / 2;
  let farthest = 0;
  let spread = 0;
  spriteCells(type).forEach((cell, index) => {
    const x = (cell.x + half - center) * scale;
    const y = (cell.y + half - center) * scale;
    body.local[index * 2] = x;
    body.local[index * 2 + 1] = y;
    farthest = Math.max(farthest, Math.hypot(x, y));
    spread += x * x + y * y;
  });
  const mass = (size / 100) ** 2;
  body.cellHalf = CELL_HALF * scale;
  body.bound = farthest + body.cellHalf * Math.SQRT2;
  body.invMass = 1 / mass;
  body.invInertia = 1 / (mass * (spread / 4 + body.cellHalf * body.cellHalf * 2 / 3));
  placeBody(body, body.x, body.y, body.angle);
}

export function placeBody(body: Body, x: number, y: number, angle: number): void {
  body.x = x;
  body.y = y;
  body.angle = angle;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  body.cos = cos;
  body.sin = sin;
  for (let index = 0; index < 8; index += 2) {
    const lx = body.local[index]!;
    const ly = body.local[index + 1]!;
    body.world[index] = x + lx * cos - ly * sin;
    body.world[index + 1] = y + lx * sin + ly * cos;
  }
}

/**
 * Separating-axis test between every pair of block squares, weighted by depth, so a flat centered hit
 * has a centered contact point (no spin) while a corner hit is off-center. Normals point from `a` to `b`.
 */
export function findContact(a: Body, b: Body, out: Contact): number {
  const centerX = b.x - a.x;
  const centerY = b.y - a.y;
  const reach = a.bound + b.bound;
  if (centerX * centerX + centerY * centerY >= reach * reach) return 0;
  // A square's extent along the other's axes grows with their relative rotation.
  const relativeCos = Math.abs(a.cos * b.cos + a.sin * b.sin);
  const relativeSin = Math.abs(a.sin * b.cos - a.cos * b.sin);
  const alongA = a.cellHalf + b.cellHalf * (relativeCos + relativeSin);
  const alongB = b.cellHalf + a.cellHalf * (relativeCos + relativeSin);
  const near = (a.cellHalf + b.cellHalf) * Math.SQRT2;
  let gx = 0;
  let gy = 0;
  let px = 0;
  let py = 0;
  let weight = 0;
  let depth = 0;
  for (let i = 0; i < 8; i += 2) {
    const ax = a.world[i]!;
    const ay = a.world[i + 1]!;
    for (let j = 0; j < 8; j += 2) {
      const dx = b.world[j]! - ax;
      const dy = b.world[j + 1]! - ay;
      if (dx * dx + dy * dy >= near * near) continue;
      const onAu = dx * a.cos + dy * a.sin;
      const onAv = dy * a.cos - dx * a.sin;
      const onBu = dx * b.cos + dy * b.sin;
      const onBv = dy * b.cos - dx * b.sin;
      let penetration = alongA - Math.abs(onAu);
      let axisX = a.cos;
      let axisY = a.sin;
      let side = onAu;
      const overlapAv = alongA - Math.abs(onAv);
      if (overlapAv < penetration) {
        penetration = overlapAv;
        axisX = -a.sin;
        axisY = a.cos;
        side = onAv;
      }
      const overlapBu = alongB - Math.abs(onBu);
      if (overlapBu < penetration) {
        penetration = overlapBu;
        axisX = b.cos;
        axisY = b.sin;
        side = onBu;
      }
      const overlapBv = alongB - Math.abs(onBv);
      if (overlapBv < penetration) {
        penetration = overlapBv;
        axisX = -b.sin;
        axisY = b.cos;
        side = onBv;
      }
      if (penetration <= 0) continue;
      const along = side < 0 ? -penetration : penetration;
      gx += axisX * along;
      gy += axisY * along;
      px += (ax + dx / 2) * penetration;
      py += (ay + dy / 2) * penetration;
      weight += penetration;
      if (penetration > depth) depth = penetration;
    }
  }
  if (weight === 0) return 0;
  let length = Math.hypot(gx, gy);
  if (length < COHERENCE * weight) {
    // Deep or interlocked overlaps give conflicting block normals; the center line always separates.
    gx = centerX;
    gy = centerY;
    length = Math.hypot(gx, gy);
    if (length < 1e-6) {
      gx = 0;
      gy = 1;
      length = 1;
    }
  }
  gx /= length;
  gy /= length;
  let nx = gx;
  let ny = gy;
  const sideX = centerX * SIDE_BIAS;
  const centers = Math.hypot(sideX, centerY);
  if (centers > 1e-6) {
    // Lean on the (sideways-biased) center line so stacked pieces glance aside and slide past.
    nx += sideX / centers * ROUNDING;
    ny += centerY / centers * ROUNDING;
    const leaned = Math.hypot(nx, ny);
    if (leaned > 1e-6 && nx * gx + ny * gy > 0) {
      nx /= leaned;
      ny /= leaned;
    } else {
      nx = gx;
      ny = gy;
    }
  }
  out.nx = nx;
  out.ny = ny;
  out.gx = gx;
  out.gy = gy;
  out.px = px / weight;
  out.py = py / weight;
  out.depth = depth;
  return depth;
}

/** Applies a rebound impulse at the contact point when the bodies approach; returns its magnitude. */
export function resolveImpact(a: Body, b: Body, contact: Contact): number {
  const { nx, ny } = contact;
  const rax = contact.px - a.x;
  const ray = contact.py - a.y;
  const rbx = contact.px - b.x;
  const rby = contact.py - b.y;
  const relativeX = b.vx - b.spin * rby - (a.vx - a.spin * ray);
  const relativeY = b.vy + b.spin * rbx - (a.vy + a.spin * rax);
  const approach = relativeX * nx + relativeY * ny;
  if (approach >= 0) return 0;
  const restitution = -approach > BOUNCE_SLOP ? RESTITUTION : 0;
  const leverA = rax * ny - ray * nx;
  const leverB = rbx * ny - rby * nx;
  const resistance = a.invMass + b.invMass + leverA * leverA * a.invInertia + leverB * leverB * b.invInertia;
  const impulse = -(1 + restitution) * approach / resistance;
  a.vx -= impulse * nx * a.invMass;
  a.vy -= impulse * ny * a.invMass;
  a.spin -= leverA * impulse * a.invInertia;
  b.vx += impulse * nx * b.invMass;
  b.vy += impulse * ny * b.invMass;
  b.spin += leverB * impulse * b.invInertia;
  return impulse;
}

interface Floater extends Body {
  readonly index: number;
  size: number;
  /** Sideways and tilt offsets from the original analytic path, with their rates. */
  offsetX: number;
  offsetSpeed: number;
  tilt: number;
  tiltSpeed: number;
  pathVx: number;
  pathSpin: number;
}

function clamp(value: number, limit: number): number {
  return value > limit ? limit : value < -limit ? -limit : value;
}

/**
 * Cosmetic motion for the floating background pieces: each keeps its original drift, sway and tilt,
 * and touching pieces exchange small rebound impulses that ease back onto that path. Bounded work:
 * 15 bounding-circle checks plus, only for close pairs, 16 block-square tests each step, with no allocation.
 */
export class BackgroundMotion {
  private readonly floaters: Floater[] = FLOATING_PIECES.map((_, index) => ({
    ...createBody(SHAPES[FLOATING_PIECES[index]!.tile]!, TILE_SIZE),
    index, size: TILE_SIZE, offsetX: 0, offsetSpeed: 0, tilt: 0, tiltSpeed: 0, pathVx: 0, pathSpin: 0,
  }));
  private readonly contact: Contact = { nx: 0, ny: 0, gx: 0, gy: 0, px: 0, py: 0, depth: 0 };
  private width = 0;
  private height = 0;
  private clock = 0;
  private anchor: number | null = null;
  /** Off, pieces pass through each other and any earlier bump eases back onto its path. */
  collisions = true;
  /** A fresh layout or resize awaiting overlap removal on the next step. */
  private unsettled = false;

  get configured(): boolean {
    return this.width > 0;
  }

  /** Fits the pieces to a viewport, scaling any current motion rather than restarting it. */
  configure(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    const first = !this.configured;
    const scaleX = first ? 1 : width / this.width;
    const scaleY = first ? 1 : height / this.height;
    this.width = width;
    this.height = height;
    const base = floatingBaseSize(width);
    for (const floater of this.floaters) {
      const piece = FLOATING_PIECES[floater.index]!;
      floater.size = base * piece.scale;
      shapeBody(floater, SHAPES[piece.tile]!, floater.size);
      if (first) {
        floater.y = piece.y * height;
        floater.vy = -piece.speed * height;
      } else {
        floater.offsetX *= scaleX;
        floater.offsetSpeed *= scaleX;
        floater.y *= scaleY;
        floater.vy *= scaleY;
      }
      this.pose(floater);
    }
    this.unsettled = true;
  }

  /** Removes overlaps without any rebound, for a fresh layout or a resize. */
  private separate(): void {
    const contact = this.contact;
    for (let pass = 0; pass < SEPARATION_PASSES; pass++) {
      let moved = false;
      for (let i = 0; i < this.floaters.length; i++) {
        const a = this.floaters[i]!;
        for (let j = i + 1; j < this.floaters.length; j++) {
          const b = this.floaters[j]!;
          if (findContact(a, b, contact) <= PENETRATION_SLOP) continue;
          const push = contact.depth / (a.invMass + b.invMass);
          a.offsetX -= contact.gx * push * a.invMass;
          a.y -= contact.gy * push * a.invMass;
          b.offsetX += contact.gx * push * b.invMass;
          b.y += contact.gy * push * b.invMass;
          this.pose(a);
          this.pose(b);
          moved = true;
        }
      }
      if (!moved) return;
    }
  }

  /** Advances to `time` (seconds), simulating at most a quarter second however long the gap. */
  step(time: number): void {
    if (!this.configured) return;
    if (this.unsettled) {
      this.unsettled = false;
      if (this.collisions) this.separate();
    }
    const elapsed = this.anchor === null ? 0 : time - this.anchor;
    this.anchor = time;
    if (!(elapsed > 0)) return;
    const span = Math.min(elapsed, MAX_CATCH_UP);
    const steps = Math.ceil(span / MAX_SUBSTEP);
    const dt = span / steps;
    for (let step = 0; step < steps; step++) {
      this.clock += dt;
      for (const floater of this.floaters) this.integrate(floater, dt);
      if (this.collisions) this.collide();
    }
  }

  /** Moves the time anchor without simulating, so motion resumes without catching up. */
  synchronize(time: number): void {
    this.anchor = time;
  }

  pieceAt(index: number): Readonly<Pick<Floater, 'x' | 'y' | 'angle' | 'size'>> {
    return this.floaters[index]!;
  }

  clear(): void {
    this.width = 0;
    this.height = 0;
    this.clock = 0;
    this.anchor = null;
    for (const floater of this.floaters) {
      floater.offsetX = 0;
      floater.offsetSpeed = 0;
      floater.tilt = 0;
      floater.tiltSpeed = 0;
    }
  }

  private integrate(floater: Floater, dt: number): void {
    const piece = FLOATING_PIECES[floater.index]!;
    const drift = -piece.speed * this.height;
    floater.offsetSpeed += (-LANE_RETURN * LANE_RETURN * floater.offsetX - 2 * LANE_RETURN * floater.offsetSpeed) * dt;
    floater.offsetSpeed = clamp(floater.offsetSpeed, MAX_OFFSET_SPEED);
    floater.offsetX += floater.offsetSpeed * dt;
    if (this.collisions) {
      floater.vy += (drift - floater.vy) * DRIFT_RETURN * dt;
    } else {
      // Without collisions, ease any earlier vertical bump back onto the original drifting path too.
      // `y` has not moved this step yet, so compare it with the path at the step's start.
      const span = this.height + floater.size * 2;
      const start = this.clock - dt;
      const path = ((piece.y * this.height + floater.size + start * drift) % span + span) % span - floater.size;
      const lag = ((floater.y - path + span / 2) % span + span) % span - span / 2;
      floater.vy += (-LANE_RETURN * LANE_RETURN * lag - 2 * LANE_RETURN * (floater.vy - drift)) * dt;
    }
    floater.vy = drift + clamp(floater.vy - drift, MAX_OFFSET_SPEED);
    floater.y += floater.vy * dt;
    floater.tiltSpeed += (-TILT_RETURN * TILT_RETURN * floater.tilt - 2 * TILT_RETURN * floater.tiltSpeed) * dt;
    floater.tiltSpeed = clamp(floater.tiltSpeed, MAX_SPIN);
    floater.tilt = clamp(floater.tilt + floater.tiltSpeed * dt, MAX_TILT);
    // Wrap only once the whole rotated sprite is offscreen, so re-entry never pops.
    if (floater.y < -floater.size) {
      floater.y += this.height + floater.size * 2;
      floater.vy = drift;
      floater.offsetSpeed = 0;
      floater.tiltSpeed = 0;
    }
    this.pose(floater);
  }

  private pose(floater: Floater): void {
    const piece = FLOATING_PIECES[floater.index]!;
    const sway = this.clock * SWAY_RATE + piece.tile;
    const tilt = this.clock * TILT_RATE + piece.tile;
    const amplitude = this.width * SWAY_WIDTH;
    floater.pathVx = Math.cos(sway) * SWAY_RATE * amplitude;
    floater.pathSpin = Math.cos(tilt) * TILT_RATE * TILT_RANGE;
    floater.vx = floater.pathVx + floater.offsetSpeed;
    floater.spin = floater.pathSpin + floater.tiltSpeed;
    const x = this.width * piece.x + Math.sin(sway) * amplitude + floater.offsetX;
    placeBody(floater, x, floater.y, piece.angle + Math.sin(tilt) * TILT_RANGE + floater.tilt);
  }

  /** Offscreen pieces collide too, so overlaps from wrapping resolve before they come into view. */
  private collide(): void {
    const contact = this.contact;
    for (let i = 0; i < this.floaters.length; i++) {
      const a = this.floaters[i]!;
      for (let j = i + 1; j < this.floaters.length; j++) {
        const b = this.floaters[j]!;
        if (findContact(a, b, contact) === 0) continue;
        // A deep overlap comes from switching collisions on or resizing, not an approach: part it gently.
        if (contact.depth < DEEP_OVERLAP * Math.min(a.cellHalf, b.cellHalf)) resolveImpact(a, b, contact);
        const push = Math.min(MAX_CORRECTION, Math.max(0, contact.depth - PENETRATION_SLOP) * CORRECTION_RATE)
          / (a.invMass + b.invMass);
        a.offsetX -= contact.gx * push * a.invMass;
        a.y -= contact.gy * push * a.invMass;
        b.offsetX += contact.gx * push * b.invMass;
        b.y += contact.gy * push * b.invMass;
        this.settle(a);
        this.settle(b);
      }
    }
  }

  /** Folds post-impact velocities back into path offsets. */
  private settle(floater: Floater): void {
    floater.offsetSpeed = clamp(floater.vx - floater.pathVx, MAX_OFFSET_SPEED);
    floater.tiltSpeed = clamp(floater.spin - floater.pathSpin, MAX_SPIN);
    this.pose(floater);
  }
}
