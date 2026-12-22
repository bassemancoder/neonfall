import { describe, expect, it } from 'vitest';
import { PIECE_TYPES, pieceCells } from './pieces';
import {
  PROJECTED_ORIENTATION_COUNT,
  PROJECTED_SPAWN_ORIENTATION,
  isProjectedOrientation,
  projectedCubes,
  projectedFootprint,
  projectedPlanarRotation,
  projectedTransitionOrigin,
  rotateProjectedOrientation,
} from './projected3d';

describe('projectedTransitionOrigin', () => {
  it('centers on occupied cells rather than the SRS box and rounds both directions alike', () => {
    const vertical = pieceCells('I', 1);
    expect(vertical.every((cell) => cell.x === 2)).toBe(true);
    const single = [{ x: 0, y: 0 }];
    expect(projectedTransitionOrigin(3, 5, vertical, single)).toEqual({ x: 5, y: 6 });
    expect(projectedTransitionOrigin(5, 6, single, vertical)).toEqual({ x: 3, y: 5 });
    expect(projectedTransitionOrigin(4, 2, pieceCells('I', 3), single)).toEqual({ x: 5, y: 3 });
  });
});

describe('projected 3D geometry', () => {
  it('contains 24 reachable canonical cube orientations', () => {
    const seen = new Set<number>([PROJECTED_SPAWN_ORIENTATION]);
    const queue = [PROJECTED_SPAWN_ORIENTATION];
    for (let index = 0; index < queue.length; index++) {
      const orientation = queue[index]!;
      for (const direction of ['cw', 'ccw', 'flip', 'tilt'] as const) {
        const next = rotateProjectedOrientation(orientation, direction);
        expect(isProjectedOrientation(next)).toBe(true);
        if (!seen.has(next)) { seen.add(next); queue.push(next); }
      }
    }
    expect(PROJECTED_ORIENTATION_COUNT).toBe(24);
    expect(seen.size).toBe(24);
  });

  it('keeps four visual cubes while deduplicating every authoritative footprint', () => {
    for (const type of PIECE_TYPES) for (let orientation = 0; orientation < PROJECTED_ORIENTATION_COUNT; orientation++) {
      const cubes = projectedCubes(type, orientation);
      const footprint = projectedFootprint(type, orientation);
      expect(cubes).toHaveLength(4);
      expect(footprint.length).toBeGreaterThan(0);
      expect(footprint.length).toBeLessThanOrEqual(4);
      expect(new Set(footprint.map(({ x, y }) => `${x},${y}`)).size).toBe(footprint.length);
    }
    expect(projectedFootprint('L', rotateProjectedOrientation(0, 'tilt'))).toHaveLength(3);
  });

  it('preserves exact ordinary offsets through every coplanar screen rotation', () => {
    for (const type of PIECE_TYPES) {
      let orientation = PROJECTED_SPAWN_ORIENTATION;
      for (const rotation of [0, 1, 2, 3] as const) {
        expect(projectedFootprint(type, orientation, rotation)).toEqual(pieceCells(type, rotation));
        orientation = rotateProjectedOrientation(orientation, 'cw');
      }
    }
  });

  it('cycles Tilt and screen-plane rotations without confusing tilted T pieces for planar spins', () => {
    let tilted = PROJECTED_SPAWN_ORIENTATION;
    tilted = rotateProjectedOrientation(tilted, 'tilt');
    expect(projectedPlanarRotation('T', tilted)).toBeNull();
    for (let index = 1; index < 4; index++) tilted = rotateProjectedOrientation(tilted, 'tilt');
    expect(tilted).toBe(PROJECTED_SPAWN_ORIENTATION);
    expect(projectedPlanarRotation('T', tilted)).toBe(0);

    let spun = PROJECTED_SPAWN_ORIENTATION;
    for (let index = 0; index < 4; index++) spun = rotateProjectedOrientation(spun, 'cw');
    expect(spun).toBe(PROJECTED_SPAWN_ORIENTATION);
  });
});