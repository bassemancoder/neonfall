import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MatchReplay, MatchSnapshot, PlayerId } from '@neonfall/core/game';
import type { ControlType } from '@neonfall/core/net';
import type { ReplaySpeed } from '@neonfall/core/host';
import { useTouchControls } from '@/input/touch/useTouchControls';
import type { TouchControlGeometry } from '@/input/touch/TouchControls';
import type { InputSettings } from '@/input/settings';
import {
  boardCellPixels,
  computeMatchLayout,
  holdHitArea,
  type BoardSpec,
  type MatchLayout,
} from '@/render/layout';
import { MatchSession, type MatchSessionOptions } from '../session/MatchSession';
import type { RaceStandings } from '../session/MatchPresentation';
import { selectLocalBoard, useMatchStore } from '../store';
import { publishColumnPixels, publishWell } from '../testing/testHook';
import { useWakeLock } from '../platform/useWakeLock';
import { Hud } from '../hud/Hud';
import { localBoardIndex, touchInputEnabled } from './touchInput';
import styles from '../screens/local/GameScreen.module.css';

export type LocalPlaySession = Pick<MatchSession, 'start' | 'configure'>;
export type RemotePlaySession = Pick<MatchSession, 'beginRemote' | 'configure'>;
export type ReplayPlaySession = Pick<MatchSession, 'startReplay' | 'configure'>;
/** Feeds a session from somewhere other than the local game worker. */
export type PlaySource = NonNullable<MatchSessionOptions['source']>;

export interface PlayFieldHandle {
  isPaused: () => boolean;
  pause: () => void;
  resume: () => void;
  configure: (settings: InputSettings) => void;
  takeReplay: () => MatchReplay | null;
  replayLimitExceeded: () => boolean;
  latestSnapshot: () => MatchSnapshot | null;
  controlType: (playerId?: PlayerId, team?: boolean) => ControlType;
  setReplaySpeed: (speed: ReplaySpeed) => void;
  seekReplay: (tick: number) => void;
  soundHeldStart: (startsInMs: number, seconds: number) => void;
  setDailyRace: (standings: RaceStandings | null) => void;
}

interface PlayFieldProps {
  /** Changes replace the entire session, including the canvas and gesture recognizer. */
  sessionKey: string;
  /** Seats this device controls; drives whether gestures are unambiguous. */
  localSeats: number;
  /** Preferences belong to the screen/application, not to a newly created match. */
  settings: InputSettings;
  /** Given a fresh session, start its one match. */
  onReady: (session: MatchSession) => void;
  source?: MatchSessionOptions['source'];
  onControl?: MatchSessionOptions['onControl'];
  handleRef?: { current: PlayFieldHandle | null };
  menuOpen?: boolean;
  inputAvailable?: boolean;
  /** Online name/ping chrome; defaults to whether a source other than the local worker feeds the match. */
  online?: boolean;
  children?: React.ReactNode;
}

/**
 * The only place the game is wired up: session, canvas, touch and HUD. Screens
 * compose this rather than repeating it, so a new screen cannot forget an input path.
 */
export function PlayField(props: PlayFieldProps) {
  return <SessionPlayField key={props.sessionKey} {...props} />;
}

