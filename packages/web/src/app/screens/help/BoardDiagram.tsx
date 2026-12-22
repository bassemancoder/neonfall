import { useId, type ReactNode } from 'react';
import { BLUEPRINTS, LOW_PROFILE_MAX_HEIGHT, ROOFLINE_MAX_SPREAD, type BlueprintId } from '@neonfall/core/engine/architect';
import { NEON_THEME } from '@/render/theme';
import { translate, type MessageValues } from '@/i18n';
import styles from './HelpScreen.module.css';
import { BLUEPRINT_DIAGRAMS, DIAGRAM_ROWS, DIAGRAM_WIDTH, diagramFrames, poseCells, type DiagramPose, type HelpDiagram } from './diagrams';

export const CELL = 10;
export const BOARD_W = DIAGRAM_WIDTH * CELL;
export const BOARD_H = DIAGRAM_ROWS * CELL;
const TOP = 12;
const GAP = 24;
const WIDTH = BOARD_W * 2 + GAP;
const HEIGHT = TOP + BOARD_H + 2;
const colors = NEON_THEME.pieceColors;

/** A locked cell; `charge` is the colour of a power riding it. */
export function Block({ x, y, color, fresh = false, charge }: {
  x: number; y: number; color: string; fresh?: boolean; charge?: string | undefined;
}) {
  return <>
    <rect x={x * CELL + 0.7} y={y * CELL + 0.7} width={CELL - 1.4} height={CELL - 1.4} rx={1.6}
      fill={color} fillOpacity={0.82} stroke={charge ?? (fresh ? '#ffffff' : color)} strokeWidth={charge ? 1.4 : fresh ? 1.1 : 0.6} />
    {charge && <circle cx={x * CELL + CELL / 2} cy={y * CELL + CELL / 2} r={1.8} fill={charge} stroke="#05010f" strokeWidth={0.5} />}
  </>;
}

export function Ghost({ cells, color }: { cells: readonly { x: number; y: number }[]; color: string }) {
  return <>{cells.map(({ x, y }) => <rect key={`${x},${y}`} x={x * CELL + 1} y={y * CELL + 1} width={CELL - 2} height={CELL - 2}
    rx={1.6} fill="none" stroke={color} strokeWidth={0.9} strokeDasharray="2 1.4" />)}</>;
}

export function RowBand({ y, color }: { y: number; color: string }) {
  return <rect x={0} y={y * CELL} width={BOARD_W} height={CELL} fill={color} fillOpacity={0.22} />;
}

function Board({ offset, children, heightLine }: { offset: number; children: ReactNode; heightLine?: number | undefined }) {
  return <g transform={`translate(${offset} ${TOP})`}>
    <rect width={BOARD_W} height={BOARD_H} fill={NEON_THEME.wellFill} stroke={NEON_THEME.wellBorder} strokeWidth={0.8} />
    {Array.from({ length: DIAGRAM_WIDTH - 1 }, (_, i) =>
      <line key={`c${i}`} x1={(i + 1) * CELL} y1={0} x2={(i + 1) * CELL} y2={BOARD_H} stroke={NEON_THEME.gridLine} strokeWidth={0.4} />)}
    {Array.from({ length: DIAGRAM_ROWS - 1 }, (_, i) =>
      <line key={`r${i}`} x1={0} y1={(i + 1) * CELL} x2={BOARD_W} y2={(i + 1) * CELL} stroke={NEON_THEME.gridLine} strokeWidth={0.4} />)}
    {children}
    {heightLine !== undefined && <line x1={0} x2={BOARD_W} y1={(DIAGRAM_ROWS - heightLine) * CELL} y2={(DIAGRAM_ROWS - heightLine) * CELL}
      stroke="#ffe94b" strokeWidth={0.9} strokeDasharray="3 2" />}
  </g>;
}

/** An arc over the piece's box showing the final turn. */
export function SpinArrow({ pose, turn, marker }: { pose: DiagramPose; turn: 'cw' | 'ccw'; marker: string }) {
  const cx = (pose.x + 1.5) * CELL;
  const cy = (pose.y + 1.5) * CELL;
  const r = 2 * CELL;
  const at = (deg: number) => `${cx + r * Math.cos((deg * Math.PI) / 180)} ${cy + r * Math.sin((deg * Math.PI) / 180)}`;
  const [from, to] = turn === 'cw' ? [-150, -40] : [-30, -140];
  return <path d={`M${at(from)} A${r} ${r} 0 0 ${turn === 'cw' ? 1 : 0} ${at(to)}`} fill="none" stroke="#eae4ff" strokeWidth={1.3}
    markerEnd={`url(#${marker})`} />;
}

