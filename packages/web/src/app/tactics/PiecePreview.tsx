import { pieceCells, type PieceType } from '@neonfall/core/engine/pieces';
import { NEON_THEME } from '@/render/theme';
import styles from './TacticsTable.module.css';

const SIZES = { normal: '', medium: styles.previewMedium } as const;

/** A small spawn-orientation drawing, laid out on a 4x2 grid so every piece lines up. */
export function PiecePreview({ type, size = 'normal' }: { type: PieceType; size?: keyof typeof SIZES }) {
  const cells = pieceCells(type, 0);
  const minX = Math.min(...cells.map((cell) => cell.x));
  const minY = Math.min(...cells.map((cell) => cell.y));
  const width = Math.max(...cells.map((cell) => cell.x)) - minX + 1;
  const offset = Math.floor((4 - width) / 2);
  return (
    <span className={`${styles.preview} ${SIZES[size]}`} aria-hidden="true">
      {cells.map((cell) => (
        <span
          key={`${cell.x}:${cell.y}`}
          className={styles.previewCell}
          style={{
            gridColumn: cell.x - minX + offset + 1,
            gridRow: cell.y - minY + 1,
            background: NEON_THEME.pieceColors[type],
          }}
        />
      ))}
    </span>
  );
}
