import type { BotSpec } from '../engine/bots';
import { EXTENDED_BOARD, MAX_PLAYERS, STANDARD_BOARD } from '../engine/constants';
import { createGameMode, type GameModeId } from '../engine/modes';
import type { BlockGeometry, GameConfig } from '../engine/types';
import type { BoardConfig, PlayerDescriptor } from './BoardSimulation';
import { Match, supportsMatchGameMode, type MatchConfig, type MatchMode } from './Match';

export const LOCAL_PLAYER_ID = 'p1';

export function localPlayerId(index: number): string {
  return `p${index + 1}`;
}

/** Bot brains by seat index. A gap, or null, means a human holds that seat. */
export type BotSeats = readonly (BotSpec | null | undefined)[];

export function localPlayers(
  count: number,
  config?: GameConfig,
  bots?: BotSeats,
): PlayerDescriptor[] {
  return Array.from({ length: Math.max(1, count) }, (_, index) => {
    const bot = bots?.[index];
    return {
      id: localPlayerId(index),
      name: bot ? `CPU ${index + 1}` : `Player ${index + 1}`,
      local: true,
      seat: index,
      ...(bot ? { bot } : {}),
      ...(config ? { config } : {}),
    };
  });
}

/**
 * Normalises a chosen left-to-right order of seat indices into a full permutation,
 * so a partial or malformed order can never drop a player from the match.
 */
export function normalizeSeatOrder(count: number, order?: readonly number[]): number[] {
  const taken = new Set<number>();
  const result: number[] = [];

  for (const seat of order ?? []) {
    if (Number.isInteger(seat) && seat >= 0 && seat < count && !taken.has(seat)) {
      taken.add(seat);
      result.push(seat);
    }
  }
  for (let seat = 0; seat < count; seat++) {
    if (!taken.has(seat)) result.push(seat);
  }

  return result;
}

function playersInPosition(
  request: MatchRequest & { playerCount: number; playerOrder?: readonly number[] },
): PlayerDescriptor[] {
  const players = localPlayers(request.playerCount, request.gameConfig, request.bots);
  return normalizeSeatOrder(players.length, request.playerOrder).map(
    (seat) => players[seat] as PlayerDescriptor,
  );
}

export interface MatchRequest {
  gameMode: GameModeId;
  seed: number;
  blockGeometry?: BlockGeometry;
  gameConfig?: GameConfig;
  matchId?: string;
  chillLevel?: number;
  maxDurationTicks?: number;
  /** Versus Marathon only: ends the match at this tick, survivors first, then score. */
  timeCapTicks?: number;
  dailyChallengeId?: string;
  /** Ignored in solo; multiplayer factories assign CPUs by seat. */
  bots?: BotSeats;
}

function validateArchitectRequest(request: MatchRequest): void {
  if (request.gameMode === 'architect' &&
    (request.dailyChallengeId !== undefined || request.maxDurationTicks !== undefined)) {
    throw new Error('Architect does not support Daily or duration overrides');
  }
}

function validateArchitectPlayers(request: MatchRequest & { playerCount: number }, minimum: number): void {
  if (request.gameMode === 'architect' &&
    (!Number.isInteger(request.playerCount) || request.playerCount < minimum || request.playerCount > MAX_PLAYERS)) {
    throw new Error('Invalid Architect player count');
  }
}

function chillOptions(request: MatchRequest): Pick<MatchConfig, 'chillLevel'> {
  if (request.gameMode !== 'chill' && request.chillLevel === undefined) return {};
  return { chillLevel: createGameMode(request.gameMode, request).startLevel };
}

function geometryOptions(request: MatchRequest): Pick<MatchConfig, 'blockGeometry'> {
  return request.blockGeometry === 'projected3d' ? { blockGeometry: request.blockGeometry } : {};
}

export function soloMatchConfig(request: MatchRequest): MatchConfig {
  validateArchitectRequest(request);
  return {
    ...geometryOptions(request),
    ...chillOptions(request),
    matchId: request.matchId ?? `match-${request.seed}`,
    matchMode: 'solo',
    gameMode: request.gameMode,
    seed: request.seed,
    boards: [{ boardId: 'b1', players: localPlayers(1, request.gameConfig) }],
    ...(request.maxDurationTicks !== undefined ? { maxDurationTicks: request.maxDurationTicks } : {}),
    ...(request.dailyChallengeId !== undefined ? { dailyChallengeId: request.dailyChallengeId } : {}),
  };
}

