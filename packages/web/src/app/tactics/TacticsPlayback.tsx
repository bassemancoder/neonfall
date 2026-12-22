import { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, SkipBack, SkipForward } from 'lucide-react';
import {
  tacticsCurrentPlayer, tacticsPublicView, type TacticsHistory, type TacticsTurn,
} from '@neonfall/core/engine/tactics';
import type { SoundKind } from '@/audio/AudioEngine';
import { translate } from '@/i18n';
import { useMenuNavigation } from '../menu/useMenuNavigation';
import { loadSettings } from '../persistence';
import { prefersReducedMotion } from '../platform/reducedMotion';
import { draftAlong } from './draft';
import { outcomeText } from './outcomeText';
import { nextPlayback, previousTurn, seekTurn, type PlaybackPosition } from './playback';
import { TacticsTable, seatName, type TacticsSeatView } from './TacticsTable';
import { tacticsSound } from './useTacticsAudio';
import { useTurnAnimation } from './useTurnAnimation';
import styles from './TacticsTable.module.css';

interface TacticsPlaybackProps {
  history: TacticsHistory;
  turns: readonly TacticsTurn[];
  seats: readonly TacticsSeatView[];
  play: (kind: SoundKind) => void;
  onClose: () => void;
}

/** A finished game shown again turn by turn, rebuilt from its config and turn log. */
export function TacticsPlayback({ history, turns, seats, play, onClose }: TacticsPlaybackProps) {
  const [position, setPosition] = useState<PlaybackPosition>({ turn: 0, step: 0 });
  const [playing, setPlaying] = useState(true);
  const reducedMotion = useMemo(() => prefersReducedMotion(loadSettings().reduceMotion), []);
  const total = turns.length;
  const state = history.states[position.turn] ?? history.states[total]!;
  const view = useMemo(() => tacticsPublicView(state), [state]);
  const turn = turns[position.turn];
  const preview = useMemo(() => (turn ? draftAlong(state, turn, position.step) : null), [state, turn, position.step]);

  const playRef = useRef(play);
  playRef.current = play;
  const animation = useTurnAnimation();
  const animating = animation.playing !== null;
  const { start: animate } = animation;
  useEffect(() => {
    // A burn or clear plays out in full before the next piece moves.
    if (!playing || animating) return;
    const next = nextPlayback(turns, position, reducedMotion);
    if (!next) { setPlaying(false); return; }
    const timer = window.setTimeout(() => {
      const outcome = next.position.turn > position.turn ? history.outcomes[position.turn] : undefined;
      if (outcome) {
        playRef.current(tacticsSound(outcome));
        animate(history.states[position.turn]!.grid, outcome);
      }
      setPosition(next.position);
    }, next.delay);
    return () => window.clearTimeout(timer);
  }, [playing, animating, position, turns, history, reducedMotion, animate]);

  // A hidden tab pauses and waits for the viewer, rather than jumping ahead on return.
  useEffect(() => {
    const onVisibility = () => { if (document.hidden) setPlaying(false); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const seek = (to: PlaybackPosition) => { setPlaying(false); animation.stop(); setPosition(to); };
  const toggle = () => {
    if (playing) { setPlaying(false); return; }
    if (position.turn >= total) setPosition({ turn: 0, step: 0 });
    setPlaying(true);
  };

  const slider = useRef<HTMLInputElement>(null);
  const toolbar = useMenuNavigation({
    id: 'tactics-playback',
    onBack: onClose,
    onMenu: onClose,
    onAdjust: (element, direction) => {
      if (element !== slider.current) return false;
      seek(seekTurn(turns, position.turn + direction));
      return true;
    },
  });

  const landed = position.turn > 0 ? history.outcomes[position.turn - 1] : undefined;
  const heatBefore = history.states[position.turn - 1]?.heat ?? 0;
  const next = seats[tacticsCurrentPlayer(state)];
  const status = [
    landed ? outcomeText(landed, seats, heatBefore) : '',
    turn && next ? translate("{{name}}'s turn", { name: seatName(next) }) : '',
  ].filter(Boolean).join(' ');
  const progress = position.turn === 0 ? translate('Start of the game')
    : translate('Turn {{turn}} of {{total}}', { turn: position.turn, total });

  const footer = (
    <div ref={toolbar} className={styles.playback} role="group" aria-label={translate('Replay controls')}>
      <button type="button" className={styles.piece} aria-label={translate('Previous turn')} title={translate('Previous turn')}
        disabled={position.turn === 0 && position.step === 0} onClick={() => seek(previousTurn(position))}>
        <SkipBack size={18} aria-hidden="true" />
      </button>
      <button type="button" className={styles.piece} data-pad-initial
        aria-label={playing ? translate('Pause replay') : translate('Resume replay')}
        title={playing ? translate('Pause replay') : translate('Resume replay')} onClick={toggle}>
        {playing ? <Pause size={18} aria-hidden="true" /> : <Play size={18} aria-hidden="true" />}
      </button>
      <button type="button" className={styles.piece} aria-label={translate('Next turn')} title={translate('Next turn')}
        disabled={position.turn >= total} onClick={() => seek(seekTurn(turns, position.turn + 1))}>
        <SkipForward size={18} aria-hidden="true" />
      </button>
      <span className={styles.playbackTurn} data-tactics-playback-turn={position.turn}>{progress}</span>
      <input ref={slider} className={styles.playbackSeek} type="range" min={0} max={total} step={1} value={position.turn}
        aria-label={translate('Replay position')} aria-valuetext={progress}
        onKeyDown={(event) => {
          // The table ignores keys aimed at inputs, so the slider handles its own way back.
          if (event.key !== 'Escape') return;
          event.preventDefault();
          if (!event.repeat) onClose();
        }}
        onChange={(event) => seek(seekTurn(turns, Number(event.currentTarget.value)))} />
    </div>
  );

  return (
    <TacticsTable state={view} seats={seats} controls active={false} preview={preview} timed={false} animation={animation.playing}
      landed={animation.landed}
      status={status} menuLabel={translate('Results')} onSubmit={() => undefined} onMenu={onClose} footer={footer} />
  );
}
