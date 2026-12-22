import { useEffect, useRef } from 'react';
import { AudioEngine, type SoundKind } from '@/audio/AudioEngine';
import { audioSettings } from '@/audio/audioSettings';
import { loadSettings } from '../../persistence';

export const START_TICK_SECONDS = 10;

/** One cue per whole second of the last ten before a start, then Go; a repeated or skipped value stays silent. */
export function startTickSound(previous: number | null, secondsLeft: number | null): SoundKind | null {
  if (secondsLeft === null || secondsLeft === previous) return null;
  if (secondsLeft >= 1 && secondsLeft <= START_TICK_SECONDS) return 'countdownTick';
  return secondsLeft === 0 && previous === 1 ? 'countdownGo' : null;
}

/** Ticks the lobby's last ten seconds with the game's countdown cues and the saved sound settings. */
export function useStartTicks(secondsLeft: number | null): void {
  const engine = useRef<AudioEngine | null>(null);
  const previous = useRef<number | null>(null);
  const near = secondsLeft !== null && secondsLeft >= 0 && secondsLeft <= START_TICK_SECONDS + 3;

  useEffect(() => {
    if (!near) return;
    // Built a few seconds early so the audio clock is running by the first tick; music never plays here.
    const audio = new AudioEngine();
    audio.setMusicSuspended(true);
    audio.configure(audioSettings(loadSettings()));
    engine.current = audio;
    return () => {
      audio.dispose();
      if (engine.current === audio) engine.current = null;
    };
  }, [near]);

  useEffect(() => {
    const kind = startTickSound(previous.current, secondsLeft);
    previous.current = secondsLeft;
    if (kind && !document.hidden) engine.current?.play(kind);
  }, [secondsLeft]);
}
