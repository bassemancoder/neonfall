import { describe, expect, it } from 'vitest';
import { EXTENDED_BOARD, STANDARD_BOARD } from '../engine/constants';
import { decodeSnapshotCells } from './snapshotCells';

const encode = (cells: Uint8Array) => btoa(String.fromCharCode(...cells));

describe('compact snapshot cells', () => {
  it.each([STANDARD_BOARD, EXTENDED_BOARD])('round trips every byte value on width $width without sharing the source', (dimensions) => {
    const cells = Uint8Array.from({ length: dimensions.width * dimensions.height }, (_, index) => index % 256);
    const decoded = decodeSnapshotCells(encode(cells), dimensions);
    expect(decoded).toEqual(cells);
    expect(decoded).not.toBe(cells);
    decoded![0] = 255;
    expect(cells[0]).toBe(0);
  });

  it.each([undefined, null, {}, [], { 0: 1 }, '', 'AAAA', '!!!!', 'AA==\n', 'AA', 'AA== ', 'AA--', 'AA__', 'AB=='])('rejects malformed, noncanonical or legacy cells: %j', (value) => {
    expect(decodeSnapshotCells(value, { width: 1, height: 1 })).toBeNull();
  });

  it('checks actual byte count, not just base64 character count', () => {
    expect(decodeSnapshotCells('AA==', { width: 1, height: 1 })).toEqual(new Uint8Array(1));
    expect(decodeSnapshotCells('AAA=', { width: 1, height: 1 })).toBeNull();
    expect(decodeSnapshotCells('AAAA', { width: 1, height: 2 })).toBeNull();
    expect(decodeSnapshotCells(encode(new Uint8Array(401)), STANDARD_BOARD)).toBeNull();
  });

  it.each([
    { width: 0, height: 40 }, { width: 21, height: 40 }, { width: 10, height: 41 },
    { width: 1.5, height: 2 }, { width: 10, height: Infinity }, { width: -1, height: 40 },
  ])('refuses invalid or oversized geometry before decoding: %j', (dimensions) => {
    expect(decodeSnapshotCells('A'.repeat(1068), dimensions)).toBeNull();
  });
});