/** One board per player; boards are independent but share a piece sequence. */
export function versusMatchConfig(
  request: MatchRequest & {
    playerCount: number;
    war?: boolean;
    powers?: boolean;
    playerOrder?: readonly number[];
  },
): MatchConfig {
  validateArchitectRequest(request);
  validateArchitectPlayers(request, 2);
  if (request.gameMode === 'architect' && request.powers && !request.war) {
    throw new Error('Architect powers require War');
  }
  const boards: BoardConfig[] = playersInPosition(request).map((player, index) => ({
    boardId: `b${index + 1}`,
    players: [player],
    ...(request.powers ? { powers: true } : {}),
  }));

  return {
    ...geometryOptions(request),
    ...chillOptions(request),
    matchId: request.matchId ?? `match-${request.seed}`,
    matchMode: request.war ? 'versusWar' : 'versus',
    gameMode: request.gameMode,
    seed: request.seed,
    boards,
    ...(request.timeCapTicks !== undefined ? { timeCapTicks: request.timeCapTicks } : {}),
  };
}

/**
 * One shared board with every player piloting their own piece. Keep its canonical
 * explicit zero delay, matching the immediate clears used by every game mode.
 */
export function coopMatchConfig(
  request: MatchRequest & {
    playerCount: number;
    extended?: boolean;
    playerOrder?: readonly number[];
  },
): MatchConfig {
  validateArchitectRequest(request);
  validateArchitectPlayers(request, 2);
  return {
    ...geometryOptions(request),
    ...chillOptions(request),
    matchId: request.matchId ?? `match-${request.seed}`,
    matchMode: 'coop',
    gameMode: request.gameMode,
    seed: request.seed,
    boards: [
      {
        boardId: 'b1',
        players: playersInPosition(request),
        dimensions: request.extended ? EXTENDED_BOARD : STANDARD_BOARD,
        clearDelayTicks: 0,
      },
    ],
  };
}

export function teamWarMatchConfig(
  request: MatchRequest & { playerCount: number; playerOrder?: readonly number[] },
): MatchConfig {
  validateArchitectRequest(request);
  if (request.playerCount !== 4) throw new Error('Team War requires four players');
  const players = playersInPosition(request);
  return {
    ...geometryOptions(request),
    ...chillOptions(request),
    matchId: request.matchId ?? `match-${request.seed}`,
    matchMode: 'teamWar',
    gameMode: supportsMatchGameMode('teamWar', request.gameMode) ? request.gameMode : 'marathon',
    seed: request.seed,
    boards: [0, 1].map((team) => ({
      boardId: `b${team + 1}`,
      players: players.slice(team * 2, team * 2 + 2),
      dimensions: STANDARD_BOARD,
      clearDelayTicks: 0,
    })),
  };
}

export interface LocalMatchRequest extends MatchRequest {
  matchMode: MatchMode;
  playerCount: number;
  extended?: boolean;
  /** Charged pieces, offered only alongside versus war. */
  powers?: boolean;
  /** Seat indices left to right. Omit for the default Player 1, 2, 3, 4 order. */
  playerOrder?: readonly number[];
}

export function localMatchConfig(request: LocalMatchRequest): MatchConfig {
  validateArchitectRequest(request);
  validateArchitectPlayers(request, 1);
  if (request.gameMode === 'architect' && (!supportsMatchGameMode(request.matchMode, request.gameMode) ||
    (request.matchMode === 'solo' && request.playerCount !== 1) ||
    (request.playerCount > 1 && ((request.extended && request.matchMode !== 'coop') ||
      (request.powers && request.matchMode !== 'versusWar'))))) {
    throw new Error('Invalid Architect match options');
  }
  if (request.matchMode === 'teamWar') return teamWarMatchConfig(request);
  if (request.playerCount <= 1) return soloMatchConfig(request);

  switch (request.matchMode) {
    case 'coop':
      return coopMatchConfig({ ...request, extended: request.extended ?? false });
    case 'versusWar':
      return versusMatchConfig({ ...request, war: true, powers: request.powers ?? false });
    case 'versus':
      return versusMatchConfig({ ...request, war: false });
    default:
      return soloMatchConfig(request);
  }
}

export function createMatch(config: MatchConfig): Match {
  return new Match(config);
}
