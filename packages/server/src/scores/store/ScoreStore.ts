import {
  BOARD_CAPACITY,
  LEADERBOARD_SCOPES,
  RANKED_GAME_MODE_IDS,
  compareEntries,
  improvesOn,
  isControlType,
  leaderboardSupportsMode,
  sameScoreSlot,
  type ControlType,
  type LeaderboardScope,
  type ScoreEntry,
  type ScoreSource,
} from '@neonfall/core/net';
import type { GameModeId } from '@neonfall/core/engine/modes';
import type { BlockGeometry } from '@neonfall/core/engine/types';

export interface BoardKey {
  gameMode: GameModeId;
  scope: LeaderboardScope;
}

export const ACTIVE_BOARDS: readonly BoardKey[] = LEADERBOARD_SCOPES.flatMap((scope) =>
  RANKED_GAME_MODE_IDS.filter((gameMode) => leaderboardSupportsMode(scope, gameMode)).map((gameMode) => ({ gameMode, scope })));

export type ScoreWriteResult = 'written' | 'saved' | 'notBetter';

export interface ScoreMetadata extends ScoreEntry {
  source: ScoreSource;
  controlType: ControlType;
  replayId?: string;
  replayVersion?: number;
}

export function scoreBlockGeometry(entry: Pick<ScoreEntry, 'blockGeometry'>): BlockGeometry {
  return entry.blockGeometry ?? 'planar';
}

export interface ScoreRecord extends ScoreMetadata {
  replayData?: string;
}

export function scoreMetadata(entry: ScoreRecord): ScoreMetadata {
  const { replayData: _replayData, ...metadata } = entry;
  return { ...metadata, blockGeometry: scoreBlockGeometry(metadata) };
}

export interface ScoreStore {
  /** In ranking order, best first. A board never holds more rows than its capacity. */
  top(board: BoardKey): Promise<ScoreMetadata[]>;
  leader(board: BoardKey, replayId: string): Promise<ScoreRecord | null>;
  /** Atomically retains the owner's best row for this input and trims overflow. */
  put(board: BoardKey, entry: ScoreRecord): Promise<ScoreWriteResult>;
  /** Removes the owner's rows, replays included, from every active board; returns how many existed. */
  deleteOwner(playerId: string): Promise<number>;
}

export class ScoreStoreUnavailable extends Error {
  readonly stage: 'read' | 'write';

  constructor(stage: 'read' | 'write', cause?: unknown) {
    super('Score store temporarily unavailable', { cause });
    this.stage = stage;
  }
}

function keyOf(board: BoardKey): string {
  return `${board.gameMode}:${board.scope}`;
}

/**
 * The store used whenever no Cosmos endpoint is configured, which covers local
 * development, CI and the end to end suite. Same capacity rule, no network.
 */
export class MemoryScoreStore implements ScoreStore {
  private readonly boards = new Map<string, ScoreRecord[]>();

  async top(board: BoardKey): Promise<ScoreMetadata[]> {
    return (this.boards.get(keyOf(board)) ?? []).map(scoreMetadata);
  }

  async leader(board: BoardKey, replayId: string): Promise<ScoreRecord | null> {
    const leader = this.boards.get(keyOf(board))?.[0];
    return leader ? { ...scoreMetadata(leader),
      ...(leader.replayId === replayId && leader.replayData ? { replayData: leader.replayData } : {}),
    } : null;
  }

  async put(board: BoardKey, entry: ScoreRecord): Promise<ScoreWriteResult> {
    if (!isControlType(entry.controlType)) throw new Error('Invalid leaderboard control type');
    const key = keyOf(board);
    const current = this.boards.get(key) ?? [];
    const previous = current.find((row) => sameScoreSlot(row, entry));
    if (previous && entry.replayHash && previous.replayHash === entry.replayHash) return 'saved';
    if (previous && !improvesOn(board.gameMode, entry, previous)) return 'notBetter';
    const rows = current.filter((row) => !sameScoreSlot(row, entry));

    rows.push({ ...entry });
    rows.sort((a, b) => compareEntries(board.gameMode, a, b));
    this.boards.set(key, rows.slice(0, BOARD_CAPACITY));
    return 'written';
  }

  async deleteOwner(playerId: string): Promise<number> {
    let deleted = 0;
    for (const [key, rows] of this.boards) {
      const kept = rows.filter((row) => row.playerId !== playerId);
      deleted += rows.length - kept.length;
      this.boards.set(key, kept);
    }
    return deleted;
  }
}
