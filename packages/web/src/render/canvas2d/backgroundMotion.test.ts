import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BackgroundMotion, CELL_SIZE, FLOATING_PIECES, SHAPES, TILE_SIZE, createBody, findContact, floatingBaseSize,
  placeBody, resolveImpact, spriteCells, type Body, type Contact,
} from './backgroundMotion';

function contact(): Contact {
  return { nx: 0, ny: 0, gx: 0, gy: 0, px: 0, py: 0, depth: 0 };
}

/** The drawn block outline in tile pixels: a 36px rounded square (radius 6) plus half its 1.5px stroke. */
const OUTLINE_HALF = 18.75;
const OUTLINE_SAMPLES: readonly (readonly [number, number])[] = (() => {
  const corner = OUTLINE_HALF - 6.75 + 6.75 / Math.SQRT2;
  const points: [number, number][] = [];
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) points.push([sx * corner, sy * corner]);
  for (const t of [-12, -6, 0, 6, 12]) {
    points.push([t, -OUTLINE_HALF], [t, OUTLINE_HALF], [-OUTLINE_HALF, t], [OUTLINE_HALF, t]);
  }
  return points;
})();

/**
 * How far (screen px) any drawn block outline of one piece reaches inside a block of the other,
 * measured by point-in-square tests independent of the solver's separating-axis code.
 */
function visibleOverlap(a: Body, b: Body, viewport?: { width: number; height: number }): number {
  let deepest = 0;
  for (const [first, second] of [[a, b], [b, a]] as const) {
    const scale = first.cellHalf / OUTLINE_HALF;
    for (let i = 0; i < 8; i += 2) {
      for (const [lx, ly] of OUTLINE_SAMPLES) {
        const x = first.world[i]! + (lx * first.cos - ly * first.sin) * scale;
        const y = first.world[i + 1]! + (lx * first.sin + ly * first.cos) * scale;
        if (viewport && (x < 0 || y < 0 || x > viewport.width || y > viewport.height)) continue;
        for (let j = 0; j < 8; j += 2) {
          const dx = x - second.world[j]!;
          const dy = y - second.world[j + 1]!;
          const u = Math.abs(dx * second.cos + dy * second.sin);
          const v = Math.abs(dy * second.cos - dx * second.sin);
          deepest = Math.max(deepest, Math.min(second.cellHalf - u, second.cellHalf - v));
        }
      }
    }
  }
  return deepest;
}

function energy(...bodies: Body[]): number {
  return bodies.reduce((total, body) => total
    + (body.vx * body.vx + body.vy * body.vy) / body.invMass / 2 + body.spin * body.spin / body.invInertia / 2, 0);
}

function momentum(...bodies: Body[]): [number, number] {
  return [
    bodies.reduce((total, body) => total + body.vx / body.invMass, 0),
    bodies.reduce((total, body) => total + body.vy / body.invMass, 0),
  ];
}

function run(motion: BackgroundMotion, from: number, to: number, visit?: (time: number) => void): void {
  for (let frame = Math.round(from * 60); frame <= Math.round(to * 60); frame++) {
    motion.step(frame / 60);
    visit?.(frame / 60);
  }
}

function poses(motion: BackgroundMotion): number[] {
  return FLOATING_PIECES.flatMap((_, index) => {
    const piece = motion.pieceAt(index);
    return [piece.x, piece.y, piece.angle];
  });
}

/** A horizontal I above another, both centered on x = 0, with their facing blocks overlapping slightly. */
function stackedBars(offsetX = 0): [Body, Body] {
  const upper = createBody('I', TILE_SIZE);
  const lower = createBody('I', TILE_SIZE);
  placeBody(upper, 0, 0, 0);
  placeBody(lower, offsetX, CELL_SIZE - 6, 0);
  return [upper, lower];
}

describe('background piece geometry', () => {
  it.each(SHAPES)('keeps %s blocks inside the tile, centered like the baked sprite', (type) => {
    const cells = spriteCells(type);
    expect(cells).toHaveLength(4);
    const left = Math.min(...cells.map(cell => cell.x));
    const right = Math.max(...cells.map(cell => cell.x)) + CELL_SIZE;
    const top = Math.min(...cells.map(cell => cell.y));
    const bottom = Math.max(...cells.map(cell => cell.y)) + CELL_SIZE;
    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(left + right).toBeCloseTo(TILE_SIZE);
    expect(top + bottom).toBeCloseTo(TILE_SIZE);
  });

  it('scales collision blocks with the drawn sprite size', () => {
    const small = createBody('T', 100);
    const large = createBody('T', 300);
    expect(large.cellHalf).toBeCloseTo(small.cellHalf * 3);
    expect(large.bound).toBeCloseTo(small.bound * 3);
    expect(large.invMass).toBeCloseTo(small.invMass / 9);
  });
});

