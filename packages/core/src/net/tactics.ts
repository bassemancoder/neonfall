import type { BotDifficulty } from '../engine/bots';
import { createGrid } from '../engine/board';
import { isBlockGeometry, type BlockGeometry, type PlayerId } from '../engine/types';
import {
  tacticsBoardForCells, TACTICS_MAX_PATH, TACTICS_MAX_PIECES_PER_PLAYER, TACTICS_MAX_PLAYERS, TACTICS_MIN_PLAYERS,
  TACTICS_TURN_SECONDS,
  type TacticsConfig, type TacticsLength, type TacticsOutcome, type TacticsStep, type TacticsTurn, type TacticsView,
} from '../engine/tactics';
import type { TacticsGameStats } from '../engine/tacticsStats';
import { validateClientConfigure, validateClientTacticsTurn } from '@neonfall/contract/validators';

/** Present only on Tactics rooms; the real-time fields are then placeholders. */
export interface TacticsRoomSettings {
  length: TacticsLength;
  /** Hides the points and dynamics previews while steering; presentation only. */
  advanced?: boolean;
}

export function isTacticsLength(value: unknown): value is TacticsLength {
  return validateClientConfigure({
    type: 'configure', lobbyRevision: 0,
    settings: { matchMode: 'solo', gameMode: 'marathon', extended: false, powers: false, tactics: { length: value } },
  });
}

/** A turn or draft as the steering device sends it; the server measures time itself. */
export interface TacticsMove {
  turn: number;
  pick: number;
  fromHold: boolean;
  path: TacticsStep[];
  burn?: boolean;
  blow?: boolean;
}

export function parseTacticsMove(value: unknown): TacticsMove | null {
  if (!validateClientTacticsTurn({ type: 'tacticsTurn', matchId: 'contract-validation', move: value })) return null;
  const move = value as unknown as Record<string, unknown>;
  if (!Array.isArray(move.path) || move.path.length > TACTICS_MAX_PATH) return null;
  if (move.burn === true && move.blow === true) return null;
  const path: TacticsStep[] = [];
  for (const step of move.path as unknown[]) path.push(step as TacticsStep);
  const parsed = { turn: move.turn as number, pick: move.pick as number, fromHold: move.fromHold as boolean, path };
  return move.burn === true ? { ...parsed, burn: true } : move.blow === true ? { ...parsed, blow: true } : parsed;
}

type TacticsWireConfig = Omit<TacticsView['config'], 'blockGeometry'> & {
  readonly blockGeometry?: BlockGeometry;
};

export interface TacticsWireView extends Omit<TacticsView, 'grid' | 'config'> {
  config: TacticsWireConfig;
  cells: number[];
}

export function encodeTacticsView(view: TacticsView): TacticsWireView {
  const { grid, ...rest } = view;
  return { ...rest, cells: [...grid.cells] };
}

/** The server is trusted; this only guards against a mismatched or truncated message. */
export function decodeTacticsView(wire: TacticsWireView): TacticsView | null {
  if (!Array.isArray(wire.cells)) return null;
  const dimensions = tacticsBoardForCells(wire.cells.length);
  if (!dimensions) return null;
  const grid = createGrid(dimensions);
  grid.cells.set(wire.cells);
  const { cells: _cells, ...rest } = wire;
  return {
    ...rest,
    config: { ...rest.config, blockGeometry: rest.config.blockGeometry ?? 'planar' },
    grid,
  };
}

export interface TacticsSeat {
  playerId: PlayerId;
  name: string;
  bot?: BotDifficulty;
  connected: boolean;
  /** A Normal CPU is taking this absent human's turns. */
  substitute: boolean;
}

export interface TacticsRoundState {
  matchId: string;
  view: TacticsWireView;
  seats: TacticsSeat[];
  /** Milliseconds left on the current turn when sent, or null once the game is over. */
  remainingMs: number | null;
  last?: { move: TacticsMove; outcome: TacticsOutcome; heatBefore: number; byCpu?: boolean };
  /** Present once the game has finished. */
  stats?: TacticsGameStats;
  /** The whole game for playback, sent only at results so the seed stays secret during play. */
  replay?: TacticsReplay;
}

export interface TacticsReplay {
  config: TacticsReplayConfig;
  turns: TacticsTurn[];
}

export type TacticsReplayConfig = Required<Omit<TacticsConfig, 'blockGeometry'>> &
  Pick<TacticsConfig, 'blockGeometry'>;

function isWhole(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

/** Shape checks only; `tacticsHistory` then rejects any turn the rules refuse. */
export function parseTacticsReplay(value: unknown): TacticsReplay | null {
  if (typeof value !== 'object' || value === null) return null;
  const { config, turns } = value as Record<string, unknown>;
  if (typeof config !== 'object' || config === null || !Array.isArray(turns)) return null;
  const c = config as Record<string, unknown>;
  if (!isWhole(c.seed, 0, 0xffffffff) || !isWhole(c.players, TACTICS_MIN_PLAYERS, TACTICS_MAX_PLAYERS) ||
    !isWhole(c.piecesPerPlayer, 1, TACTICS_MAX_PIECES_PER_PLAYER) || !isWhole(c.firstPlayer, 0, c.players - 1) ||
    (c.rotationMode !== 'srs' && c.rotationMode !== 'stable') ||
    (c.blockGeometry !== undefined && !isBlockGeometry(c.blockGeometry))) return null;
  if (turns.length > c.players * c.piecesPerPlayer) return null;
  const parsed: TacticsTurn[] = [];
  for (const entry of turns) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const { seconds: _seconds, ...moveFields } = entry as Record<string, unknown>;
    const move = parseTacticsMove(moveFields);
    if (!move) return null;
    const seconds = (entry as Record<string, unknown>).seconds;
    if (seconds !== undefined && !isWhole(seconds, 0, TACTICS_TURN_SECONDS)) return null;
    parsed.push(seconds === undefined ? move : { ...move, seconds });
  }
  return {
    config: {
      seed: c.seed, players: c.players, piecesPerPlayer: c.piecesPerPlayer, firstPlayer: c.firstPlayer,
      rotationMode: c.rotationMode,
      ...(c.blockGeometry === 'projected3d' ? { blockGeometry: c.blockGeometry } : {}),
    },
    turns: parsed,
  };
}
