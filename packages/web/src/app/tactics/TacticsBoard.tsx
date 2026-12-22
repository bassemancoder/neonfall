import { useEffect, useRef } from 'react';
import { createTacticsRenderer, rendererKindFromSearch } from '@/render/createRenderer';
import { TACTICS_HEADROOM_ROWS, type TacticsFrame, type TacticsRenderer } from '@/render/TacticsRenderer';
import type { InputSettings } from '@/input/settings';
import { TouchControls } from '@/input/touch/TouchControls';
import { useTouchControls } from '@/input/touch/useTouchControls';
import type { PlayingAnimation } from './animation';
import { ACTION_COMMANDS, type TacticsCommand } from './tacticsInput';
import styles from './TacticsTable.module.css';

interface TacticsBoardProps {
  frame: TacticsFrame;
  /** A burn or clear being played out over the frame's final board. */
  animation?: PlayingAnimation | null;
  label: string;
  settings: InputSettings;
  /** Null when this device cannot steer; gestures are then ignored. */
  onCommands: ((commands: readonly TacticsCommand[]) => void) | null;
  /** Two-finger swipe up Tilts; only projected 3D games have a Tilt. */
  allowTilt?: boolean;
}

/** The normal game's touch recognizer and settings, so every mode answers a gesture the same way. */
export function TacticsBoard({
    frame, animation = null, label, settings, onCommands, allowTilt = false,
}: TacticsBoardProps) {
  const surface = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<TacticsRenderer | null>(null);
  const touch = useRef<TouchControls | null>(null);
  const latest = useRef({ frame, onCommands, allowTilt });
  latest.current = { frame, onCommands, allowTilt };
  const steering = onCommands !== null;

  useEffect(() => {
    const canvas = surface.current;
    if (!canvas) return;
    const controls = new TouchControls(canvas, settings, (action) => {
      const command = ACTION_COMMANDS[action];
      if (command) latest.current.onCommands?.([command]);
    }, () => ({
      columnPixelsFor: (width, height) => {
        const { width: columns, visibleHeight } = latest.current.frame.grid.dimensions;
        return Math.min(width / columns, height / (visibleHeight + TACTICS_HEADROOM_ROWS));
      },
      allowTilt: latest.current.allowTilt,
    }));
    touch.current = controls;
    return () => {
      controls.dispose();
      touch.current = null;
    };
  }, [settings]);

  useEffect(() => {
    touch.current?.setEnabled(steering);
  }, [steering, settings]);

  useTouchControls(surface, () => touch.current);

  useEffect(() => {
    const canvas = surface.current;
    if (!canvas) return;
    const instance = createTacticsRenderer(rendererKindFromSearch(window.location.search));
    instance.init(canvas);
    renderer.current = instance;
    const observer = new ResizeObserver(() => {
      const rect = canvas.getBoundingClientRect();
      instance.resize(Math.floor(rect.width), Math.floor(rect.height), window.devicePixelRatio || 1);
    });
    observer.observe(canvas);
    return () => {
      observer.disconnect();
      instance.dispose();
      renderer.current = null;
    };
  }, []);

  useEffect(() => {
    if (!animation) {
      renderer.current?.render(frame);
      return;
    }
    // The board is otherwise drawn only on change; an animation alone runs a frame loop, then stops.
    let handle = 0;
    const tick = () => {
      const elapsed = performance.now() - animation.startedAt;
      if (elapsed >= animation.run.duration) {
        renderer.current?.render(frame);
        return;
      }
      renderer.current?.render({ ...frame, animated: animation.run.frame(Math.max(0, elapsed)) });
      handle = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(handle);
  }, [frame, animation]);

  return (
    <canvas
      ref={surface}
      className={styles.board}
      role="img"
      aria-label={label}
      data-tactics-board
      data-play-surface
    />
  );
}
