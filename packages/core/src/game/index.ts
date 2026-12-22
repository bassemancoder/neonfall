export { BoardSimulation } from './BoardSimulation';
export type { BoardConfig, BoardSimulationCheckpoint, BoardSnapshotView, PlayerDescriptor } from './BoardSimulation';
export { Match, MATCH_MODES, MAX_TIME_CAP_TICKS, isValidTimeCap, supportsMatchGameMode } from './Match';
export type { BoardEvents, MatchCheckpoint, MatchConfig, MatchMode, MatchSnapshot, MatchTickResult } from './Match';
export {
  coopMatchConfig,
  createMatch,
  LOCAL_PLAYER_ID,
  localMatchConfig,
  localPlayerId,
  localPlayers,
  soloMatchConfig,
  teamWarMatchConfig,
  versusMatchConfig,
} from './MatchFactory';
export type { BotSeats, LocalMatchRequest, MatchRequest } from './MatchFactory';
export {
  matchFingerprint,
  MatchReplayRecorder,
  MATCH_REPLAY_VERSION,
  playMatchReplay,
} from './MatchReplay';
export type { MatchReplay, MatchReplayFrame, MatchReplayRecorderCheckpoint } from './MatchReplay';
export { CoopRules, createMatchRules, SoloRules, TeamWarRules, VersusRules } from './rules';
export type { MatchOutcome, MatchRules, PlayerResult, TeamResult } from './rules/MatchRules';
export type { PlayerId } from '../engine/types';
