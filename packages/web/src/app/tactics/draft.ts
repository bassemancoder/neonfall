import { absoluteCells } from '@neonfall/core/engine/board';
import type { Cell } from '@neonfall/core/engine/pieces';
import {
  burnFalls, landTacticsPiece, scoreTacticsPlacement, spawnTacticsPiece, stepTacticsPiece, tacticsBlowPreview, tacticsBurnTargets,
  tacticsCurrentPlayer, tacticsPieceFor, tacticsTurnAction, TACTICS_DANGER_ROWS, TACTICS_MAX_PATH, TACTICS_STEPS,
  type TacticsAction, type TacticsBlowPreview, type TacticsPiece, type TacticsView as FullView, type TacticsStep, type TacticsTurn,
} from '@neonfall/core/engine/tactics';
import type { TacticsFrame } from '@/render/TacticsRenderer';

/** Only what steering needs, so the full local state and an online view both fit. */
type TacticsView = Pick<FullView, 'config' | 'grid' | 'turn' | 'market' | 'holds'>;

/** The piece a player is steering before confirming; nothing here reaches the game yet. */
export interface TacticsDraft {
  turn: number;
  pick: number;
  fromHold: boolean;
  piece: TacticsPiece;
  path: readonly TacticsStep[];
  /** Build, burn or blow when dropped. */
  action: TacticsAction;
}

export function startDraft(
  state: TacticsView, pick: number, fromHold: boolean, action: TacticsAction = 'build',
): TacticsDraft | null {
  const type = tacticsPieceFor(state, pick, fromHold);
  const piece = type ? spawnTacticsPiece(state.grid, type, state.config.blockGeometry) : null;
  return piece ? { turn: state.turn, pick, fromHold, piece, path: [], action } : null;
}

const ACTION_CYCLE: readonly TacticsAction[] = ['build', 'blow', 'burn'];

/** Build, then Blow, then Burn, then Build again. */
export function nextAction(action: TacticsAction): TacticsAction {
  return ACTION_CYCLE[(ACTION_CYCLE.indexOf(action) + 1) % ACTION_CYCLE.length] as TacticsAction;
}

/**
 * A refused move leaves the draft unchanged, exactly as the rules would reject it. Accepted moves keep
 * the path short: steps are deterministic from the piece state, so returning to an earlier state cuts the
 * path back to that point, and a path that still reaches the rules' limit is rebuilt as a shortest one.
 * Wiggling left and right therefore never exhausts `TACTICS_MAX_PATH` and freezes the piece.
 */
export function stepDraft(state: TacticsView, draft: TacticsDraft, step: TacticsStep): TacticsDraft {
  const piece = stepTacticsPiece(state.grid, draft.piece, step, state.config.rotationMode);
  if (!piece) return draft;
  const path = compactPath(state, draft, piece, step);
  return path ? { ...draft, piece, path } : draft;
}

function compactPath(
  state: TacticsView, draft: TacticsDraft, piece: TacticsPiece, step: TacticsStep,
): readonly TacticsStep[] | null {
  const spawn = spawnTacticsPiece(state.grid, draft.piece.type, state.config.blockGeometry);
  if (!spawn) return null;
  let at: TacticsPiece | null = spawn;
  for (let index = 0; at; index++) {
    if (samePiece(at, piece)) return draft.path.slice(0, index);
    if (index === draft.path.length) break;
    at = stepTacticsPiece(state.grid, at, draft.path[index] as TacticsStep, state.config.rotationMode);
  }
  if (draft.path.length < TACTICS_MAX_PATH) return [...draft.path, step];
  return shortestPath(state, spawn, piece);
}

const SHORTEST_PATH_STATES = 60_000;

function shortestPath(state: TacticsView, start: TacticsPiece, target: TacticsPiece): TacticsStep[] | null {
  const pieces = [start];
  const parents = [-1];
  const steps: (TacticsStep | null)[] = [null];
  const seen = new Set([pieceKey(start)]);
  for (let index = 0; index < pieces.length && pieces.length < SHORTEST_PATH_STATES; index++) {
    const from = pieces[index] as TacticsPiece;
    if (samePiece(from, target)) {
      const path: TacticsStep[] = [];
      for (let at = index; (parents[at] as number) >= 0; at = parents[at] as number) path.push(steps[at] as TacticsStep);
      return path.length <= TACTICS_MAX_PATH ? path.reverse() : null;
    }
    for (const next of TACTICS_STEPS) {
      const moved = stepTacticsPiece(state.grid, from, next, state.config.rotationMode);
      if (!moved) continue;
      const key = pieceKey(moved);
      if (seen.has(key)) continue;
      seen.add(key);
      pieces.push(moved);
      parents.push(index);
      steps.push(next);
    }
  }
  return null;
}

/** Every field `stepTacticsPiece` reads or the rules score, so equal keys replay identically. */
function pieceKey(piece: TacticsPiece): string {
  return `${piece.type}:${piece.rotation}:${piece.projectedOrientation ?? '-'}:${piece.x}:${piece.y}:${piece.rotatedLast ? 1 : 0}:${piece.kickIndex}`;
}

function samePiece(a: TacticsPiece, b: TacticsPiece): boolean {
  return pieceKey(a) === pieceKey(b);
}

export function draftTurn(draft: TacticsDraft): TacticsTurn {
  const turn = { turn: draft.turn, pick: draft.pick, fromHold: draft.fromHold, path: draft.path };
  return draft.action === 'burn' ? { ...turn, burn: true } : draft.action === 'blow' ? { ...turn, blow: true } : turn;
}

