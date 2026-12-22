import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { exceedsHumanPieceRate, humanPaceViolation, isAccountName, isAccountOwnerId, isControlType, isRankedGameModeId, SCORE_MAX_ATTEMPTS, scoreRetryDelay, scoreRulesVersionFor, scoreScopeFor, type SubmitResult } from '@neonfall/core/net';
import type { CompletedRoomRound } from '../rooms/Room';
import { roomLeaderboardEligibility } from '../rooms/RoomRound';
import type { ProfileStore } from '../profiles/ProfileStore';
import type { Leaderboard } from './Leaderboard';
import { ScoreStoreUnavailable, type ScoreRecord } from './store/ScoreStore';
import { encodeLeaderboardReplay } from './replay/LeaderboardReplay';
import { logScoreFailure } from './diagnostics';
import { logIntegrityRejection, type RunContext } from './integrity';
import { errorFields, log } from '../log';
import { measureBlocking } from '../blocking';

export interface OnlineScoreOptions {
  random?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
  diagnose?: typeof logScoreFailure;
}

/** The recorded hard-drop pace, or each board's piece rate when the recording overflowed. */
function roundPace(round: CompletedRoomRound) {
  const { config, snapshot } = round;
  const recorded = round.replay?.config.matchId === config.matchId ? round.replay : null;
  const pace = recorded ? measureBlocking('hostedPace', () => humanPaceViolation(recorded.frames, snapshot.tick, true)) : null;
  const fastBoard = recorded ? -1 : snapshot.boards.findIndex((board) =>
    exceedsHumanPieceRate(board.stats.piecesPlaced, board.stats.elapsedTicks, board.players.length));
  return { pace, fastBoard };
}

/**
 * Adds each signed-in human's own play from a ranked round to their daily lines and lifetime totals. The
 * server ran the match, so the totals are exact; a failed write is logged and never retried.
 */
export async function awardOnlineLines(profiles: ProfileStore, round: CompletedRoomRound, now: () => number): Promise<void> {
  const { config, snapshot } = round;
  if (!snapshot.finished || snapshot.matchId !== config.matchId ||
    roomLeaderboardEligibility(config, round.scoreOwner, round.scorePlayerId ?? null, round.botAssisted).state !== 'eligible') return;
  const { pace, fastBoard } = roundPace(round);
  if (pace || fastBoard >= 0) return;
  for (const participant of round.participants) {
    if (participant.bot || !participant.profileAccount) continue;
    const board = snapshot.boards.find((candidate) => candidate.pilots.some((pilot) => pilot.playerId === participant.playerId));
    const pilot = board?.pilots.find((candidate) => candidate.playerId === participant.playerId);
    if (!board || !pilot) continue;
    try {
      await profiles.award(participant.profileAccount, {
        kind: 'lines', lines: {
          key: `online:${config.matchId}`, count: pilot.stats.lines,
          played: { games: 1, pieces: pilot.stats.piecesPlaced, ticks: board.stats.elapsedTicks },
        },
      }, now());
    } catch (error) {
      log.warn('profileLinesFailed', { source: 'online', ...errorFields(error) });
    }
  }
}

/**
 * Writes what an online match ended up scoring. The server ran the simulation, so there
 * is nothing to replay here; credit comes from the starting roster, while later CPU
 * substitution permanently removes ranked eligibility.
 */
