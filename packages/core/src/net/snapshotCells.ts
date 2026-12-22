import { EXTENDED_BOARD, type BoardDimensions } from '../engine/constants';

export function decodeSnapshotCells(encoded: unknown, dimensions: Pick<BoardDimensions, 'width' | 'height'>): Uint8Array | null {
  const { width, height } = dimensions;
  if (!Number.isInteger(width) || width < 1 || width > EXTENDED_BOARD.width
    || !Number.isInteger(height) || height < 1 || height > EXTENDED_BOARD.height) return null;
  const count = width * height;
  if (typeof encoded !== 'string' || encoded.length !== Math.ceil(count / 3) * 4
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return null;
  try {
    const binary = atob(encoded);
    if (binary.length !== count || btoa(binary) !== encoded) return null;
    return Uint8Array.from(binary, (cell) => cell.charCodeAt(0));
  } catch { return null; }
}