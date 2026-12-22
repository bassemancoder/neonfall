import { useCallback, useEffect, useRef, useState } from 'react';
import type { TacticsOutcome } from '@neonfall/core/engine/tactics';
import { AudioEngine, type SoundKind } from '@/audio/AudioEngine';
import { audioSettings } from '@/audio/audioSettings';
import type { InputSettings } from '@/input/settings';

/** The normal game's cues for a landed piece: a clear, a four-line or perfect clear, a burn or blow, or just the lock. */
export function tacticsSound(outcome: TacticsOutcome): SoundKind {
  if (outcome.clearedRows.length >= 4 || outcome.perfectClear) return 'fourLineClear';
  if (outcome.clearedRows.length > 0) return 'clear';
  return outcome.burn || (outcome.blow && outcome.pushed > 0) ? 'cosmicImpact' : 'lock';
}

/**
 * Music and effects for a Tactics table, sharing the normal game's engine and settings. The track
 * holds its place while the game is paused or the window is away, and everything stops on unmount.
 */
export function useTacticsAudio(settings: InputSettings, paused: boolean): (kind: SoundKind) => void {
  const engine = useRef<AudioEngine | null>(null);
  const [away, setAway] = useState(() => typeof document !== 'undefined' && document.hidden);

  useEffect(() => {
    const audio = new AudioEngine();
    engine.current = audio;
    return () => {
      audio.dispose();
      if (engine.current === audio) engine.current = null;
    };
  }, []);

  useEffect(() => { engine.current?.configure(audioSettings(settings)); }, [settings]);

  useEffect(() => {
    const update = () => setAway(document.hidden || !document.hasFocus());
    const leave = () => setAway(true);
    window.addEventListener('blur', leave);
    window.addEventListener('focus', update);
    window.addEventListener('pagehide', leave);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.removeEventListener('blur', leave);
      window.removeEventListener('focus', update);
      window.removeEventListener('pagehide', leave);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  useEffect(() => { engine.current?.setMusicSuspended(paused || away); }, [paused, away]);

  return useCallback((kind: SoundKind) => engine.current?.play(kind), []);
}
