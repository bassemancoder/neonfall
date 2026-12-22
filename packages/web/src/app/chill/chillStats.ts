import { EXTENDED_BOARD, MAX_PLAYERS } from '@neonfall/core/engine/constants';
import { DEFAULT_CHILL_LEVEL, isChillLevel } from '@neonfall/core/engine/modes';
import type { MatchConfig } from '@neonfall/core/game';
import type { MatchHudState } from '../store';
import { isBlockGeometry, type BlockGeometry } from '@neonfall/core/engine/types';

export const CHILL_CATEGORIES = ['solo', 'coop', 'coopExtended', 'versus', 'versusWar', 'versusWarPowers', 'teamWar'] as const;
export type ChillCategory = (typeof CHILL_CATEGORIES)[number];
export type ChillOwnership = { source: 'local' } | { source: 'online'; playerId: string | null };

export interface ChillRecord {
  id: string;
  category: ChillCategory;
  level: number;
  score: number;
  lines: number;
  piecesPlaced: number;
  elapsedTicks: number;
  matchTicks: number;
  at: number;
  source: 'local' | 'online';
  playerCount: number;
  botCount: number;
  substituteAssisted?: boolean;
  seat: number;
  team: 'A' | 'B' | null;
  blockGeometry?: BlockGeometry;
}

export interface ChillStats {
  bests: Partial<Record<ChillCategory, ChillRecord>>;
  history: Partial<Record<ChillCategory, ChillRecord[]>>;
  geometryBests?: Partial<Record<ChillCategory, ChillRecord>>;
  geometryHistory?: Partial<Record<ChillCategory, ChillRecord[]>>;
}

export interface SavedChillResult {
  record: ChillRecord;
  best: ChillRecord;
  isRecord: boolean;
}

export function chillCategory(config: MatchConfig): ChillCategory {
  if (config.matchMode === 'coop' && config.boards[0]?.dimensions?.width === EXTENDED_BOARD.width) return 'coopExtended';
  if (config.matchMode === 'versusWar' && config.boards.some((board) => board.powers)) return 'versusWarPowers';
  return config.matchMode;
}

export function parseChillRecord(value: unknown): ChillRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as ChillRecord;
  const blockGeometry = record.blockGeometry ?? 'planar';
  if (record.substituteAssisted !== undefined && typeof record.substituteAssisted !== 'boolean') return null;
  if (typeof record.id !== 'string' || record.id.length === 0 || record.id.length > 128 ||
    !(CHILL_CATEGORIES as readonly unknown[]).includes(record.category) || !isChillLevel(record.level) ||
    ![record.score, record.lines, record.piecesPlaced, record.elapsedTicks, record.matchTicks, record.at,
      record.playerCount, record.botCount, record.seat].every((count) => Number.isSafeInteger(count) && count >= 0) ||
    record.matchTicks === 0 || record.elapsedTicks > record.matchTicks || record.at > 8_640_000_000_000_000 ||
    record.playerCount < 1 || record.playerCount > MAX_PLAYERS || record.botCount >= record.playerCount || record.seat >= record.playerCount ||
    (record.source !== 'local' && record.source !== 'online') || !isBlockGeometry(blockGeometry) ||
    (record.category === 'teamWar' ? record.team !== 'A' && record.team !== 'B' : record.team !== null)) return null;
  return {
    id: record.id, category: record.category, level: record.level, score: record.score,
    lines: record.lines, piecesPlaced: record.piecesPlaced, elapsedTicks: record.elapsedTicks,
    matchTicks: record.matchTicks, at: record.at, source: record.source,
    playerCount: record.playerCount, botCount: record.botCount, seat: record.seat, team: record.team,
    ...(blockGeometry === 'projected3d' ? { blockGeometry } : {}),
    ...(record.substituteAssisted ? { substituteAssisted: true } : {}),
  };
}

export function newChillAttemptId(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(16).padStart(8, '0')).join('');
}

export function makeChillRecord(
  config: MatchConfig,
  state: Pick<MatchHudState, 'matchId' | 'gameMode' | 'matchMode' | 'finished' | 'outcome' | 'boards' | 'tick'>,
  ownership: ChillOwnership,
  attemptId: string,
  at: number,
): ChillRecord | null {
  if (config.gameMode !== 'chill' || state.gameMode !== 'chill' || state.matchId !== config.matchId ||
    state.matchMode !== config.matchMode || !state.finished || !state.outcome?.finished) return null;
  const players = config.boards.flatMap((board) => board.players);
  const humans = players.filter((player) => !player.bot);
  const owner = ownership.source === 'local'
    ? humans.sort((first, second) => first.seat - second.seat)[0]
    : humans.find((player) => player.id === ownership.playerId);
  if (!owner) return null;
  const boardIndex = config.boards.findIndex((board) => board.players.some((player) => player.id === owner.id));
  const board = state.boards.find((candidate) => candidate.boardId === config.boards[boardIndex]?.boardId);
  const level = config.chillLevel ?? DEFAULT_CHILL_LEVEL;
  if (!board || board.level !== level) return null;
  return parseChillRecord({
    id: ownership.source === 'local' ? `local:${attemptId}` : `online:${config.matchId}:${owner.id}`,
    category: chillCategory(config), level, score: board.score, lines: board.lines,
    piecesPlaced: board.piecesPlaced, elapsedTicks: board.elapsedTicks, matchTicks: state.tick,
    at, source: ownership.source, playerCount: players.length, botCount: players.length - humans.length,
    blockGeometry: config.blockGeometry ?? 'planar',
    seat: owner.seat, team: config.matchMode === 'teamWar' ? boardIndex === 0 ? 'A' : 'B' : null,
    substituteAssisted: state.boards.some((entry) => entry.players.some((player) => player.botAssisted)),
  });
}