import { describe, expect, it } from 'vitest';
import { ACHIEVEMENT_IDS } from '@neonfall/core/net/profile';
import { achievementPattern, PATTERN_COLUMNS, PATTERN_PIECES, PATTERN_ROWS } from './achievementPattern';

const key = (cells: ReturnType<typeof achievementPattern>) => cells.map(({ x, y, color }) => `${x},${y},${color}`).join(' ');

describe('achievement patterns', () => {
  it('gives every achievement its own pattern of whole tetrominoes inside the grid', () => {
    const patterns = ACHIEVEMENT_IDS.map(achievementPattern);
    expect(new Set(patterns.map(key)).size).toBe(ACHIEVEMENT_IDS.length);
    for (const cells of patterns) {
      expect(cells).toHaveLength(PATTERN_PIECES * 4);
      expect(new Set(cells.map(({ x, y }) => `${x},${y}`)).size).toBe(cells.length);
      for (const { x, y } of cells) {
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThan(PATTERN_COLUMNS);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(y).toBeLessThan(PATTERN_ROWS);
      }
    }
  });

  it('depends on the id alone, so every device draws the same pattern', () => {
    expect(key(achievementPattern('daily_first'))).toBe(key(achievementPattern('daily_first')));
    // Pinned: changing the generator would change every player's cards.
    expect(key(achievementPattern('daily_first'))).toBe(PINNED);
  });
});

const PINNED = '2,1,#ffe94b 3,1,#ffe94b 2,2,#ffe94b 3,2,#ffe94b 4,8,#47ff8f 3,8,#47ff8f 5,7,#47ff8f 4,7,#47ff8f '
  + '6,4,#47ff8f 6,5,#47ff8f 5,3,#47ff8f 5,4,#47ff8f 3,6,#ff3b6b 2,6,#ff3b6b 2,5,#ff3b6b 1,5,#ff3b6b '
  + '10,7,#c04bff 9,6,#c04bff 9,7,#c04bff 9,8,#c04bff 6,8,#47ff8f 7,8,#47ff8f 5,9,#47ff8f 6,9,#47ff8f '
  + '8,12,#4b6bff 9,12,#4b6bff 9,11,#4b6bff 9,10,#4b6bff';