export async function recordOnlineResults(
  leaderboard: Leaderboard,
  round: CompletedRoomRound,
  now: () => number,
  options: OnlineScoreOptions = {},
): Promise<SubmitResult | undefined> {
  const { config, snapshot, scoreOwner: owner } = round;
  if (!owner || !isAccountOwnerId(owner.playerId) || !isAccountName(owner.name) || !snapshot.finished || !snapshot.outcome.finished) return;
  if (snapshot.matchId !== config.matchId || snapshot.matchMode !== config.matchMode ||
    snapshot.gameMode !== config.gameMode) return;
  const scope = scoreScopeFor(config);
  const gameMode = config.gameMode;
  if (scope === null || !isRankedGameModeId(gameMode)) return;
  if (round.botAssisted) {
    const result: SubmitResult = { accepted: false, rank: null, reason: 'ineligible' };
    round.sendScoreStatus({ state: 'result', result });
    return result;
  }
  const run: RunContext = { source: 'online', gameMode, scope, playerId: owner.playerId, name: owner.name };
  const { pace, fastBoard } = roundPace(round);
  if (pace || fastBoard >= 0) {
    if (pace) logIntegrityRejection(run, 'pace', 'SCORE_REPLAY_IMPLAUSIBLE', { ...pace, totalTicks: snapshot.tick });
    else {
      const stats = snapshot.boards[fastBoard]!.stats;
      logIntegrityRejection(run, 'pieceRate', 'SCORE_REPLAY_IMPLAUSIBLE', {
        board: fastBoard, piecesPlaced: stats.piecesPlaced, elapsedTicks: stats.elapsedTicks,
        pilots: snapshot.boards[fastBoard]!.players.length,
      });
    }
    const implausible: SubmitResult = { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_REPLAY_IMPLAUSIBLE' };
    round.sendScoreStatus({ state: 'result', result: implausible });
    return implausible;
  }
  const scoreBoard = snapshot.boards.find((board) => board.players.some((player) => player.id === round.scorePlayerId)) ??
    (config.boards.length === 1 ? snapshot.boards.find((board) => board.boardId === config.boards[0].boardId) : undefined);
  const result = scoreBoard?.stats;
  if (!result) return;
  const controlType = round.controlType === undefined ? 'unknown' : round.controlType;
  if (!isControlType(controlType)) {
    const invalid: SubmitResult = { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID' };
    round.sendScoreStatus({ state: 'result', result: invalid });
    return invalid;
  }

  const entry: ScoreRecord = {
    ...owner,
    controlType,
    blockGeometry: config.blockGeometry ?? 'planar',
    source: 'online',
    replayHash: createHash('sha256').update(
      `hosted:${scoreRulesVersionFor(gameMode, scope, config.blockGeometry)}:${config.matchId}`,
    ).digest('hex'),
    playerCount: config.boards.reduce((count, board) => count + board.players.length, 0),
    score: result.score,
    lines: result.lines,
    level: result.level,
    elapsedTicks: result.elapsedTicks,
    piecesPlaced: result.piecesPlaced,
    createdAt: now(),
  };
  if (round.replay?.config.matchId === config.matchId && round.replay.totalTicks === snapshot.tick) {
    const recording = await encodeLeaderboardReplay(round.replay);
    if (recording) Object.assign(entry, recording, { replayTicks: snapshot.tick });
  }
  const board = { gameMode: config.gameMode, scope };
  for (let attempt = 1; attempt <= SCORE_MAX_ATTEMPTS; attempt++) {
    round.sendScoreStatus({ state: 'submitting', attempt });
    const started = now();
    try {
      const recorded = await leaderboard.record(board, entry);
      round.sendScoreStatus({ state: 'result', result: recorded, attempt });
      return recorded;
    } catch (error) {
      const code = error instanceof ScoreStoreUnavailable ? 'SCORE_STORE_UNAVAILABLE' : 'SCORE_SERVICE_UNAVAILABLE';
      (options.diagnose ?? logScoreFailure)({
        code, stage: error instanceof ScoreStoreUnavailable ? error.stage : 'hosted',
        version: process.env.NEONFALL_VERSION ?? 'dev', elapsedMs: Math.max(0, now() - started), attempt,
      });
      const retryInMs = error instanceof ScoreStoreUnavailable
        ? scoreRetryDelay(attempt, (options.random ?? Math.random)(), 5_000) : null;
      if (retryInMs === null) {
        round.sendScoreStatus({ state: 'unknown', code, attempt });
        throw error;
      }
      round.sendScoreStatus({ state: 'submitting', attempt: attempt + 1, code, retryInMs });
      log.info('hostedScoreRetry', { attempt, retryInMs, gameMode, scope });
      await (options.wait ?? delay)(retryInMs);
    }
  }
}
