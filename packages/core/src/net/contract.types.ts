import type { Definitions } from '@neonfall/contract/types';
import type * as Engine from '../engine/types';
import type * as Actions from '../engine/actions';
import type * as Bots from '../engine/bots';
import type * as Pieces from '../engine/pieces';
import type * as Powers from '../engine/powers';
import type * as Scoring from '../engine/scoring';
import type * as EngineModes from '../engine/modes';
import type * as EngineCosmic from '../engine/cosmic';
import type * as EngineArchitect from '../engine/architect';
import type * as EngineSnapshot from '../engine/snapshot';
import type * as EngineConstants from '../engine/constants';
import type * as EngineEvents from '../engine/events';
import type * as TacticsEngine from '../engine/tactics';
import type * as TacticsStats from '../engine/tacticsStats';
import type * as Game from '../game';
import type * as BoardGame from '../game/BoardSimulation';
import type * as Protocol from './protocol';
import type * as Tactics from './tactics';
import type * as Leaderboard from './leaderboard';
import type * as Replay from './publicReplay';
import type * as Tickets from './runTicket';
import type * as Daily from './dailyChallenge';
import type * as Account from './account';

type Assignable<A, B> = [A] extends [B] ? true : false;
type Expect<T extends true> = T;
type Mutual<A, B> = Assignable<A, B> extends true ? Assignable<B, A> : false;
type CoreToWire<A, B> = Assignable<A, B>;

