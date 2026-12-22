import { useId, type ReactNode } from 'react';
import { absoluteCells, cellIndex, cellValue, type Grid } from '@neonfall/core/engine/board';
import type { Cell } from '@neonfall/core/engine/pieces';
import { tacticsHeatMultiplier, tacticsOwnerAt, type TacticsPiece } from '@neonfall/core/engine/tactics';
import { getLanguage, translate } from '@/i18n';
import { NEON_THEME, PILOT_COLORS } from '@/render/theme';
import { BOARD_H, BOARD_W, Block, CELL, DiagramFigure, Ghost, RowBand, SpinArrow, SpinMarker } from './BoardDiagram';
import { DIAGRAM_ROWS, DIAGRAM_WIDTH } from './diagrams';
import { tacticsPicture, TACTICS_DIAGRAMS, type TacticsDiagramId, type TacticsPicture } from './tacticsDiagrams';

// The in-game burning and blowing ghost and danger line colours.
const BURN_COLOR = '#ff8a3d';
const BLOW_COLOR = '#54e6ff';
const FALL_COLOR = '#ffe94b';
const DANGER_COLOR = NEON_THEME.horizon;

/** The owner's seat number, as the Tactics board prints it on every cell. */
function SeatNumber({ x, y, seat }: { x: number; y: number; seat: number }) {
  return <text x={x * CELL + CELL / 2} y={y * CELL + CELL / 2 + 0.3} textAnchor="middle" dominantBaseline="central"
    fontSize={5.6} fontWeight={700} fontFamily="'Cascadia Mono', 'SF Mono', ui-monospace, monospace" fill="#ffffff" fillOpacity={0.92}
    stroke="rgba(5, 1, 15, 0.55)" strokeWidth={0.9} paintOrder="stroke">{seat + 1}</text>;
}

/** `under` is painted over the blocks but beneath their seat numbers. */
function GridCells({ grid, top, under }: { grid: Grid; top: number; under?: ReactNode }) {
  const blocks: ReactNode[] = [];
  const numbers: ReactNode[] = [];
  for (let y = 0; y < DIAGRAM_ROWS; y++) {
    for (let x = 0; x < DIAGRAM_WIDTH; x++) {
      const packed = grid.cells[cellIndex(grid.dimensions, x, top + y)]!;
      if (!packed) continue;
      blocks.push(<Block key={`${x},${y}`} x={x} y={y} color={NEON_THEME.cellColors[cellValue(packed)]!} />);
      numbers.push(<SeatNumber key={`n${x},${y}`} x={x} y={y} seat={tacticsOwnerAt(grid, x, top + y)} />);
    }
  }
  return <>{blocks}{under}{numbers}</>;
}

function pieceCellsIn(piece: TacticsPiece, top: number): Cell[] {
  return absoluteCells(piece.type, piece.rotation, piece.x, piece.y).map(({ x, y }) => ({ x, y: y - top }));
}

function DangerZone({ rows }: { rows: number }) {
  if (rows <= 0) return null;
  return <>
    <rect x={0} y={0} width={BOARD_W} height={rows * CELL} fill={DANGER_COLOR} fillOpacity={0.09} />
    <line x1={0} x2={BOARD_W} y1={rows * CELL} y2={rows * CELL}
      stroke={DANGER_COLOR} strokeWidth={0.9} strokeDasharray="2.5 2.5" />
  </>;
}

function Cross({ x, y, color = BURN_COLOR }: { x: number; y: number; color?: string }) {
  const inset = CELL * 0.22;
  const left = x * CELL + inset;
  const right = (x + 1) * CELL - inset;
  const upper = y * CELL + inset;
  const lower = (y + 1) * CELL - inset;
  return <path d={`M${left} ${upper}L${right} ${lower}M${right} ${upper}L${left} ${lower}`} stroke={color} strokeWidth={1.3}
    strokeLinecap="round" />;
}

/** An arrow pointing (dx, dy) on a block the burn or blow will move, matching the in-game preview. */
function MoveArrow({ x, y, dx = 0, dy = 1, color = FALL_COLOR }: { x: number; y: number; dx?: number; dy?: number; color?: string }) {
  const cx = x * CELL + CELL / 2;
  const cy = y * CELL + CELL / 2;
  const reach = CELL * 0.3;
  const wing = CELL * 0.22;
  const tipX = cx + dx * reach;
  const tipY = cy + dy * reach;
  const d = `M${cx - dx * reach} ${cy - dy * reach}L${tipX} ${tipY}M${tipX - dx * wing - dy * wing} ${tipY - dy * wing - dx * wing}` +
    `L${tipX} ${tipY}L${tipX - dx * wing + dy * wing} ${tipY - dy * wing + dx * wing}`;
  return <>
    <path d={d} fill="none" stroke="rgba(5, 1, 15, 0.7)" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" />
    <path d={d} fill="none" stroke={color} strokeWidth={1.2} strokeLinecap="round" strokeLinejoin="round" />
  </>;
}

