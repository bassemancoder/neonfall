import type { InputAction } from '@neonfall/core/engine/actions';
import type { ControlType } from '@neonfall/core/net';
import type { ReplayPurpose, ReplaySpeed } from '@neonfall/core/host';
import type {
  BoardEvents,
  MatchConfig,
  MatchReplay,
  MatchSnapshot,
  PlayerId,
} from '@neonfall/core/game';

export interface MatchSourceHandlers {
  onSnapshot: (snapshot: MatchSnapshot, events: readonly BoardEvents[]) => void;
  onPaused?: (paused: boolean) => void;
  onReplaySeeked?: (snapshot: MatchSnapshot) => void;
  onReplayUnavailable?: (matchId: string, reason: 'limit') => void;
}

/**
 * Where snapshots come from. The worker and the server are interchangeable behind this,
 * which is what lets one controller drive both local and online play.
 */
export interface MatchSource {
  /** Only a locally owned match can be paused; an online room runs for everyone. */
  readonly canPause: boolean;
  /** Gap between snapshots, which is what render interpolation smooths across. */
  readonly snapshotIntervalMs: number;
  /** Passing a tick limit asks for a replay of the run, for as long as it stays inside it. */
  start(config: MatchConfig, recordMaxTicks?: number, recordMaxFrames?: number): void;
  pause(): void;
  resume(): void;
  /** Called each drawn frame, so a locally simulated match keeps pace even when its worker timer is throttled. */
  pulse?(): void;
  send(playerId: PlayerId, action: InputAction, controlType?: ControlType): void;
  /** The recorded replay, once and only once. Null unless a bounded run was recorded. */
  takeReplay(): MatchReplay | null;
  dispose(): void;
}

export interface ReplaySource extends MatchSource {
  startReplay(replay: MatchReplay, speed: ReplaySpeed, purpose?: ReplayPurpose): void;
  setReplaySpeed(speed: ReplaySpeed): void;
  seekReplay(tick: number): void;
}

export function isReplaySource(source: MatchSource): source is ReplaySource {
  return 'startReplay' in source && typeof source.startReplay === 'function' &&
    'setReplaySpeed' in source && typeof source.setReplaySpeed === 'function' &&
    'seekReplay' in source && typeof source.seekReplay === 'function';
}
