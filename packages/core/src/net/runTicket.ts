import { EXTENDED_BOARD, STANDARD_BOARD } from '../engine/constants';
import { localMatchConfig, type MatchConfig, type MatchMode } from '../game';
import { parseDailyChallengeId } from './dailyChallenge';
import { isRankedGameModeId, scoreScopeFor, type RankedGameModeId } from './leaderboard';
import { validateRunTicketGrant, validateRunTicketRequest } from '@neonfall/contract/validators';
import type { BlockGeometry } from '../engine/types';

export interface OrdinaryRunTicketRequest {
  kind: 'ordinary';
  gameMode: RankedGameModeId;
  matchMode: MatchMode;
  playerCount: number;
  blockGeometry?: BlockGeometry;
  extended?: boolean;
  powers?: boolean;
}

export interface DailyRunTicketRequest {
  kind: 'daily';
  challengeId: string;
}

export type RunTicketRequest = OrdinaryRunTicketRequest | DailyRunTicketRequest;

export interface RunTicketGrant {
  ticket: string;
  /** Ordinary runs must be played with this seed; Daily keeps its own. */
  seed?: number;
  issuedAt: number;
  expiresAt: number;
}

export function runTicketConfig(request: OrdinaryRunTicketRequest, seed: number): MatchConfig {
  return localMatchConfig({
    matchMode: request.matchMode, gameMode: request.gameMode, seed, playerCount: request.playerCount,
    ...(request.blockGeometry === 'projected3d' ? { blockGeometry: request.blockGeometry } : {}),
    ...(request.extended !== undefined ? { extended: request.extended } : {}),
    ...(request.powers !== undefined ? { powers: request.powers } : {}),
  });
}

export function isRunTicketRequest(value: unknown): value is RunTicketRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  // The validator strips extras in place; cross-field rules need the submitted fields.
  const original = { ...(value as Record<string, unknown>) };
  if (!validateRunTicketRequest(value)) return false;
  const request = original;
  if (request.kind === 'daily') return parseDailyChallengeId(request.challengeId) !== null;
  if (request.kind !== 'ordinary') return false;
  const count = request.playerCount;
  if ((request.matchMode === 'solo') !== (count === 1)) return false;
  if ((request.matchMode === 'coop') !== (typeof request.extended === 'boolean')) return false;
  if ((request.matchMode === 'versusWar') !== (typeof request.powers === 'boolean')) return false;
  try {
    const match = runTicketConfig(request as unknown as OrdinaryRunTicketRequest, 1);
    return match.gameMode === request.gameMode && match.matchMode === request.matchMode && scoreScopeFor(match) !== null;
  } catch {
    return false;
  }
}

export function runTicketRequestFor(config: MatchConfig): RunTicketRequest | null {
  if (config.dailyChallengeId !== undefined) {
    const daily: DailyRunTicketRequest = { kind: 'daily', challengeId: config.dailyChallengeId };
    return isRunTicketRequest(daily) ? daily : null;
  }
  if (!isRankedGameModeId(config.gameMode) || scoreScopeFor(config) === null) return null;
  const board = config.boards[0];
  const request: OrdinaryRunTicketRequest = {
    kind: 'ordinary', gameMode: config.gameMode, matchMode: config.matchMode,
    ...(config.blockGeometry === 'projected3d' ? { blockGeometry: config.blockGeometry } : {}),
    playerCount: config.boards.reduce((count, candidate) => count + candidate.players.length, 0),
    ...(config.matchMode === 'coop' ? { extended: (board?.dimensions ?? STANDARD_BOARD).width === EXTENDED_BOARD.width } : {}),
    ...(config.matchMode === 'versusWar' ? { powers: !!board?.powers } : {}),
  };
  return isRunTicketRequest(request) ? request : null;
}

export function isRunTicketGrant(value: unknown, request: RunTicketRequest): value is RunTicketGrant {
  if (!validateRunTicketGrant(value)) return false;
  const grant = value as RunTicketGrant;
  if (grant.expiresAt <= grant.issuedAt) return false;
  return request.kind === 'ordinary'
    ? typeof grant.seed === 'number' && Number.isInteger(grant.seed) && grant.seed >= 1 && grant.seed <= 0x7fffffff
    : grant.seed === undefined;
}


