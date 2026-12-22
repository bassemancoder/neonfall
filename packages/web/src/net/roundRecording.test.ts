import { describe, expect, it } from 'vitest';
import { soloMatchConfig } from '@neonfall/core/game';
import { ROUND_RECORDING_MAX_BYTES, RoundRecorder } from './roundRecording';

const frame = (tick: number, bytes: number, full = false) => ({ tick, full, quiet: false, data: new ArrayBuffer(bytes) });

describe('round recorder', () => {
  const config = soloMatchConfig({ gameMode: 'marathon', seed: 1 });

  it('needs a full snapshot, keeps ticks in order and reuses its result', () => {
    const recorder = new RoundRecorder();
    expect(recorder.recording(config)).toBeNull();
    recorder.add(frame(3, 10));
    expect(recorder.recording(config)).toBeNull();
    recorder.add(frame(6, 10, true));
    recorder.add(frame(4, 10, true));
    recorder.add(frame(9, 10));
    const recording = recorder.recording(config);
    expect(recording).toMatchObject({ config, totalTicks: 9 });
    expect(recording !== 'limit' && recording?.frames.map((entry) => entry.tick)).toEqual([3, 6, 9]);
    expect(recorder.recording(config)).toBe(recording);
    recorder.add(frame(12, 10));
    expect(recorder.recording(config)).not.toBe(recording);
  });

  it('allows exactly its byte cap, then releases every frame and reports the limit', () => {
    expect(ROUND_RECORDING_MAX_BYTES).toBe(16 * 1024 * 1024);
    const recorder = new RoundRecorder(100);
    recorder.add(frame(1, 60, true));
    recorder.add(frame(2, 40));
    expect(recorder.exceeded).toBe(false);
    expect(recorder.recording(config)).toMatchObject({ totalTicks: 2 });
    recorder.add(frame(3, 1));
    expect(recorder.exceeded).toBe(true);
    expect(recorder.recording(config)).toBe('limit');
    recorder.add(frame(4, 1, true));
    expect(recorder.recording(config)).toBe('limit');
  });
});
