import { describe, expect, it } from 'vitest';
import { pieceCells } from '@neonfall/core/engine/pieces';
import { previewGeometry } from './previewGeometry';

describe('preview geometry', () => {
  it.each(['I', 'J', 'L', 'O', 'S', 'T', 'Z'] as const)(
    'reuses the exact original centering geometry for %s',
    (type) => {
      const cells = pieceCells(type, 0);
      const xs = cells.map((cell) => cell.x);
      const ys = cells.map((cell) => cell.y);
      const minX = Math.min(...xs);
      const minY = Math.min(...ys);
      const geometry = previewGeometry(type);

      expect(geometry).toEqual({
        cells,
        minX,
        minY,
        width: Math.max(...xs) - minX + 1,
        height: Math.max(...ys) - minY + 1,
      });
      expect(previewGeometry(type)).toBe(geometry);
      expect(geometry.cells).toBe(cells);
    },
  );
});
