import type { BoardEvents, MatchReplay, MatchSnapshot } from '@neonfall/core/game';
import { createIntervalClock, isReplaySpeed, type Clock, type ReplaySpeed } from '@neonfall/core/host';
import { RecordedFrameDecoder, type RoundRecording } from '../net/roundRecording';
import type { MatchSource, MatchSourceHandlers, ReplaySource } from './MatchSource';

/** A pause in what this page received (a reconnect) is skipped rather than waited out. */
const MAX_IDLE_TICKS = 60;

/**
 * Plays an online round back from the snapshot frames this page received, on the main thread.
 * Nothing is simulated: it shows exactly the boards the server sent, at their 20Hz cadence.
 */
export class RecordingPlaybackSource implements ReplaySource {
  readonly canPause = true;
  readonly snapshotIntervalMs: number;

  private readonly recording: RoundRecording;
  private readonly handlers: MatchSourceHandlers;
  private readonly clock: Clock;
  private decoder = new RecordedFrameDecoder();
  /** Index of the last frame shown, and the playback position in match ticks. */
  private index = -1;
  private tick = 0;
  private speed: ReplaySpeed = 1;
  private started = false;
  private disposed = false;

  constructor(recording: RoundRecording, handlers: MatchSourceHandlers, snapshotHz = 20, clock: Clock = createIntervalClock()) {
    this.recording = recording;
    this.handlers = handlers;
    this.snapshotIntervalMs = 1000 / Math.max(1, snapshotHz);
    this.clock = clock;
  }

  start(): void {
    throw new Error('A recorded round can only be watched.');
  }

  startReplay(_header: MatchReplay, speed: ReplaySpeed): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.setReplaySpeed(speed);
    const first = this.recording.frames.findIndex((frame) => frame.full);
    queueMicrotask(() => {
      if (this.disposed || first < 0) return;
      const shown = this.rebuild(first);
      if (shown) this.handlers.onSnapshot(shown, []);
    });
  }

  setReplaySpeed(speed: ReplaySpeed): void {
    if (!isReplaySpeed(speed)) throw new Error('Unsupported replay speed');
    this.speed = speed;
  }

  pause(): void {
    if (this.disposed) return;
    this.clock.stop();
    this.handlers.onPaused?.(true);
  }

  resume(): void {
    if (this.disposed || this.clock.running || this.index < 0 || this.index >= this.recording.frames.length - 1) return;
    this.clock.start(() => this.step());
    this.handlers.onPaused?.(false);
  }

  pulse(): void {
    this.clock.pulse?.();
  }

  seekReplay(target: number): void {
    if (this.disposed || this.index < 0 || !Number.isSafeInteger(target)) return;
    this.clock.stop();
    const frames = this.recording.frames;
    let index = 0;
    while (index + 1 < frames.length && frames[index + 1]!.tick <= target) index++;
    let keyframe = index;
    while (keyframe > 0 && !frames[keyframe]!.full) keyframe--;
    if (!frames[keyframe]!.full) keyframe = index = frames.findIndex((frame) => frame.full);
    const shown = this.rebuild(keyframe, index);
    if (!shown) return;
    this.tick = Math.max(shown.tick, Math.min(target, this.recording.totalTicks));
    this.handlers.onReplaySeeked?.(shown);
  }

  send(): void {
    // Watching never plays.
  }

  takeReplay(): null {
    return null;
  }

  dispose(): void {
    this.disposed = true;
    this.clock.stop();
  }

  /** Decodes from a full snapshot up to `last` without sounding anything, for the start and for seeks. */
  private rebuild(keyframe: number, last = keyframe): MatchSnapshot | null {
    this.decoder.reset();
    let shown: MatchSnapshot | null = null;
    for (let index = keyframe; index <= last; index++) {
      const decoded = this.decode(index);
      if (decoded) shown = decoded.snapshot;
    }
    if (!shown) return null;
    this.index = last;
    this.tick = shown.tick;
    return shown;
  }

  private step(): void {
    if (this.disposed) return;
    const frames = this.recording.frames;
    const next = frames[this.index + 1];
    if (!next) {
      this.clock.stop();
      return;
    }
    this.tick = next.tick - this.tick > MAX_IDLE_TICKS ? next.tick : this.tick + this.speed;
    let shown: MatchSnapshot | null = null;
    const events: BoardEvents[] = [];
    while (this.index + 1 < frames.length && frames[this.index + 1]!.tick <= this.tick) {
      const decoded = this.decode(++this.index);
      if (!decoded) continue;
      shown = decoded.snapshot;
      events.push(...decoded.events);
    }
    if (shown) this.handlers.onSnapshot(shown, events);
    if (this.index >= frames.length - 1) this.clock.stop();
  }

  private decode(index: number) {
    const frame = this.recording.frames[index];
    if (!frame) return null;
    try {
      return this.decoder.decode(frame);
    } catch (error) {
      console.error('A recorded frame could not be played.', error);
      return null;
    }
  }
}

/**
 * Shows one finished snapshot and nothing else: a game's final boards under its results,
 * after its live session has given way to a replay viewer.
 */
export class FinishedMatchSource implements MatchSource {
  readonly canPause = false;
  readonly snapshotIntervalMs = 50;
  private readonly snapshot: MatchSnapshot;
  private readonly handlers: MatchSourceHandlers;
  private disposed = false;

  constructor(snapshot: MatchSnapshot, handlers: MatchSourceHandlers) {
    this.snapshot = snapshot;
    this.handlers = handlers;
    queueMicrotask(() => {
      if (!this.disposed) this.handlers.onSnapshot(this.snapshot, []);
    });
  }

  start(): void {
    // The match already ended.
  }

  pause(): void {
    // Nothing runs.
  }

  resume(): void {
    // Nothing runs.
  }

  send(): void {
    // A finished board takes no input.
  }

  takeReplay(): null {
    return null;
  }

  dispose(): void {
    this.disposed = true;
  }
}
