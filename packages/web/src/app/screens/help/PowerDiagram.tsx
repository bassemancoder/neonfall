import { cellIndex, cellValue, chargeSlot, type Grid } from '@neonfall/core/engine/board';
import { pieceCells, type PieceType } from '@neonfall/core/engine/pieces';
import type { PowerId } from '@neonfall/core/engine/powers';
import { translate } from '@/i18n';
import { NEON_THEME, POWER_COLORS } from '@/render/theme';
import { BOARD_H, BOARD_W, Block, CELL, DiagramFigure, Ghost, RowBand } from './BoardDiagram';
import { DIAGRAM_ROWS, DIAGRAM_WIDTH, poseCells } from './diagrams';
import { powerPicture, type BoardPicture } from './powerDiagrams';

function GridCells({ grid, power, compare }: { grid: Grid; power: PowerId; compare?: Grid }) {
  const cells = [];
  for (let y = 0; y < DIAGRAM_ROWS; y++) {
    for (let x = 0; x < DIAGRAM_WIDTH; x++) {
      const packed = grid.cells[cellIndex(grid.dimensions, x, y)]!;
      if (!packed) continue;
      const fresh = compare !== undefined && compare.cells[cellIndex(grid.dimensions, x, y)] !== packed;
      cells.push(<Block key={`${x},${y}`} x={x} y={y} color={NEON_THEME.cellColors[cellValue(packed)]!} fresh={fresh}
        charge={chargeSlot(packed) ? POWER_COLORS[power] : undefined} />);
    }
  }
  return <>{cells}</>;
}

/** A keycap with a left arrow, pressed beside the piece. */
function LeftKey({ x, y }: { x: number; y: number }) {
  return <g transform={`translate(${x * CELL} ${y * CELL})`}>
    <rect width={CELL * 1.6} height={CELL * 1.6} rx={2.4} fill="#1b0f3a" stroke="#eae4ff" strokeWidth={0.9} />
    <path d={`M${CELL * 0.45} ${CELL * 0.8}l${CELL * 0.6} -${CELL * 0.42}v${CELL * 0.84}z`} fill="#eae4ff" />
  </g>;
}

function BoardPower({ power, picture }: { power: PowerId; picture: BoardPicture }) {
  const piece = picture.piece;
  const color = POWER_COLORS[power]!;
  return <DiagramFigure caption={translate(picture.caption, picture.values)}
    before={<>
      {picture.clearedRows?.map((y) => <RowBand key={`c${y}`} y={y} color="#22f0ff" />)}
      {picture.powerRows?.map((y) => <RowBand key={`p${y}`} y={y} color={color} />)}
      <GridCells grid={picture.before} power={power} />
      {piece && piece.landing.y !== piece.start.y && <Ghost cells={poseCells(piece.landing)} color={NEON_THEME.pieceColors[piece.landing.type]} />}
      {piece && poseCells(piece.start).map(({ x, y }) => <Block key={`s${x},${y}`} x={x} y={y}
        color={NEON_THEME.pieceColors[piece.start.type]} fresh charge={piece.charged ? color : undefined} />)}
      {picture.pressed && piece && <LeftKey x={piece.start.x - 1} y={piece.start.y + 2.4} />}
    </>}
    after={<>
      {picture.shakenRows?.map((y) => <RowBand key={y} y={y} color={color} />)}
      <GridCells grid={picture.after} power={power} {...(picture.markNew ? { compare: picture.before } : {})} />
      {picture.afterPiece && <>
        <Ghost cells={poseCells(picture.afterPiece.expected)} color="#eae4ff" />
        {poseCells(picture.afterPiece.pose).map(({ x, y }) => <Block key={`a${x},${y}`} x={x} y={y}
          color={NEON_THEME.pieceColors[picture.afterPiece!.pose.type]} fresh />)}
      </>}
    </>}
  />;
}

const SLOT_H = BOARD_H / 5;
const MINI = 4.4;

/** Five Next slots in a column, like the in-game preview. */
function Queue({ pieces }: { pieces: (PieceType | null)[] }) {
  const slotW = MINI * 6;
  const left = (BOARD_W - slotW) / 2;
  return <>
    <rect x={left - 3} y={0} width={slotW + 6} height={BOARD_H} rx={3} fill={NEON_THEME.wellFill} stroke={NEON_THEME.wellBorder} strokeWidth={0.8} />
    {pieces.map((type, index) => {
      const top = index * SLOT_H;
      if (!type) {
        return <rect key={index} x={left + 2} y={top + 3} width={slotW - 4} height={SLOT_H - 6} rx={2}
          fill="none" stroke="#6b6480" strokeWidth={0.8} strokeDasharray="2 1.6" />;
      }
      const cells = pieceCells(type, 0);
      const xs = cells.map((cell) => cell.x);
      const ys = cells.map((cell) => cell.y);
      const width = (Math.max(...xs) - Math.min(...xs) + 1) * MINI;
      const height = (Math.max(...ys) - Math.min(...ys) + 1) * MINI;
      const ox = left + (slotW - width) / 2 - Math.min(...xs) * MINI;
      const oy = top + (SLOT_H - height) / 2 - Math.min(...ys) * MINI;
      return <g key={index}>{cells.map(({ x, y }) => <rect key={`${x},${y}`} x={ox + x * MINI + 0.3} y={oy + y * MINI + 0.3}
        width={MINI - 0.6} height={MINI - 0.6} rx={0.7} fill={NEON_THEME.pieceColors[type]} fillOpacity={0.85} />)}</g>;
    })}
  </>;
}

export function PowerDiagram({ power }: { power: PowerId }) {
  const picture = powerPicture(power);
  if (!picture) return null;
  if (picture.kind === 'board') return <BoardPower power={power} picture={picture} />;
  return <DiagramFigure caption={translate(picture.caption, picture.values)} boards={false}
    before={<Queue pieces={picture.before} />} after={<Queue pieces={picture.after} />} />;
}
