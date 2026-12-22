import type { RemoteBotPlan } from '../bot/remote';
import type { InputAction } from '../engine/actions';
import type { BoardEvents, MatchConfig, MatchReplay, MatchSnapshot, PlayerId } from '../game';

export type MainToWorker =
  | { type: 'start'; config: MatchConfig; recordMaxTicks?: number; recordMaxFrames?: number }
  | { type: 'input'; playerId: PlayerId; actions: InputAction[] }
  | { type: 'botPlan'; playerId: PlayerId; plan: RemoteBotPlan }
  | { type: 'presence'; playerId: PlayerId; connected: boolean }
  | { type: 'substitute'; playerId: PlayerId; active: boolean }
  | { type: 'stopRecording' }
  | { type: 'latency'; playerId: PlayerId; ping: number }
  | { type: 'pause' }
  | { type: 'resume' }
  /** Sent each drawn frame: a throttled worker timer must not slow the game. */
  | { type: 'pulse' }
  | { type: 'dispose' };

/** Simulation ticks per 60Hz playback step; below 1 a tick runs only every few steps. */
export const REPLAY_SPEEDS = [0.25, 0.5, 1, 2, 4] as const;
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number];

export function isReplaySpeed(value: unknown): value is ReplaySpeed {
  return REPLAY_SPEEDS.some((speed) => speed === value);
}

export type ReplayPurpose = 'public' | 'local';

export type ReplayToWorker =
  | { type: 'startReplay'; replay: MatchReplay; speed: ReplaySpeed; purpose?: ReplayPurpose }
  | { type: 'replaySpeed'; speed: ReplaySpeed }
  | { type: 'replaySeek'; tick: number; requestId: number }
  | Extract<MainToWorker, { type: 'pause' | 'resume' | 'dispose' }>;

export type MatchWorkerMessage = MainToWorker | ReplayToWorker;

export type WorkerToMain =
  | { type: 'ready' }
  | { type: 'snapshot'; snapshot: MatchSnapshot; events: BoardEvents[] }
  | { type: 'replaySeeked'; snapshot: MatchSnapshot; requestId: number }
  | { type: 'paused'; paused: boolean }
  /** Sent before the terminal snapshot when a recording stays inside its limits. */
  | { type: 'replay'; replay: MatchReplay }
  | { type: 'replayUnavailable'; matchId: string; reason: 'limit' };

export const TICK_HZ = 60;
export const TICK_MS = 1000 / TICK_HZ;
