import { describe, expect, it } from 'vitest';
import { boardDimensions } from '@neonfall/core/engine/constants';
import { dangerLevel, heartbeatBpm } from './danger';

function board(row: number | null) {
  const dimensions = boardDimensions(10);
  const cells = new Uint8Array(dimensions.width * dimensions.height);
  if (row !== null) cells[(dimensions.visibleTop + row) * dimensions.width + 4] = 8;
  return { dimensions, cells };
}

describe('stack danger', () => {
  it('is zero below the top five visible rows and rises by a fifth per row', () => {
    expect(dangerLevel(board(null))).toBe(0);
    expect(dangerLevel(board(19))).toBe(0);
    expect(dangerLevel(board(5))).toBe(0);
    expect([4, 3, 2, 1, 0].map((row) => dangerLevel(board(row)))).toEqual([0.2, 0.4, 0.6, 0.8, 1]);
    expect(dangerLevel(board(-3))).toBe(1);
  });

  it('beats from 70 BPM on the fifth row to 170 at the top', () => {
    expect(heartbeatBpm(0)).toBe(0);
    expect([0.2, 0.4, 0.6, 0.8, 1].map(heartbeatBpm)).toEqual([70, 95, 120, 145, 170]);
  });
});