export interface BurnPreview {
  /** Blocks the burn would destroy. */
  targets: Cell[];
  /** Blocks that would then fall, where they stand now. */
  falling: Cell[];
}

/** What this draft would destroy and drop if dropped now as a burn, or null when it does not burn. */
export function draftBurnPreview(state: TacticsView, draft: TacticsDraft): BurnPreview | null {
  if (draft.action !== 'burn') return null;
  const targets = tacticsBurnTargets(state.grid, landTacticsPiece(state.grid, draft.piece));
  const falling = burnFalls(state.grid, targets).map(({ x, from }) => ({ x, y: from }));
  return { targets, falling };
}

/** What this draft would shove, knock out and drop if dropped now as a blow, or null when it does not blow. */
export function draftBlowPreview(state: TacticsView, draft: TacticsDraft): TacticsBlowPreview | null {
  if (draft.action !== 'blow') return null;
  const landed = landTacticsPiece(state.grid, draft.piece);
  return tacticsBlowPreview(state.grid, { piece: landed.type, cells: pieceCells(landed), player: tacticsCurrentPlayer(state) });
}

/** The piece can be changed only while part of it is still above the danger line. */
export function canSwap(state: TacticsView, draft: TacticsDraft): boolean {
  const line = state.grid.dimensions.visibleTop + TACTICS_DANGER_ROWS;
  return pieceCells(draft.piece).some((cell) => cell.y < line);
}

export function pieceCells(piece: TacticsPiece): Cell[] {
  return absoluteCells(
    piece.type, piece.rotation, piece.x, piece.y, piece.projectedOrientation,
  );
}

export function draftGhost(state: TacticsView, draft: TacticsDraft): Cell[] {
  return pieceCells(landTacticsPiece(state.grid, draft.piece));
}

/** Replays a known path one step at a time, for showing a CPU or remote player's move. */
export function draftAlong(state: TacticsView, turn: TacticsTurn, steps: number): TacticsDraft | null {
  let draft = startDraft(state, turn.pick, turn.fromHold, tacticsTurnAction(turn));
  if (!draft) return null;
  for (const step of turn.path.slice(0, steps)) draft = stepDraft(state, draft, step);
  return draft;
}

/** Points each player would gain or lose if the draft dropped now, before the turn clock. */
export function draftAwards(state: TacticsView & Pick<FullView, 'heat' | 'pot'>, draft: TacticsDraft): number[] {
  return scoreTacticsPlacement(state, landTacticsPiece(state.grid, draft.piece), draft.action).awards;
}

const HIDDEN_BLOW: TacticsBlowPreview = { left: [], right: [], knocked: [], falling: [] };

/**
 * The board for a shown draft. Advanced hides what the drop would do (burn targets, pushes, knock-outs,
 * falls) but keeps the ghost and its dashed burn or blow outline: empty lists draw the outline alone.
 */
export function draftFrame(
  state: TacticsView, shown: TacticsDraft | null, seat: number, advanced: boolean,
): Omit<TacticsFrame, 'animated'> {
  const piece = shown ? { cells: pieceCells(shown.piece), type: shown.piece.type, seat } : null;
  const ghost = shown ? draftGhost(state, shown) : null;
  if (advanced) {
    const action = shown?.action;
    return {
      grid: state.grid, dangerRows: TACTICS_DANGER_ROWS, piece, ghost,
      burnTargets: action === 'burn' ? [] : null, burnFalling: null, blow: action === 'blow' ? HIDDEN_BLOW : null,
    };
  }
  const burn = shown ? draftBurnPreview(state, shown) : null;
  return {
    grid: state.grid, dangerRows: TACTICS_DANGER_ROWS, piece, ghost,
    burnTargets: burn?.targets ?? null, burnFalling: burn?.falling ?? null,
    blow: shown ? draftBlowPreview(state, shown) : null,
  };
}

/**
 * Points shown on the score chips: what the last turn just earned while that is on show, otherwise the
 * steered draft's preview, which Advanced hides.
 */
export function chipAwards(
  state: TacticsView & Pick<FullView, 'heat' | 'pot'>, shown: TacticsDraft | null, advanced: boolean,
  landed: LandedAwards | null,
): { awards: readonly number[]; landed: boolean } | null {
  if (landed) return { awards: landed.awards, landed: true };
  if (advanced || !shown || shown.turn !== state.turn) return null;
  return { awards: draftAwards(state, shown), landed: false };
}

/** What one landed turn gave each seat, kept on show for a moment after the lock. */
export interface LandedAwards {
  /** Counts landings, so a new one restarts the chip's entrance. */
  id: number;
  awards: readonly number[];
}

/**
 * Someone else's turn as this device shows it: their relayed move once one arrives, and until
 * then the first market piece at spawn, which is where their own device starts the turn.
 */
export function watchedDraft(
  state: TacticsView,
  finished: boolean,
  relayed: TacticsTurn | null,
  steps: number,
): TacticsDraft | null {
  if (finished) return null;
  if (relayed && relayed.turn === state.turn) return draftAlong(state, relayed, steps);
  return startDraft(state, 0, false);
}

/** A CPU's path plays out at this pace; the server waits the same time before landing it. */
export function cpuStepMs(steps: number): number {
  return steps > 0 ? Math.min(70, 900 / steps) : 0;
}