/** A short line under a panel: the heat or pot the turn starts with, or what each player scores. */
function Chips({ chips }: { chips: { seat?: number; text: string }[] }) {
  let x = 0;
  return <>{chips.map(({ seat, text }) => {
    const left = x;
    x += seat === undefined ? BOARD_W : 32;
    return <g key={`${seat ?? 'c'}${text}`} transform={`translate(${left} 0)`}>
      {seat !== undefined && <>
        <circle cx={4.5} cy={4.5} r={4.3} fill={PILOT_COLORS[seat % PILOT_COLORS.length]} />
        <text x={4.5} y={4.8} textAnchor="middle" dominantBaseline="central" fontSize={5.6} fontWeight={700} fill="#05010f">{seat + 1}</text>
      </>}
      <text x={seat === undefined ? 0 : 11} y={4.8} dominantBaseline="central" fontSize={7} fontWeight={700}
        fill={seat === undefined ? '#ffe94b' : '#eae4ff'}>{text}</text>
    </g>;
  })}</>;
}

function signed(points: number): string {
  return points > 0 ? `+${points}` : `${points}`;
}

function TacticsFigure({ picture }: { picture: TacticsPicture }) {
  const marker = useId();
  const { top, score } = picture;
  const multiplier = (heat: number) => tacticsHeatMultiplier(heat).toLocaleString(getLanguage());
  const landing = pieceCellsIn(picture.landing, top);
  const start = pieceCellsIn(picture.start, top);
  const moves = picture.start.y !== picture.landing.y || picture.start.rotation !== picture.landing.rotation;
  const context = [
    ...(picture.heat > 0 ? [{ text: `${translate('Heat')} ×${multiplier(picture.heat)}` }] : []),
    ...(picture.pot > 0 ? [{ text: `${translate('Pot')} +${picture.pot}` }] : []),
  ];
  const awards = score.awards.flatMap((points, seat) => points === 0 ? [] : [{ seat, text: signed(points) }]);
  const values = { ...picture.values, heat: multiplier(picture.heat) };
  return (
    <DiagramFigure caption={translate(picture.caption, values)}
      defs={picture.spin && <SpinMarker id={marker} />}
      notes={{ before: context.length > 0 && <Chips chips={context} />, after: <Chips chips={awards} /> }}
      before={<>
        <DangerZone rows={picture.dangerRows} />
        {score.clearedRows.map((row) => <RowBand key={row} y={row - top} color="#22f0ff" />)}
        <GridCells grid={picture.before} top={top}
          under={<>
            {picture.falling.map(({ x, y }) => <MoveArrow key={`f${x},${y}`} x={x} y={y - top} />)}
            {picture.pushedLeft.map(({ x, y }) => <MoveArrow key={`l${x},${y}`} x={x} y={y - top} dx={-1} dy={0} color={BLOW_COLOR} />)}
            {picture.pushedRight.map(({ x, y }) => <MoveArrow key={`r${x},${y}`} x={x} y={y - top} dx={1} dy={0} color={BLOW_COLOR} />)}
          </>} />
        {moves && <Ghost cells={landing}
          color={picture.burn ? BURN_COLOR : picture.blow ? BLOW_COLOR : NEON_THEME.pieceColors[picture.landing.type]} />}
        {start.map(({ x, y }) => <Block key={`p${x},${y}`} x={x} y={y} color={NEON_THEME.pieceColors[picture.start.type]} fresh />)}
        {start.map(({ x, y }) => <SeatNumber key={`pn${x},${y}`} x={x} y={y} seat={score.player} />)}
        {score.burned.map(({ x, y }) => <Cross key={`b${x},${y}`} x={x} y={y - top} />)}
        {score.knocked.map(({ x, y }) => <Cross key={`k${x},${y}`} x={x} y={y - top} color={BLOW_COLOR} />)}
        {picture.spin && <SpinArrow pose={{ ...picture.start, y: picture.start.y - top }} turn={picture.spin} marker={marker} />}
      </>}
      after={<>
        <DangerZone rows={picture.dangerRows} />
        {picture.openedColumns.map((column) => <rect key={`o${column}`} x={column * CELL} y={0} width={CELL} height={BOARD_H}
          fill="#22f0ff" fillOpacity={0.2} />)}
        <GridCells grid={score.grid} top={top} />
        {picture.newHoles.map(({ x, y }) => <circle key={`h${x},${y}`} cx={x * CELL + CELL / 2} cy={(y - top) * CELL + CELL / 2} r={2.6}
          fill="none" stroke={DANGER_COLOR} strokeWidth={1.1} />)}
      </>}
    />
  );
}

/** One Tactics turn before and after, with the points every player gets, scored by the game's own rules. */
export function TacticsDiagram({ id }: { id: TacticsDiagramId }) {
  return <TacticsFigure picture={tacticsPicture(TACTICS_DIAGRAMS[id])} />;
}
