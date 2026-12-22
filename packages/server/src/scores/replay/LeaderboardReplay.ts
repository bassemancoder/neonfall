import { STANDARD_BOARD } from '@neonfall/core/engine/constants';
import { DEFAULT_GAME_CONFIG } from '@neonfall/core/engine/types';
import type { MatchReplay } from '@neonfall/core/game';
import {
  isLeaderboardReplayRecording, isRankedGameModeId, leaderboardMatchReplay, publicReplayVersionFor, scoreScopeFor,
  type LeaderboardReplayRecording, type LeaderboardScope, type RankedGameModeId,
} from '@neonfall/core/net';
import { decodeReplayRecording, encodeReplayRecording, type StoredReplay } from './ReplayRecording';

export async function encodeLeaderboardReplay(replay: MatchReplay): Promise<StoredReplay | null> {
  const config = replay.config;
  const scope = scoreScopeFor(config);
  if (!scope || replay.version !== 1 || !isRankedGameModeId(config.gameMode)) return null;
  const pilots = config.boards.flatMap((board) => board.players);
  const recording = {
    version: publicReplayVersionFor(config.gameMode, scope, config.blockGeometry),
    gameMode: config.gameMode, scope,
    ...(config.blockGeometry === 'projected3d' ? { blockGeometry: config.blockGeometry } : {}),
    seed: config.seed,
    extended: scope === 'coopWide',
    playerOrder: pilots.map((player) => player.seat),
    players: [...pilots].sort((left, right) => left.seat - right.seat).map((player) => ({
      rotationMode: player.config?.rotationMode ?? 'srs',
      softDropMultiplier: player.config?.softDropMultiplier ?? DEFAULT_GAME_CONFIG.softDropMultiplier,
    })),
    frames: replay.frames.filter((frame) => frame.tick <= replay.totalTicks && frame.actions.length > 0)
      .map((frame) => ({ tick: frame.tick, playerId: scope === 'solo' ? 'p1' : frame.playerId, actions: [...frame.actions] }))
      .sort((left, right) => left.tick - right.tick),
    totalTicks: replay.totalTicks,
  };
  if (!isLeaderboardReplayRecording(recording)) return null;
  const canonical = leaderboardMatchReplay(recording).config;
  for (const [index, board] of config.boards.entries()) {
    const expected = canonical.boards[index];
    const dimensions = board.dimensions ?? STANDARD_BOARD;
    const expectedDimensions = expected.dimensions ?? STANDARD_BOARD;
    if (board.boardId !== expected.boardId || !!board.powers !== !!expected.powers || board.clearDelayTicks !== expected.clearDelayTicks ||
      (Object.keys(STANDARD_BOARD) as Array<keyof typeof STANDARD_BOARD>).some((key) => dimensions[key] !== expectedDimensions[key])) return null;
  }
  try {
    return await encodeReplayRecording(recording);
  } catch {
    return null;
  }
}

export async function decodeLeaderboardReplay(
  stored: StoredReplay,
  board: { gameMode: RankedGameModeId; scope: LeaderboardScope },
): Promise<LeaderboardReplayRecording> {
  const recording = await decodeReplayRecording(stored, publicReplayVersionFor(board.gameMode, board.scope));
  if (!isLeaderboardReplayRecording(recording)) throw new Error('Invalid leaderboard replay');
  return recording;
}