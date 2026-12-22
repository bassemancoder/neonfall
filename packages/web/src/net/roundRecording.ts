import type { BoardEvents, MatchConfig, MatchSnapshot } from '@neonfall/core/game';
import type { ServerMessage } from '@neonfall/core/net';
import { SnapshotFollower } from '@neonfall/core/net/snapshotDelta';
import { decodeWireFrame } from '@neonfall/core/net/wireCodec';
import type { ServerSnapshot as ContractServerSnapshot } from '@neonfall/contract/types';
import { toRuntimeSnapshot } from './runtimeSnapshot';

/**
 * The compressed snapshot stream of one online round, about 4-9 KB a second: 16 MB holds roughly
 * half an hour of a six-player War with powers and an hour of a two-player War.
 */
export const ROUND_RECORDING_MAX_BYTES = 16 * 1024 * 1024;

/** One received room frame, kept exactly as it arrived and only decoded again for playback. */
export interface RecordedFrame {
  readonly tick: number;
  /** A full snapshot; playback and seeks rebuild deltas from the nearest earlier one. */
  readonly full: boolean;
  /** A reconnect's catch-up snapshot, whose events were never played live either. */
  readonly quiet: boolean;
  readonly data: unknown;
}

/** What this page saw of a finished online round, from when it joined or reconnected. */
export interface RoundRecording {
  readonly config: MatchConfig;
  readonly frames: readonly RecordedFrame[];
  /** The finished snapshot's tick, which is the last frame's. */
  readonly totalTicks: number;
}

export type RoundRecordingResult = RoundRecording | 'limit' | null;

function frameBytes(data: unknown): number {
  if (data instanceof ArrayBuffer) return data.byteLength;
  return typeof data === 'string' ? data.length * 2 : 0;
}

export class RoundRecorder {
  private frames: RecordedFrame[] = [];
  private bytes = 0;
  private keyframes = 0;
  private overflow = false;
  private result: RoundRecording | null = null;
  private readonly maxBytes: number;

  constructor(maxBytes = ROUND_RECORDING_MAX_BYTES) {
    this.maxBytes = maxBytes;
  }

  get exceeded(): boolean {
    return this.overflow;
  }

  add(frame: RecordedFrame): void {
    if (this.overflow) return;
    const previous = this.frames.at(-1);
    // A frame older than the last one can only be a duplicate catch-up; playback needs ticks in order.
    if (previous && frame.tick < previous.tick) return;
    this.bytes += frameBytes(frame.data);
    if (this.bytes > this.maxBytes) {
      this.overflow = true;
      this.frames = [];
      this.bytes = 0;
      this.keyframes = 0;
      this.result = null;
      return;
    }
    this.frames.push(frame);
    if (frame.full) this.keyframes++;
  }

  /** Copied once and then reused, so it is cheap to ask on every render. */
  recording(config: MatchConfig): RoundRecordingResult {
    if (this.overflow) return 'limit';
    const last = this.frames.at(-1);
    if (!last || this.keyframes === 0) return null;
    if (this.result?.config !== config || this.result.totalTicks !== last.tick ||
      this.result.frames.length !== this.frames.length) {
      this.result = { config, frames: this.frames.slice(), totalTicks: last.tick };
    }
    return this.result;
  }
}

export interface DecodedFrame {
  snapshot: MatchSnapshot;
  events: readonly BoardEvents[];
}

/** Rebuilds recorded frames in order, exactly as the live connection did; null for a frame without its base. */
export class RecordedFrameDecoder {
  private readonly follower = new SnapshotFollower();

  decode(frame: RecordedFrame): DecodedFrame | null {
    const message = JSON.parse(decodeWireFrame(frame.data)) as
      | ContractServerSnapshot
      | Extract<ServerMessage, { type: 'snapshotDelta' }>;
    if (message.type === 'snapshot') {
      const runtime = toRuntimeSnapshot(message);
      if (!runtime) throw new Error('A recorded snapshot could not be decoded.');
      return { snapshot: this.follower.full(runtime.snapshot), events: frame.quiet ? [] : runtime.events };
    }
    const snapshot = this.follower.delta(message.delta);
    return snapshot ? { snapshot, events: frame.quiet ? [] : message.events } : null;
  }

  reset(): void {
    this.follower.reset();
  }
}
