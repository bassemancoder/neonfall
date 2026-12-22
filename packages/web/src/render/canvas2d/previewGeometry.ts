import { pieceCells, type Cell, type PieceType } from '@neonfall/core/engine/pieces';

interface PreviewGeometry {
  readonly cells: readonly Cell[];
  readonly minX: number;
  readonly minY: number;
  readonly width: number;
  readonly height: number;
}

const previews = new Map<PieceType, PreviewGeometry>();

/** Seven fixed spawn shapes; their bounds do not depend on layout, theme, or pixel density. */
export function previewGeometry(type: PieceType): PreviewGeometry {
  const cached = previews.get(type);
  if (cached) return cached;

  const cells = pieceCells(type, 0);
  const xs = cells.map((cell) => cell.x);
  const ys = cells.map((cell) => cell.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const geometry: PreviewGeometry = {
    cells,
    minX,
    minY,
    width: Math.max(...xs) - minX + 1,
    height: Math.max(...ys) - minY + 1,
  };
  previews.set(type, geometry);
  return geometry;
}
