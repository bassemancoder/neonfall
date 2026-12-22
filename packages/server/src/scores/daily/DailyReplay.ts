import {
  DAILY_REPLAY_VERSION, isDailyReplayRecording,
  type DailyChallenge, type DailyReplayRecording, type DailyScoreSubmission,
} from '@neonfall/core/net';
import { decodeReplayRecording, encodeReplayRecording, type StoredReplay } from '../replay/ReplayRecording';

export { MAX_COMPRESSED_REPLAY_BYTES as MAX_COMPRESSED_DAILY_REPLAY_BYTES } from '../replay/ReplayRecording';

export type StoredDailyReplay = StoredReplay<typeof DAILY_REPLAY_VERSION>;

export async function encodeDailyReplay(
  challenge: DailyChallenge,
  submission: DailyScoreSubmission,
  totalTicks: number,
): Promise<StoredDailyReplay> {
  const recording: DailyReplayRecording = {
    version: DAILY_REPLAY_VERSION,
    challenge: {
      id: challenge.id, date: challenge.date, mode: challenge.mode, seed: challenge.seed,
      startsAt: challenge.startsAt, endsAt: challenge.endsAt, rulesVersion: challenge.rulesVersion,
    },
    softDropMultiplier: submission.softDropMultiplier, rotationMode: submission.rotationMode ?? 'srs', totalTicks,
    frames: submission.frames.filter((frame) => frame.tick <= totalTicks && frame.actions.length > 0)
      .map((frame) => ({ tick: frame.tick, playerId: 'p1', actions: [...frame.actions] }))
      .sort((left, right) => left.tick - right.tick),
  };
  if (!isDailyReplayRecording(recording)) throw new Error('Invalid daily replay');
  return encodeReplayRecording(recording);
}

export async function decodeDailyReplay(
  stored: StoredDailyReplay,
  challenge: DailyChallenge,
): Promise<DailyReplayRecording> {
  const recording = await decodeReplayRecording(stored, DAILY_REPLAY_VERSION);
  if (!isDailyReplayRecording(recording) || recording.challenge.id !== challenge.id ||
    recording.challenge.seed !== challenge.seed || recording.challenge.rulesVersion !== challenge.rulesVersion) {
    throw new Error('Invalid daily replay');
  }
  return recording;
}