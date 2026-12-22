import { create } from 'zustand';
import type { RaceChip } from './daily/race';
import type { GameModeId } from '@neonfall/core/engine/modes';
import type { BoardDimensions } from '@neonfall/core/engine/constants';
import type { EndReason, GameStatus, PlayerId } from '@neonfall/core/engine/types';
import type { BotSpec } from '@neonfall/core/engine/bots';
import type { ArchitectSnapshot, BlueprintId } from '@neonfall/core/engine/architect';
import type {
  BoardSnapshotView,
  BoardEvents,
  MatchMode,
  MatchOutcome,
  MatchSnapshot,
} from '@neonfall/core/game';
import type { StreakTier } from './streak/streakHeat';

export interface PlayerHud {
  playerId: PlayerId;
  name: string;
  connected: boolean;
  substituteBot?: BotSpec;
  botAssisted?: boolean;
  /** Round trip in milliseconds; null for local play, where there is no network. */
  ping: number | null;
  boardId: string;
  lane: number;
  score: number;
  lines: number;
  piecesPlaced: number;
  attackSent: number;
}

export interface BoardHud {
  boardId: string;
  dimensions: BoardDimensions;
  status: GameStatus;
  endReason: EndReason | null;
  score: number;
  lines: number;
  level: number;
  combo: number;
  backToBack: boolean;
  piecesPlaced: number;
  elapsedTicks: number;
  architect?: ArchitectSnapshot;
  players: PlayerHud[];
}

export type ArchitectAnnouncement =
  | { kind: 'complete'; boardId: string; blueprint: BlueprintId; reward: number; tick: number }
  | { kind: 'expired'; boardId: string; blueprint: BlueprintId; penalty: number; tick: number };

export interface MatchHudState {
  matchId: string | null;
  gameMode: GameModeId;
  matchMode: MatchMode;
  paused: boolean;
  finished: boolean;
  /** Match clock, which keeps running after the local board is out. */
  tick: number;
  outcome: MatchOutcome | null;
  boards: BoardHud[];
  /** Streak tier by board ID; `rises` counts tier-ups so the chip can replay its pop. */
  streaks: Record<string, { tier: StreakTier; rises: number; rival?: true; alert?: true }>;
  /** The seat this device plays, or null when it drives several and owns no one board. */
  localPlayerId: PlayerId | null;
  /** Players holding their identify button, asking which piece is theirs. */
  identifying: PlayerId[];
  /** Looking over the finished boards rather than the results card. */
  reviewing: boolean;
  /** Seconds still to show before play begins, or null when nothing is counting. */
  resumeCountdown: number | null;
  starting: boolean;
  gameError: string | null;
  replaySeekTick: number | null;
  architectAnnouncement: ArchitectAnnouncement | null;
  /** The latest Daily race pass to read aloud; `count` changes with each pass so repeats still announce. */
  raceAnnouncement: { text: string; count: number } | null;
  /** Rank and nearest rival, shown as a chip where no ladder fits beside the well. */
  raceChip: RaceChip | null;
}

const INITIAL: MatchHudState = {
  matchId: null,
  gameMode: 'marathon',
  matchMode: 'solo',
  paused: false,
  finished: false,
  tick: 0,
  outcome: null,
  boards: [],
  streaks: {},
  localPlayerId: null,
  identifying: [],
  reviewing: false,
  resumeCountdown: null,
  starting: false,
  gameError: null,
  replaySeekTick: null,
  architectAnnouncement: null,
  raceAnnouncement: null,
  raceChip: null,
};

/**
 * HUD-only mirror of the match. Updated at a low rate on purpose: React must never
 * re-render at frame rate, so the canvas and the HUD are driven independently.
 */
export const useMatchStore = create<MatchHudState>(() => INITIAL);

export function resetMatchHud(
  gameMode: GameModeId,
  matchMode: MatchMode,
  localPlayerId: PlayerId | null,
  matchId: string | null = null,
): void {
  useMatchStore.setState({ ...INITIAL, gameMode, matchMode, localPlayerId, matchId });
}

function toBoardHud(board: BoardSnapshotView): BoardHud {
  return {
    boardId: board.boardId,
    dimensions: board.dimensions,
    status: board.status,
    endReason: board.endReason,
    score: board.stats.score,
    lines: board.stats.lines,
    level: board.stats.level,
    combo: board.stats.combo,
    backToBack: board.stats.backToBack,
    piecesPlaced: board.stats.piecesPlaced,
    elapsedTicks: board.stats.elapsedTicks,
    ...(board.architect ? { architect: {
      ...board.architect,
      lastCompletion: board.architect.lastCompletion ? { ...board.architect.lastCompletion } : null,
    } } : {}),
    players: board.pilots.map((pilot, index) => ({
      playerId: pilot.playerId,
      name: board.players[index]?.name ?? pilot.playerId,
      connected: board.players[index]?.connected ?? true,
      ...(board.players[index]?.substituteBot ? { substituteBot: board.players[index]!.substituteBot! } : {}),
      ...(board.players[index]?.botAssisted ? { botAssisted: true } : {}),
      ping: board.players[index]?.ping ?? null,
      boardId: board.boardId,
      lane: pilot.lane,
      score: pilot.stats.score,
      lines: pilot.stats.lines,
      piecesPlaced: pilot.stats.piecesPlaced,
      attackSent: pilot.stats.attackSent,
    })),
  };
}

export function hudFromMatch(
  snapshot: MatchSnapshot,
): Omit<MatchHudState, 'paused' | 'localPlayerId' | 'reviewing' | 'identifying' | 'resumeCountdown' | 'starting' | 'gameError' | 'replaySeekTick' | 'architectAnnouncement' | 'streaks' | 'raceAnnouncement' | 'raceChip'> {
  return {
    matchId: snapshot.matchId,
    gameMode: snapshot.gameMode,
    matchMode: snapshot.matchMode,
    finished: snapshot.finished,
    tick: snapshot.tick,
    outcome: snapshot.outcome,
    boards: snapshot.boards.map(toBoardHud),
  };
}

/** Completion and expiry messages, like audio, belong to the owned well or the first unowned well. */
export function architectAnnouncement(snapshot: MatchSnapshot, events: readonly BoardEvents[], owner: PlayerId | null): MatchHudState['architectAnnouncement'] {
  if (snapshot.gameMode !== 'architect' || events.length === 0) return null;
  const board = snapshot.boards.find((candidate) => candidate.pilots.some((pilot) => pilot.playerId === owner)) ?? snapshot.boards[0];
  let latest: MatchHudState['architectAnnouncement'] = null;
  for (const entry of events) {
    if (entry.boardId !== board?.boardId) continue;
    for (const event of entry.events) {
      if (event.kind === 'blueprintComplete') latest = {
        kind: 'complete', boardId: entry.boardId, blueprint: event.blueprint, reward: event.reward, tick: snapshot.tick,
      };
      else if (event.kind === 'blueprintExpired') latest = {
        kind: 'expired', boardId: entry.boardId, blueprint: event.blueprint, penalty: event.penalty, tick: snapshot.tick,
      };
    }
  }
  return latest;
}

/** The board this device is sitting at; in local play that is simply the first one. */
export function selectLocalBoard(state: MatchHudState): BoardHud | undefined {
  const owner = state.localPlayerId;
  return (
    (owner !== null
      ? state.boards.find((board) => board.players.some((player) => player.playerId === owner))
      : undefined) ?? state.boards[0]
  );
}

export function selectAllPlayers(state: MatchHudState): PlayerHud[] {
  return state.boards.flatMap((board) => board.players);
}
