import { translate, translateLabel, useLanguage } from '@/i18n';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ArrowLeft, Pause, Play, RotateCcw } from 'lucide-react';
import type { MatchReplay } from '@neonfall/core/game';
import { REPLAY_SPEEDS, type ReplayPurpose, type ReplaySpeed } from '@neonfall/core/host';
import { formatTime } from '../../format';
import { useMenuNavigation } from '../../menu/useMenuNavigation';
import { loadSettings } from '../../persistence';
import { PlayField, type PlayFieldHandle, type PlaySource, type ReplayPlaySession } from '../../play/PlayField';
import { useMatchStore } from '../../store';
import { ReplayMenuOverlay } from '../../hud/Overlay';
import { createReplayMenu } from './replayMenu';
import styles from './ReplayScreen.module.css';
import gameStyles from '../local/GameScreen.module.css';

interface ReplayViewerProps {
  /** For a recorded round, only its config and length: the frames come from `source`. */
  recording: MatchReplay;
  purpose?: ReplayPurpose;
  /** Plays something other than input recordings, such as an online round's received frames. */
  source?: PlaySource;
  title: string;
  label: string;
  playerName?: string;
  playerLabel: string;
  date?: { value: string; utc: boolean };
  onBack: () => void;
}

export function ReplayViewer({ recording, purpose = 'public', source, title, label, playerName, playerLabel, date, onBack }: ReplayViewerProps) {
  const [settings, setSettings] = useState(loadSettings);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [speed, setSpeed] = useState<ReplaySpeed>(1);
  const language = useLanguage();
  const speedLabel = useMemo(() => new Intl.NumberFormat(language), [language]);
  const [attempt, setAttempt] = useState(0);
  const handle = useRef<PlayFieldHandle | null>(null);
  const seekInput = useRef<HTMLInputElement>(null);
  const seekReturn = useRef<HTMLElement | null>(null);
  const scrub = useRef<{ pointerId: number; resume: boolean } | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const pauseButton = useRef<HTMLButtonElement>(null);
  const restartButton = useRef<HTMLButtonElement>(null);
  const detailsButton = useRef<HTMLButtonElement>(null);
  const restoreDetailsFocus = useRef(false);
  const [replayMenu] = useState(() => createReplayMenu({
    state: () => {
      const state = useMatchStore.getState();
      return { ...state, paused: handle.current?.isPaused() ?? state.paused };
    },
    hidden: () => document.hidden,
    pause: () => handle.current?.pause(),
    resume: () => handle.current?.resume(),
    show: (open) => {
      restoreDetailsFocus.current = !open;
      setDetailsOpen(open);
    },
  }));
  const focused = useRef(false);
  const paused = useMatchStore((state) => state.paused);
  const starting = useMatchStore((state) => state.starting);
  const finished = useMatchStore((state) => state.finished);
  const error = useMatchStore((state) => state.gameError);
  const tick = useMatchStore((state) => state.tick);
  const seekTick = useMatchStore((state) => state.replaySeekTick);
  const boards = useMatchStore((state) => state.boards);
  const position = Math.min(seekTick ?? tick, recording.totalTicks);
  const togglePause = () => {
    const state = useMatchStore.getState();
    if (state.starting || state.finished || state.gameError) return;
    if (state.paused) handle.current?.resume();
    else handle.current?.pause();
  };
  const adjustSeek = (offset: number) => {
    const state = useMatchStore.getState();
    if (!state.starting && !state.gameError) handle.current?.seekReplay((state.replaySeekTick ?? state.tick) + offset);
  };
  const finishScrub = (resume: boolean) => {
    const current = scrub.current;
    if (!current) return;
    scrub.current = null;
    setScrubbing(false);
    if (resume && current.resume) handle.current?.resume();
    else handle.current?.pause();
  };
  const menu = useMenuNavigation({ id: 'replay-viewer', onBack, onMenu: togglePause,
    onAction: (action, element) => {
      const slider = seekInput.current;
      if (!slider || slider.disabled || !element) return false;
      let target: HTMLElement | null = null;
      if (action === 'up' && element instanceof HTMLButtonElement) {
        seekReturn.current = element;
        target = slider;
      } else if (action === 'down' && element === slider) {
        const previous = seekReturn.current;
        target = previous?.isConnected && !previous.matches(':disabled') ? previous
          : pauseButton.current?.disabled ? restartButton.current : pauseButton.current;
      }
      if (!target) return false;
      element.removeAttribute('data-pad-focus');
      target.dataset.padFocus = 'true';
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return true;
    },
    onAdjust: (element, direction) => {
      if (element !== seekInput.current) return false;
      adjustSeek(direction * 300);
      return true;
    },
  });
  useEffect(() => {
    const cancel = () => {
      replayMenu.cancelResume();
      if (!scrub.current) return;
      scrub.current = null;
      setScrubbing(false);
      handle.current?.pause();
    };
    const onVisible = () => { if (document.hidden) cancel(); };
    window.addEventListener('blur', cancel);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('blur', cancel);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [replayMenu]);
  useEffect(() => {
    if (detailsOpen || !restoreDetailsFocus.current) return;
    const button = detailsButton.current ?? restartButton.current;
    if (!button) return;
    restoreDetailsFocus.current = false;
    document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
    if (document.body.dataset.gamepad === 'true') button.dataset.padFocus = 'true';
    button.focus({ preventScroll: true });
  }, [detailsOpen, starting, error]);
  useEffect(() => {
    const state = useMatchStore.getState();
    if (!focused.current && !state.starting && !state.finished && !state.gameError && !pauseButton.current?.disabled) {
      pauseButton.current?.focus({ preventScroll: true });
      focused.current = document.activeElement === pauseButton.current;
    }
  }, [starting, finished, error]);
  useEffect(() => {
    if (finished && document.activeElement === pauseButton.current) restartButton.current?.focus({ preventScroll: true });
  }, [finished]);
  const start = (session: ReplayPlaySession) => {
    session.startReplay(recording, speed, purpose);
  };

  return <div ref={menu} className={styles.screen} aria-label={label}
    onKeyDown={(event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (event.repeat) return;
        if (detailsOpen) replayMenu.close();
        else onBack();
      }
    }}>
    <header className={styles.header}>
      <h1>{title} <span>{translate('Replay')}</span></h1>
      {date && <time dateTime={date.value}>{date.value}{date.utc ? ' UTC' : ''}</time>}
      {playerName !== undefined && <span className={styles.player} aria-label={playerLabel} title={playerName}>{playerName}</span>}
    </header>
    <div className={styles.field}>
      <PlayField sessionKey={`${recording.config.matchId}-${attempt}`} localSeats={0} settings={settings} onReady={start} handleRef={handle} menuOpen={detailsOpen}
        online={false} {...(source ? { source } : {})}>
        {(starting || error) && <p className={styles.message} role="status">{error ? translateLabel(error) : translate('Loading replay...')}</p>}
        {recording.config.gameMode === 'architect' && !starting && !error && !detailsOpen &&
          <button ref={detailsButton} type="button" className={gameStyles.control} data-testid="replay-menu-button" onClick={() => {
            const interrupted = scrub.current !== null;
            finishScrub(false);
            replayMenu.open(interrupted);
          }}>{translate('Menu')}</button>}
        {detailsOpen && <ReplayMenuOverlay architectBoards={boards} settings={settings}
          onSettingsChange={(next) => { setSettings(next); handle.current?.configure(next); }}
          onExit={onBack} onClose={replayMenu.close} />}
      </PlayField>
    </div>
    <div className={styles.toolbar} role="group" aria-label={translate('Replay controls')} inert={detailsOpen}>
      <div className={styles.timeline} data-scrubbing={scrubbing || undefined} data-disabled={starting || detailsOpen || error !== null || undefined}
        style={{ '--replay-progress': `${position / recording.totalTicks * 100}%` } as CSSProperties}>
        <div className={styles.rail} aria-hidden="true"><span className={styles.fill} /></div>
        <input ref={seekInput} className={styles.seek} type="range" min={0} max={recording.totalTicks} step={1} value={position}
          aria-label={translate('Replay position')} aria-valuetext={translate('{{position}} of {{duration}}', { position: formatTime(position), duration: formatTime(recording.totalTicks) })}
          title={translate('Replay position')} disabled={starting || detailsOpen || error !== null}
          onChange={(event) => handle.current?.seekReplay(Number(event.currentTarget.value))}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            const state = useMatchStore.getState();
            scrub.current = { pointerId: event.pointerId, resume: !state.paused && !state.finished };
            setScrubbing(true);
            handle.current?.pause();
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerUp={(event) => { if (scrub.current?.pointerId === event.pointerId) finishScrub(true); }}
          onPointerCancel={(event) => { if (scrub.current?.pointerId === event.pointerId) finishScrub(false); }}
          onLostPointerCapture={(event) => { if (scrub.current?.pointerId === event.pointerId) finishScrub(false); }}
          onBlur={() => finishScrub(false)}
          onKeyDown={(event) => {
            if (event.key === 'Home' || event.key === 'End') {
              event.preventDefault();
              handle.current?.seekReplay(event.key === 'Home' ? 0 : recording.totalTicks);
            } else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(event.key)) {
              event.preventDefault();
              const direction = ['ArrowLeft', 'ArrowDown', 'PageDown'].includes(event.key) ? -1 : 1;
              adjustSeek(direction * (event.key.startsWith('Page') ? 1800 : 300));
            } else if (event.key === ' ') {
              event.preventDefault();
              if (!event.repeat) togglePause();
            }
          }} />
      </div>
      <div className={styles.transport}>
        <button ref={pauseButton} type="button" className={styles.icon} aria-label={paused ? translate('Resume replay') : translate('Pause replay')}
          title={paused ? translate('Resume replay') : translate('Pause replay')} data-pad-initial disabled={starting || detailsOpen || finished || error !== null} onClick={togglePause}>
          {paused ? <Play size={20} aria-hidden="true" /> : <Pause size={20} aria-hidden="true" />}
        </button>
        <button ref={restartButton} type="button" className={styles.icon} aria-label={translate('Restart replay')} title={translate('Restart replay')}
          disabled={detailsOpen}
          onClick={() => { finishScrub(false); setAttempt((value) => value + 1); }}><RotateCcw size={20} aria-hidden="true" /></button>
      </div>
      <div className={styles.speeds} role="group" aria-label={translate('Replay speed')}>
        {REPLAY_SPEEDS.map((value) => {
          const label = speedLabel.format(value);
          return <button key={value} type="button" aria-label={translate('{{speed}}x speed', { speed: label })}
            disabled={detailsOpen}
            aria-pressed={value === speed} onClick={() => { setSpeed(value); handle.current?.setReplaySpeed(value); }}>{label}x</button>;
        })}
      </div>
      <div className={styles.progress}>
        <span aria-label={translate('Replay progress')}>{formatTime(position)} / {formatTime(recording.totalTicks)}</span>
        <span className={styles.state} role="status">{seekTick !== null ? translate('Seeking...') : finished ? translate('Replay finished') : paused && !starting ? translate('Paused') : ''}</span>
      </div>
      <button type="button" className={styles.back} onClick={onBack}><ArrowLeft size={18} aria-hidden="true" />{translate('Back')}</button>
    </div>
  </div>;
}