/** Compile-time drift checks for the public JSON and WebSocket contract. */
type ContractChecks = [
  Expect<Mutual<Protocol.LobbyFeedback, Definitions['LobbyFeedback']>>,
  Expect<Mutual<Protocol.LobbyFeedbackPreset, Definitions['LobbyFeedbackPreset']>>,
  Expect<Mutual<Protocol.RoomPlayer, Definitions['RoomPlayer']>>,
  Expect<Mutual<Protocol.RoomSettings, Definitions['RoomSettings']>>,
  Expect<Mutual<Protocol.RoomPhase, Definitions['RoomPhase']>>,
  Expect<Mutual<Protocol.RoomVisibility, Definitions['RoomVisibility']>>,
  Expect<Mutual<Protocol.RoomJoinRole, Definitions['RoomJoinRole']>>,
  Expect<Mutual<Game.MatchMode, Definitions['MatchMode']>>,
  Expect<Mutual<EngineModes.GameModeId, Definitions['GameModeId']>>,
  Expect<Mutual<Bots.BotDifficulty, Definitions['BotDifficulty']>>,
  Expect<Mutual<Protocol.RoomLeaderboardEligibility, Definitions['RoomLeaderboardEligibility']>>,
  Expect<Mutual<Protocol.PublicRoomSummary, Definitions['PublicRoomSummary']>>,
  Expect<Mutual<Protocol.PublicRoomPage, Definitions['PublicRoomPage']>>,
  Expect<Mutual<Protocol.RoomState, Definitions['RoomState']>>,
  Expect<Mutual<Protocol.RoomErrorCode, Definitions['RoomErrorCode']>>,
  Expect<Mutual<Protocol.ClientMessage, Definitions['ClientMessage']>>,
  Expect<Mutual<ServerMessageWire, Definitions['ServerMessage']>>,
  Expect<Mutual<Tactics.TacticsRoomSettings, Definitions['TacticsRoomSettings']>>,
  Expect<Mutual<Tactics.TacticsMove, Definitions['TacticsMove']>>,
  Expect<Mutual<Tactics.TacticsWireView, Definitions['TacticsWireView']>>,
  Expect<Mutual<Tactics.TacticsSeat, Definitions['TacticsSeat']>>,
  Expect<Mutual<Tactics.TacticsRoundState, Definitions['TacticsRoundState']>>,
  Expect<Mutual<Tactics.TacticsReplay, Definitions['TacticsReplay']>>,
  Expect<Mutual<Leaderboard.RankedEntry, Definitions['RankedEntry']>>,
  Expect<Mutual<Leaderboard.ScoreEntry, Omit<Definitions['RankedEntry'], 'rank'>>>,
  Expect<Mutual<Leaderboard.LeaderboardPage, Definitions['LeaderboardPage']>>,
  Expect<Mutual<Leaderboard.LeaderboardScope, Definitions['LeaderboardScope']>>,
  Expect<Mutual<Leaderboard.RankedGameModeId, Definitions['RankedGameModeId']>>,
  Expect<Mutual<Leaderboard.ScoreSource, Definitions['ScoreSource']>>,
  Expect<Mutual<Leaderboard.ScoreClaim, Definitions['ScoreClaim']>>,
  Expect<Mutual<Leaderboard.SubmitRejection, Definitions['SubmitRejection']>>,
  Expect<Mutual<Leaderboard.ScoreFailureCode, Definitions['ScoreFailureCode']>>,
  Expect<Mutual<Leaderboard.SubmitResult, Definitions['SubmitResult']>>,
  Expect<Mutual<Leaderboard.ScoreSubmissionStatus, Definitions['ScoreSubmissionStatus']>>,
  Expect<Mutual<Leaderboard.ScoreSubmissionOutcome, Definitions['ScoreSubmissionOutcome']>>,
  // Solo permits an omitted matchMode, so the generated flattened shape is intentionally broader.
  Expect<CoreToWire<Leaderboard.ScoreSubmission, Definitions['ScoreSubmission']>>,
  Expect<CoreToWire<Leaderboard.AccountScoreSubmission, Definitions['AccountScoreSubmission']>>,
  Expect<Mutual<Replay.ReplayPlayerSettings, Definitions['ReplayPlayerSettings']>>,
  Expect<Mutual<Replay.LeaderboardReplayRecording, Definitions['LeaderboardReplayRecording']>>,
  Expect<Mutual<Replay.LeaderboardReplay, Definitions['LeaderboardReplay']>>,
  Expect<Mutual<Tickets.OrdinaryRunTicketRequest, Definitions['OrdinaryRunTicketRequest']>>,
  Expect<Mutual<Tickets.DailyRunTicketRequest, Definitions['DailyRunTicketRequest']>>,
  Expect<Mutual<Tickets.RunTicketRequest, Definitions['RunTicketRequest']>>,
  Expect<Mutual<Tickets.RunTicketGrant, Definitions['RunTicketGrant']>>,
  Expect<Mutual<Daily.DailyChallenge, Definitions['DailyChallenge']>>,
  Expect<Mutual<Daily.DailyModeId, Definitions['DailyModeId']>>,
  Expect<Mutual<Daily.DailyCatalog, Definitions['DailyCatalog']>>,
  Expect<Mutual<Daily.DailyScoreSubmission, Definitions['DailyScoreSubmission']>>,
  Expect<Mutual<Daily.DailyRankedEntry, Definitions['DailyRankedEntry']>>,
  Expect<Mutual<Daily.DailyReplayRecording, Definitions['DailyReplayRecording']>>,
  Expect<Mutual<Daily.DailyReplay, Definitions['DailyReplay']>>,
  Expect<Mutual<Daily.DailyLeaderboardPage, Definitions['DailyLeaderboardPage']>>,
  Expect<Mutual<Account.AccountSession, Definitions['AccountSession']>>,
  Expect<Mutual<Account.AccountSessionMarker, Omit<Definitions['AccountSession'], 'leaderboardName'>>>,
  Expect<Mutual<Game.MatchConfig, Definitions['MatchConfig']>>,
  Expect<Mutual<MatchSnapshotWire, Definitions['MatchSnapshot']>>,
  Expect<Mutual<Game.BoardEvents, Definitions['BoardEvents']>>,
  Expect<Mutual<Game.MatchReplayFrame, Definitions['MatchReplayFrame']>>,
  Expect<Mutual<Actions.InputAction, Definitions['InputAction']>>,
  Expect<Mutual<Bots.BotSpec, Definitions['BotSpec']>>,
  Expect<Mutual<Game.PlayerDescriptor, Definitions['PlayerDescriptor']>>,
  Expect<Mutual<Game.BoardConfig, Definitions['BoardConfig']>>,
  Expect<Mutual<Game.MatchOutcome, Definitions['MatchOutcome']>>,
  Expect<Mutual<Game.PlayerResult, Definitions['MatchPlayerResult']>>,
  Expect<Mutual<Game.TeamResult, Definitions['MatchTeamResult']>>,
  Expect<Mutual<Engine.GameConfig, Definitions['MatchGameConfig']>>,
  Expect<Mutual<Engine.GameStatus, Definitions['MatchPlayerResult']['status']>>,
  Expect<Mutual<Engine.EndReason, NonNullable<Definitions['MatchPlayerResult']['endReason']>>>,
  Expect<Mutual<Engine.Stats, Definitions['MatchStats']>>,
  Expect<Mutual<Engine.ClearCounts, Definitions['MatchClearCounts']>>,
  Expect<Mutual<Engine.PilotStats, Definitions['MatchPilotStats']>>,
  Expect<Mutual<Engine.PlayerId, Definitions['PlayerId']>>,
  Expect<Mutual<Engine.RotationMode, Definitions['RotationMode']>>,
  Expect<Mutual<EngineConstants.BoardDimensions, Definitions['MatchBoardDimensions']>>,
  Expect<Mutual<Pieces.Cell, Definitions['MatchCell']>>,
  Expect<Mutual<Pieces.PieceType, Definitions['MatchPieceType']>>,
  Expect<Mutual<Engine.ActivePiece, Definitions['BoardActivePiece']>>,
  Expect<Mutual<Engine.QueuedPiece, Definitions['BoardQueuedPiece']>>,
  Expect<Mutual<Powers.PowerId, Definitions['MatchPowerId']>>,
  Expect<Mutual<EngineArchitect.BlueprintId, Definitions['MatchBlueprintId']>>,
  Expect<Mutual<EngineCosmic.CosmicWarning, Definitions['MatchCosmicWarning']>>,
  Expect<Mutual<Scoring.TSpin, Extract<Definitions['MatchGameEvent'], { kind: 'lineClear' }>['tSpin']>>,
  Expect<Mutual<EngineSnapshot.PilotSnapshot, Definitions['BoardPilotSnapshot']>>,
  Expect<Mutual<EngineSnapshot.ChargedCell, Definitions['BoardChargedCell']>>,
  Expect<Mutual<EngineArchitect.ArchitectSnapshot, Definitions['BoardArchitectSnapshot']>>,
  Expect<Mutual<BoardGame.SnapshotPlayer, Definitions['BoardSnapshotPlayer']>>,
  Expect<Mutual<EngineEvents.GameEvent, Definitions['MatchGameEvent']>>,
  Expect<Mutual<number, Definitions['HealthStatus']['protocolVersion']>>,
  Expect<Mutual<Tactics.TacticsReplayConfig, Definitions['TacticsReplayConfig']>>,
  Expect<Mutual<TacticsEngine.TacticsStep, Definitions['TacticsStep']>>,
  Expect<Mutual<TacticsEngine.TacticsTurn, Definitions['TacticsTurn']>>,
  Expect<Mutual<TacticsEngine.TacticsOutcome, Definitions['TacticsOutcome']>>,
  Expect<Mutual<TacticsStats.TacticsPlayerStats, Definitions['TacticsPlayerStats']>>,
  Expect<Mutual<TacticsStats.TacticsGameStats, Definitions['TacticsGameStats']>>,
];
export type ContractTypeAssertions = ContractChecks;

// Snapshot bytes are compact on the network; runtime views remain typed arrays.
type SnapshotWire = Omit<Game.BoardSnapshotView, 'cells'> & { cells: string };
type MatchSnapshotWire = Omit<Game.MatchSnapshot, 'boards'> & { boards: SnapshotWire[] };
type ServerMessageWire = Protocol.ServerMessage extends infer Message
  ? Message extends { type: 'snapshot'; snapshot: Game.MatchSnapshot }
    ? Omit<Message, 'snapshot'> & { snapshot: MatchSnapshotWire }
    : Message
  : never;
export type SnapshotCellWireAssertion = Expect<Mutual<SnapshotWire, Definitions['BoardSnapshotView']>>;