/** The arrowhead `SpinArrow` points with. */
export function SpinMarker({ id }: { id: string }) {
  return <marker id={id} viewBox="0 0 10 10" refX="6" refY="5" markerWidth="3.4" markerHeight="3.4" orient="auto">
    <path d="M0 0L10 5L0 10z" fill="#eae4ff" />
  </marker>;
}

/** Height of the optional strip under each panel. */
export const NOTE_H = 13;

/** Two panels side by side with a caption; `boards: false` leaves them bare for pictures that are not a well. */
export function DiagramFigure({ caption, before, after, heightLine, boards = true, defs, notes }: {
  caption: string;
  before: ReactNode;
  after: ReactNode;
  heightLine?: number | undefined;
  boards?: boolean;
  defs?: ReactNode;
  /** Drawn in a strip under each panel, such as the points a turn scores. */
  notes?: { before?: ReactNode; after?: ReactNode };
}) {
  const label = (text: string, x: number) =>
    <text x={x} y={8} textAnchor="middle" fontSize={7} fontWeight={700} fill="#eae4ff" letterSpacing={0.6}>{text}</text>;
  const panel = (offset: number, content: ReactNode) => boards
    ? <Board offset={offset} heightLine={heightLine}>{content}</Board>
    : <g transform={`translate(${offset} ${TOP})`}>{content}</g>;
  const note = (offset: number, content: ReactNode) => content &&
    <g transform={`translate(${offset} ${TOP + BOARD_H + 3})`}>{content}</g>;
  return (
    <figure className={styles.diagram} data-diagram>
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT + (notes ? NOTE_H : 0)}`} aria-hidden="true" focusable="false">
        {defs && <defs>{defs}</defs>}
        {label(translate('Before'), BOARD_W / 2)}
        {label(translate('After'), BOARD_W + GAP + BOARD_W / 2)}
        {panel(0, before)}
        <path d={`M${BOARD_W + 5} ${TOP + BOARD_H / 2}h${GAP - 12}`} stroke="#eae4ff" strokeWidth={1.4} />
        <path d={`M${BOARD_W + GAP - 5} ${TOP + BOARD_H / 2}l-4 -3v6z`} fill="#eae4ff" />
        {panel(BOARD_W + GAP, after)}
        {notes && note(0, notes.before)}
        {notes && note(BOARD_W + GAP, notes.after)}
      </svg>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

/** A Before/After pair drawn from one placement, so the picture and the rules share one source. */
export function BoardDiagram({ diagram, values = {} }: { diagram: HelpDiagram; values?: MessageValues }) {
  const marker = useId();
  const frames = diagramFrames(diagram);
  return (
    <DiagramFigure caption={translate(diagram.caption, values)} heightLine={diagram.heightLine}
      defs={diagram.spin && <SpinMarker id={marker} />}
      before={<>
        {frames.clearedRows.map((y) => <RowBand key={y} y={y} color="#22f0ff" />)}
        {frames.stack.map((cell) => <Block key={`${cell.x},${cell.y}`} x={cell.x} y={cell.y} color={colors[cell.type]} />)}
        <Ghost cells={poseCells(frames.landing)} color={colors[frames.landing.type]} />
        {poseCells(frames.start).map(({ x, y }) => <Block key={`p${x},${y}`} x={x} y={y} color={colors[frames.start.type]} fresh />)}
        {frames.corners.map(({ x, y }) => <circle key={`k${x},${y}`} cx={x * CELL + CELL / 2} cy={y * CELL + CELL / 2} r={2.2}
          fill="#ffe94b" stroke="#05010f" strokeWidth={0.8} />)}
        {diagram.spin && <SpinArrow pose={frames.start} turn={diagram.spin.turn} marker={marker} />}
      </>}
      after={frames.after.map((cell) => <Block key={`${cell.x},${cell.y}`} x={cell.x} y={cell.y} color={colors[cell.type]} fresh={cell.fresh} />)}
    />
  );
}

/** One placement that counts toward a blueprint, shared by How to play and the in-game menus. */
export function BlueprintDiagram({ id }: { id: BlueprintId }) {
  return <BoardDiagram diagram={BLUEPRINT_DIAGRAMS[id]}
    values={{ total: BLUEPRINTS[id].target, spread: ROOFLINE_MAX_SPREAD, height: LOW_PROFILE_MAX_HEIGHT }} />;
}
