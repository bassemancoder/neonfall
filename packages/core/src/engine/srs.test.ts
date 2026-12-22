import { describe, expect, it } from 'vitest';
import { PIECE_TYPES, pieceCells, type Rotation } from './pieces';
import { applyKick, kicksFor, rotationOrigin, targetRotation } from './srs';
import { isRotationMode, type ActivePiece } from './types';

const ROTATIONS: Rotation[] = [0, 1, 2, 3];

describe('SRS rotation', () => {
  it('maps rotation directions onto the 0/R/2/L cycle', () => {
    expect(targetRotation(0, 'cw')).toBe(1);
    expect(targetRotation(3, 'cw')).toBe(0);
    expect(targetRotation(0, 'ccw')).toBe(3);
    expect(targetRotation(1, 'ccw')).toBe(0);
    expect(targetRotation(0, 'flip')).toBe(2);
    expect(targetRotation(3, 'flip')).toBe(1);
  });

  it('always offers the identity kick first, so unobstructed rotation never shifts', () => {
    for (const type of PIECE_TYPES) {
      for (const from of ROTATIONS) {
        for (const direction of ['cw', 'ccw', 'flip'] as const) {
          const to = targetRotation(from, direction);
          const kicks = kicksFor(type, from, to);
          expect(kicks.length, `${type} ${from}->${to}`).toBeGreaterThan(0);
          expect(kicks[0], `${type} ${from}->${to}`).toEqual({ x: 0, y: 0 });
        }
      }
    }
  });

  it('gives O no kicks at all', () => {
    for (const from of ROTATIONS) {
      expect(kicksFor('O', from, targetRotation(from, 'cw'))).toHaveLength(1);
    }
  });

  it('gives JLSTZ five kicks and I five kicks for quarter turns', () => {
    for (const type of ['J', 'L', 'S', 'T', 'Z', 'I'] as const) {
      for (const from of ROTATIONS) {
        expect(kicksFor(type, from, targetRotation(from, 'cw')), type).toHaveLength(5);
        expect(kicksFor(type, from, targetRotation(from, 'ccw')), type).toHaveLength(5);
      }
    }
  });

  it('mirrors each quarter turn with its inverse', () => {
    for (const type of ['J', 'I'] as const) {
      for (const from of ROTATIONS) {
        const to = targetRotation(from, 'cw');
        const forward = kicksFor(type, from, to);
        const back = kicksFor(type, to, from);
        for (let i = 0; i < forward.length; i++) {
          const f = forward[i] as { x: number; y: number };
          const b = back[i] as { x: number; y: number };
          // `+ 0` normalises -0, which toEqual otherwise distinguishes from 0.
          expect(b.x + 0).toBe(-f.x + 0);
          expect(b.y + 0).toBe(-f.y + 0);
        }
      }
    }
  });

  it('negates y when converting SRS offsets to board coordinates', () => {
    expect(applyKick(5, 20, { x: -1, y: 1 })).toEqual({ x: 4, y: 19 });
    expect(applyKick(5, 20, { x: 0, y: -2 })).toEqual({ x: 5, y: 22 });
  });
});

describe('stable rotation', () => {
  const occupied = (active: ActivePiece) => pieceCells(active.type, active.rotation)
    .map((cell) => `${active.x + cell.x}:${active.y + cell.y}`).sort();

  it.each(['S', 'Z', 'I'] as const)('aligns equivalent %s shapes in both directions', (type) => {
    for (const direction of ['cw', 'ccw'] as const) {
      const start: ActivePiece = { type, rotation: 0, x: 4, y: 8 };
      let active = start;
      const states = [occupied(active)];
      for (let turn = 0; turn < 4; turn++) {
        const rotation = targetRotation(active.rotation, direction);
        active = { ...active, ...rotationOrigin(active, rotation, 'stable'), rotation };
        states.push(occupied(active));
      }
      expect(states[0]).toEqual(states[2]);
      expect(states[1]).toEqual(states[3]);
      expect(active).toEqual(start);
    }
  });

  it.each(['S', 'Z', 'I'] as const)('keeps %s flips still and inverse turns reversible', (type) => {
    for (const from of ROTATIONS) {
      const start: ActivePiece = { type, rotation: from, x: 4, y: 8 };
      const flipped = targetRotation(from, 'flip');
      expect(occupied({ ...start, ...rotationOrigin(start, flipped, 'stable'), rotation: flipped }))
        .toEqual(occupied(start));
      const turned = targetRotation(from, 'cw');
      const next = { ...start, ...rotationOrigin(start, turned, 'stable'), rotation: turned };
      expect({ ...next, ...rotationOrigin(next, from, 'stable'), rotation: from }).toEqual(start);
    }
  });

  it('preserves SRS origins and all other pieces', () => {
    for (const type of PIECE_TYPES) {
      for (const from of ROTATIONS) {
        const active: ActivePiece = { type, rotation: from, x: 4, y: 8 };
        for (const to of ROTATIONS) {
          expect(rotationOrigin(active, to)).toEqual({ x: 4, y: 8 });
          expect(rotationOrigin(active, to, 'srs')).toEqual({ x: 4, y: 8 });
          if (!['S', 'Z', 'I'].includes(type)) {
            expect(rotationOrigin(active, to, 'stable')).toEqual({ x: 4, y: 8 });
          }
        }
      }
    }
  });

  it('accepts only the two supported modes', () => {
    expect(isRotationMode('srs')).toBe(true);
    expect(isRotationMode('stable')).toBe(true);
    for (const value of [undefined, null, true, 1, 'SRS', 'other', {}, []]) {
      expect(isRotationMode(value)).toBe(false);
    }
  });
});