describe('background piece contacts', () => {
  it('finds no contact between separated pieces and a normal pointing from the first to the second', () => {
    const [upper, lower] = stackedBars();
    const out = contact();
    expect(findContact(upper, lower, out)).toBeGreaterThan(0);
    expect(out.ny).toBeGreaterThan(0.9);
    placeBody(lower, 0, CELL_SIZE * 2, 0);
    expect(findContact(upper, lower, contact())).toBe(0);
    placeBody(lower, 400, 0, 0);
    expect(findContact(upper, lower, contact())).toBe(0);
  });

  it('bounces a centered head-on hit apart without spin, conserving momentum and losing some energy', () => {
    const [upper, lower] = stackedBars();
    upper.vy = 10;
    lower.vy = -10;
    const before = energy(upper, lower);
    const out = contact();
    findContact(upper, lower, out);
    expect(out.px).toBeCloseTo(0);
    expect(resolveImpact(upper, lower, out)).toBeGreaterThan(0);
    expect(upper.vy).toBeLessThan(0);
    expect(lower.vy).toBeGreaterThan(0);
    expect(Math.abs(upper.spin)).toBeLessThan(1e-9);
    expect(Math.abs(lower.spin)).toBeLessThan(1e-9);
    expect(momentum(upper, lower)[1]).toBeCloseTo(0);
    expect(energy(upper, lower)).toBeLessThan(before);
    expect(energy(upper, lower)).toBeGreaterThan(before * 0.5);
  });

  it('spins pieces apart on an off-center hit without gaining energy', () => {
    const [upper, lower] = stackedBars(CELL_SIZE * 2);
    upper.vy = 10;
    lower.vy = -10;
    const before = energy(upper, lower);
    const [, momentumBefore] = momentum(upper, lower);
    const out = contact();
    findContact(upper, lower, out);
    resolveImpact(upper, lower, out);
    expect(Math.abs(upper.spin)).toBeGreaterThan(0.01);
    expect(Math.abs(lower.spin)).toBeGreaterThan(0.01);
    expect(Math.sign(upper.spin)).toBe(Math.sign(lower.spin));
    expect(momentum(upper, lower)[1]).toBeCloseTo(momentumBefore);
    expect(energy(upper, lower)).toBeLessThanOrEqual(before + 1e-9);
  });

  it('settles a slow touch without bouncing and ignores separating pieces', () => {
    const [upper, lower] = stackedBars();
    upper.vy = 0.5;
    lower.vy = -0.5;
    const out = contact();
    findContact(upper, lower, out);
    resolveImpact(upper, lower, out);
    expect(upper.vy).toBeCloseTo(lower.vy);
    upper.vy = -5;
    lower.vy = 5;
    expect(resolveImpact(upper, lower, out)).toBe(0);
    expect(upper.vy).toBe(-5);
  });

  it('produces a finite unit normal for exactly coincident pieces', () => {
    const first = createBody('O', TILE_SIZE);
    const second = createBody('O', TILE_SIZE);
    placeBody(first, 50, 50, 0);
    placeBody(second, 50, 50, 0);
    const out = contact();
    expect(findContact(first, second, out)).toBeGreaterThan(0);
    expect(Math.hypot(out.nx, out.ny)).toBeCloseTo(1);
    expect(Math.hypot(out.gx, out.gy)).toBeCloseTo(1);
  });

  it.each([0, Math.PI / 4, 0.3])('catches a block corner poking into another block (rotated %s rad)', (angle) => {
    // A rotated block's corner reaches beyond any circle that fits its flat faces.
    const flat = createBody('O', TILE_SIZE);
    const tilted = createBody('O', TILE_SIZE);
    placeBody(flat, 0, 0, 0);
    const reach = OUTLINE_HALF * (Math.abs(Math.cos(angle)) + Math.abs(Math.sin(angle)));
    const blockTop = CELL_SIZE / 2 + OUTLINE_HALF;
    const out = contact();
    for (const gap of [4, -5]) {
      // Place the tilted O so its lowest block's extreme point sits `gap` px above the flat O's top face,
      // centered over the flat O's right-hand block.
      placeBody(tilted, CELL_SIZE / 2, 0, angle);
      const lowest = Math.max(tilted.world[1]!, tilted.world[3]!, tilted.world[5]!, tilted.world[7]!);
      placeBody(tilted, CELL_SIZE / 2, -blockTop - gap - reach - lowest, angle);
      const touching = findContact(flat, tilted, out) > 0;
      expect(touching).toBe(gap < 0);
      expect(visibleOverlap(flat, tilted) > 0).toBe(gap < 0);
      if (touching) expect(out.gy).toBeLessThan(-0.7);
    }
  });
});

