import type { MatchHudState } from '../../store';

type ReplayMenuPlayback = Pick<MatchHudState, 'paused' | 'finished' | 'starting' | 'gameError' | 'replaySeekTick'>;

interface ReplayMenuEffects {
  state: () => ReplayMenuPlayback;
  hidden: () => boolean;
  pause: () => void;
  resume: () => void;
  show: (open: boolean) => void;
}

/** Menu pause is temporary only when playback was running and its intent remains valid. */
export function createReplayMenu(effects: ReplayMenuEffects) {
  let resumeOnClose: boolean | null = null;
  return {
    open(interrupted = false): void {
      if (resumeOnClose !== null) return;
      const state = effects.state();
      if (state.starting || state.gameError) return;
      resumeOnClose = !state.paused && !state.finished && state.replaySeekTick === null &&
        !effects.hidden() && !interrupted;
      effects.pause();
      effects.show(true);
    },
    close(): void {
      if (resumeOnClose === null) return;
      const resume = resumeOnClose;
      resumeOnClose = null;
      const state = effects.state();
      if (resume && !state.finished && !state.starting && !state.gameError &&
        state.replaySeekTick === null && !effects.hidden()) effects.resume();
      else effects.pause();
      effects.show(false);
    },
    cancelResume(): void {
      if (resumeOnClose !== null) resumeOnClose = false;
    },
  };
}