function SessionPlayField({
  localSeats,
  settings,
  onReady,
  source: sourceForSession,
  onControl,
  handleRef: handleForSession,
  menuOpen = false,
  inputAvailable = true,
  online,
  children,
}: PlayFieldProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sessionRef = useRef<MatchSession | null>(null);
  const [initialSettings] = useState(settings);
  const [lifetime] = useState(() => ({ source: sourceForSession, handleRef: handleForSession }));
  const touchGeometry = useRef<TouchControlGeometry>({});
  const [layout, setLayout] = useState<MatchLayout | null>(null);

  const paused = useMatchStore((s) => s.paused);
  const counting = useMatchStore((s) => s.resumeCountdown) !== null;
  const finished = useMatchStore((s) => s.finished);
  const unavailable = useMatchStore((s) => s.starting || s.gameError !== null);
  const boards = useMatchStore((s) => s.boards);
  const local = useMatchStore(selectLocalBoard);
  const localPlayerId = useMatchStore((state) => state.localPlayerId);
  const attackMode = useMatchStore((state) => state.matchMode === 'versusWar' || state.matchMode === 'teamWar');

  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onControlRef = useRef(onControl);
  onControlRef.current = onControl;

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { source, handleRef } = lifetime;

    const session = new MatchSession({
      canvas,
      settings: initialSettings,
      ...(source ? { source } : {}),
      onControl: (action) => onControlRef.current?.(action),
      touchGeometry: () => touchGeometry.current,
    });

    sessionRef.current = session;
    if (handleRef) {
      handleRef.current = {
        isPaused: () => session.isPaused,
        pause: () => session.pause(),
        resume: () => session.resume(),
        configure: (next) => session.configure(next),
        takeReplay: () => session.takeReplay(),
        replayLimitExceeded: () => session.replayLimitExceeded,
        latestSnapshot: () => session.latestSnapshot,
        controlType: (playerId, team) => playerId === undefined ? session.controlType : session.controlTypeFor(playerId, team),
        setReplaySpeed: (speed) => session.setReplaySpeed(speed),
        seekReplay: (tick) => session.seekReplay(tick),
        soundHeldStart: (startsInMs, seconds) => session.soundHeldStart(startsInMs, seconds),
        setDailyRace: (standings) => session.setDailyRace(standings),
      };
    }
    onReadyRef.current(session);

    return () => {
      session.dispose();
      sessionRef.current = null;
      if (handleRef) handleRef.current = null;
    };
  }, [initialSettings, lifetime]);

  /*
   * A count is not a menu. The keys stay live through one so pause still works and a held
   * direction is ready the moment play begins; the session swallows gameplay input on
   * its own while the match is held, which is what makes that safe.
   */
  useLayoutEffect(() => {
    sessionRef.current?.setInputEnabled(inputAvailable && !unavailable && !menuOpen && !finished && (counting || !paused));
    sessionRef.current?.touchControls.setEnabled(
      touchInputEnabled({ localSeats, finished, paused: paused || menuOpen || unavailable || !inputAvailable }),
    );
  }, [localSeats, menuOpen, paused, counting, finished, unavailable, inputAvailable]);

  const specs: BoardSpec[] = boards.map((board) => ({
    dimensions: board.dimensions,
    pilotCount: board.players.length,
    gutter: attackMode,
  }));
  const boardIndex = localBoardIndex(boards, local?.boardId);
  const pilotIndex = Math.max(0, local?.players.findIndex((player) => player.playerId === localPlayerId) ?? 0);
  // Touch only runs with a single local seat, so that board is also the focused one.
  const focusIndex = settings.focusLocalBoard && localPlayerId !== null ? boardIndex : null;

  touchGeometry.current = {
    holdAreaFor: (width, height) =>
      holdHitArea(Math.floor(width), Math.floor(height), specs, boardIndex, pilotIndex, focusIndex),
    columnPixelsFor: (width, height) =>
      boardCellPixels(Math.floor(width), Math.floor(height), specs, boardIndex, focusIndex),
  };
  useTouchControls(canvasRef, () => sessionRef.current?.touchControls ?? null);

  const measure = useRef(() => {});
  measure.current = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const nextLayout = computeMatchLayout(Math.floor(rect.width), Math.floor(rect.height), specs, 2, focusIndex);
    const board = nextLayout.boards[boardIndex];
    if (!board) return;
    publishColumnPixels(board.cell);
    publishWell(board.well);
    setLayout(nextLayout);
  };

  const layoutKey = specs.map(({ dimensions, pilotCount, gutter }) =>
    `${dimensions.width}-${dimensions.height}-${pilotCount}-${gutter}`).join(',');
  useLayoutEffect(() => measure.current(), [layoutKey, boardIndex, focusIndex]);

  // The well is the one thing the HUD must never cover, so its edge is measured, not guessed.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const run = () => measure.current();
    run();
    const observer = new ResizeObserver(run);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useWakeLock(!unavailable && !finished && (!paused || counting));

  return (
    <div className={styles.screen}>
      <canvas ref={canvasRef} className={styles.canvas} data-play-surface={localSeats > 0 ? '' : undefined} />
      <Hud layout={layout} online={online ?? lifetime.source !== undefined} />
      {children}
    </div>
  );
}