describe('background motion', () => {
  afterEach(() => vi.restoreAllMocks());

  it('starts from the static layout and reproduces the same motion without randomness', () => {
    const random = vi.spyOn(Math, 'random');
    const first = new BackgroundMotion();
    const second = new BackgroundMotion();
    first.configure(390, 844);
    second.configure(390, 844);
    expect(first.pieceAt(0).y).toBeCloseTo(FLOATING_PIECES[0].y * 844);
    expect(first.pieceAt(0).size).toBeCloseTo(floatingBaseSize(390) * FLOATING_PIECES[0].scale);
    run(first, 0, 120);
    run(second, 0, 120);
    expect(poses(first)).toEqual(poses(second));
    expect(random).not.toHaveBeenCalled();
  });

  it.each([[390, 844], [1440, 900], [844, 390]])(
    'collides and stays bounded without visible overlap over ten minutes at %s x %s', (width, height) => {
      const motion = new BackgroundMotion();
      motion.configure(width, height);
      const bodies = (motion as unknown as { floaters: (Body & { size: number })[] }).floaters;
      const out = contact();
      const viewport = { width, height };
      let touches = 0;
      let deepest = 0;
      let deviation = 0;
      let escaped = 0;
      run(motion, 0, 600, () => {
        for (const [index, body] of bodies.entries()) {
          const drift = -FLOATING_PIECES[index]!.speed * height;
          deviation = Math.max(deviation, Math.abs(body.vy - drift));
          const bounded = Number.isFinite(body.x + body.y + body.angle + body.vx + body.vy + body.spin)
            && body.x > -body.size && body.x < width + body.size
            && body.y >= -body.size && body.y <= height + body.size * 2
            && Math.abs(body.angle - FLOATING_PIECES[index]!.angle) < 1.2;
          if (!bounded) escaped++;
        }
        for (let i = 0; i < bodies.length; i++) {
          for (let j = i + 1; j < bodies.length; j++) {
            const [a, b] = [bodies[i]!, bodies[j]!];
            if (findContact(a, b, out) === 0) continue;
            touches++;
            deepest = Math.max(deepest, visibleOverlap(a, b, viewport));
          }
        }
      });
      expect(escaped).toBe(0);
      expect(touches).toBeGreaterThan(0);
      expect(deviation).toBeGreaterThan(1);
      expect(deviation).toBeLessThanOrEqual(60 + 1e-9);
      expect(deepest).toBeLessThan(1);
    },
  );

  it('lets pieces pass through when collisions are off and eases earlier bumps back onto the path', () => {
    const bumped = new BackgroundMotion();
    const ghost = new BackgroundMotion();
    ghost.collisions = false;
    bumped.configure(390, 844);
    ghost.configure(390, 844);
    const bodies = (motion: BackgroundMotion) =>
      (motion as unknown as { floaters: (Body & { offsetX: number; tilt: number })[] }).floaters;
    let overlap = 0;
    run(ghost, 0, 120, () => {
      const pieces = bodies(ghost);
      for (let i = 0; i < pieces.length; i++) {
        for (let j = i + 1; j < pieces.length; j++) {
          overlap = Math.max(overlap, visibleOverlap(pieces[i]!, pieces[j]!, { width: 390, height: 844 }));
        }
      }
    });
    expect(overlap).toBeGreaterThan(10);
    expect(bodies(ghost).every(piece => piece.offsetX === 0 && piece.tilt === 0)).toBe(true);

    run(bumped, 0, 120);
    expect(bodies(bumped).some(piece => Math.abs(piece.offsetX) > 1 || Math.abs(piece.tilt) > 0.01)).toBe(true);
    bumped.collisions = false;
    run(bumped, 120, 180);
    // Back on the original time-only path: sway, drift and tilt all match the former formula.
    const time = (bumped as unknown as { clock: number }).clock;
    FLOATING_PIECES.forEach((piece, index) => {
      const size = floatingBaseSize(390) * piece.scale;
      const span = 844 + size * 2;
      const pose = bumped.pieceAt(index);
      expect(pose.x).toBeCloseTo(390 * piece.x + Math.sin(time * 0.22 + piece.tile) * 390 * 0.045, 1);
      expect(pose.y).toBeCloseTo(((piece.y * 844 + size - time * 844 * piece.speed) % span + span) % span - size, 1);
      expect(pose.angle).toBeCloseTo(piece.angle + Math.sin(time * 0.18 + piece.tile) * 0.12, 3);
    });
  });

  it('parts overlaps left by a resize while collisions were off without a rebound', () => {
    const motion = new BackgroundMotion();
    motion.collisions = false;
    motion.configure(390, 844);
    const bodies = (motion as unknown as { floaters: (Body & { offsetSpeed: number })[] }).floaters;
    const worst = () => {
      let deepest = 0;
      for (let i = 0; i < bodies.length; i++) {
        for (let j = i + 1; j < bodies.length; j++) deepest = Math.max(deepest, visibleOverlap(bodies[i]!, bodies[j]!));
      }
      return deepest;
    };
    let start = 0;
    // Find a moment when pieces overlap deeply, then resize and switch collisions on.
    for (; start < 120 * 60 && worst() < 15; start++) motion.step(start / 60);
    expect(worst()).toBeGreaterThanOrEqual(15);
    motion.configure(844, 390);
    motion.step(start / 60);
    motion.collisions = true;
    const drifts = FLOATING_PIECES.map(piece => -piece.speed * 390);
    let kick = 0;
    for (let frame = start + 1; frame <= start + 60 * 30; frame++) {
      motion.step(frame / 60);
      if (frame <= start + 120) {
        bodies.forEach((body, index) => {
          kick = Math.max(kick, Math.abs(body.offsetSpeed), Math.abs(body.vy - drifts[index]!));
        });
      }
    }
    // Gentle correction moves positions, not velocities: no bounce flings pieces apart.
    expect(kick).toBeLessThan(2);
    expect(worst()).toBeLessThan(1);
  });

  it('separates a deep overlap without rebounding even while the pieces approach', () => {
    const motion = new BackgroundMotion();
    motion.configure(1440, 900);
    motion.step(0);
    const bodies = (motion as unknown as { floaters: (Body & { offsetX: number })[] }).floaters;
    const [upper, lower] = [bodies[0]!, bodies[2]!];
    // Stack piece 2 a few pixels under piece 0, deeply overlapped, with the two moving toward each other.
    lower.offsetX += upper.x - lower.x;
    lower.y = upper.y + 6;
    upper.vy += 20;
    lower.vy -= 20;
    const approach = upper.vy - lower.vy;
    motion.step(1 / 60);
    expect(upper.vy - lower.vy).toBeGreaterThan(approach * 0.9);
    expect(Math.abs(upper.spin - lower.spin)).toBeLessThan(0.05);
  });

  it('caps a long gap at a quarter second and rebases on a backward clock', () => {
    const capped = new BackgroundMotion();
    const steady = new BackgroundMotion();
    capped.configure(390, 844);
    steady.configure(390, 844);
    capped.step(0);
    capped.step(600);
    steady.step(0);
    steady.step(0.25);
    expect(poses(capped)).toEqual(poses(steady));
    const before = poses(capped);
    capped.step(10);
    expect(poses(capped)).toEqual(before);
    capped.step(10 + 1 / 60);
    expect(poses(capped)).not.toEqual(before);
  });

  it('resumes without catching up after synchronizing', () => {
    const motion = new BackgroundMotion();
    motion.configure(390, 844);
    run(motion, 0, 1);
    const before = poses(motion);
    motion.synchronize(500);
    motion.step(500);
    expect(poses(motion)).toEqual(before);
  });

  it('scales the current positions on resize instead of restarting', () => {
    const motion = new BackgroundMotion();
    motion.configure(390, 844);
    run(motion, 0, 5);
    const before = FLOATING_PIECES.map((_, index) => motion.pieceAt(index).y);
    motion.configure(844, 390);
    FLOATING_PIECES.forEach((_, index) => {
      expect(motion.pieceAt(index).y).toBeCloseTo(before[index]! * 390 / 844);
      expect(motion.pieceAt(index).size).toBeCloseTo(floatingBaseSize(844) * FLOATING_PIECES[index]!.scale);
    });
    run(motion, 5, 30);
    expect(poses(motion).every(Number.isFinite)).toBe(true);
  });

  it('ignores steps before configuration and restarts cleanly after clearing', () => {
    const motion = new BackgroundMotion();
    motion.step(1);
    expect(motion.configured).toBe(false);
    motion.configure(390, 844);
    const initial = poses(motion);
    run(motion, 0, 3);
    motion.clear();
    motion.configure(390, 844);
    expect(poses(motion)).toEqual(initial);
  });
});
