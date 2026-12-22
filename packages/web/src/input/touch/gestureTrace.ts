import type { InputAction } from '@neonfall/core/engine/actions';
import type { GestureState } from './gestureLogic';
import type { InputSettings } from '../settings';

interface TracedFrame {
  mx: number;
  my: number;
  vy: number;
  dy: number;
  axis: string;
  moved: number;
  /** Travel of the current upward stroke, and how far it wandered sideways. */
  up: number;
  lat: number;
  pieceX: number | null;
  actions: InputAction[];
}

export interface GestureTrace {
  frames: TracedFrame[];
  actions: InputAction[];
  /** Sideways moves emitted while the finger was rising: the mis-drop's fingerprint. */
  driftWhileRising: number;
  hardDrop: boolean;
  axis: string;
}

declare global {
  interface Window {
    __gestureLog?: GestureTrace[];
    __gestureDump?: () => string;
  }
}

const KEEP_GESTURES = 10;
const MAX_FRAMES = 400;

const STORAGE_KEY = 'neonfall.debug.touch';

/** Sticky, so a reload or a fresh game does not silently turn tracing back off. */
function traceRequested(): boolean {
  if (typeof window === 'undefined') return false;

  const flag = new URLSearchParams(window.location.search).get('debug');
  try {
    if (flag === 'touch') localStorage.setItem(STORAGE_KEY, '1');
    if (flag === 'off') localStorage.removeItem(STORAGE_KEY);
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return flag === 'touch';
  }
}

const enabled = traceRequested();

// Warn rather than log: mobile consoles hide the verbose levels by default.
if (enabled) console.warn('[gesture] tracing on. Load with ?debug=off to stop.');

function round(value: number, places = 0): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

/** Where the local pilot's piece sits right now, when the app is publishing snapshots. */
function pieceX(): number | null {
  const active = window.__neonfall?.snapshot?.boards[0]?.pilots[0]?.active;
  return active ? active.x : null;
}

function table(trace: GestureTrace): string {
  const head = ['i', 'mx', 'my', 'vy', 'dy', 'axis', 'moved', 'up', 'lat', 'pieceX', 'actions'];
  const rows = trace.frames.map((frame, i) => [
    String(i),
    String(frame.mx),
    String(frame.my),
    frame.vy.toFixed(2),
    String(frame.dy),
    frame.axis,
    String(frame.moved),
    String(frame.up),
    String(frame.lat),
    frame.pieceX === null ? '-' : String(frame.pieceX),
    frame.actions.join('+'),
  ]);

  const widths = head.map((_, column) =>
    Math.max(head[column]!.length, ...rows.map((row) => row[column]!.length)),
  );
  const line = (cells: string[]) =>
    cells.map((cell, column) => cell.padStart(widths[column]!)).join(' ');

  return [line(head), ...rows.map(line)].join('\n');
}

function toCsv(trace: GestureTrace): string {
  return trace.frames
    .map(
      (f, i) =>
        `${i}:${f.mx},${f.my},${f.vy},${f.dy},${f.axis},${f.up},${f.lat},${f.pieceX ?? '-'}${f.actions.length ? `,${f.actions.join('+')}` : ''}`,
    )
    .join(' | ');
}

let panel: HTMLElement | null = null;

/**
 * Debug scaffolding, built straight from the DOM so it needs no wiring into the app and
 * can be deleted in one file. Reading a console on a touch device is awkward enough that
 * the trace is worth putting on the glass.
 */
function showPanel(lines: string[], dump: () => string): void {
  if (typeof document === 'undefined') return;

  if (!panel) {
    panel = document.createElement('div');
    panel.style.cssText =
      'position:fixed;top:0;left:0;right:0;z-index:9999;pointer-events:none;' +
      'font:10px/1.35 monospace;white-space:pre-wrap;color:#7dffb0;' +
      'background:rgba(0,0,0,.78);padding:4px 56px 4px 4px;max-height:34vh;overflow:hidden';

    const copy = document.createElement('button');
    copy.textContent = 'copy';
    copy.style.cssText =
      'position:fixed;top:4px;right:4px;z-index:10000;pointer-events:auto;' +
      'font:11px monospace;padding:4px 8px;background:#7dffb0;color:#000;border:0;border-radius:4px';
    copy.addEventListener('click', () => {
      void navigator.clipboard?.writeText(dump()).then(
        () => (copy.textContent = 'copied'),
        () => (copy.textContent = 'failed'),
      );
      setTimeout(() => (copy.textContent = 'copy'), 1500);
    });

    document.body.append(panel, copy);
  }

  panel.textContent = lines.join('\n');
}

let current: TracedFrame[] = [];

export function traceGesture(
  frame: { first: boolean; last: boolean; mx: number; my: number; vy: number; dy: number },
  actions: readonly InputAction[],
  state: GestureState,
  settings: InputSettings,
): void {
  if (!enabled) return;

  if (frame.first) current = [];
  if (current.length < MAX_FRAMES) {
    current.push({
      mx: round(frame.mx),
      my: round(frame.my),
      vy: round(frame.vy, 2),
      dy: frame.dy,
      axis: state.axis,
      moved: state.movedCells,
      up: round(state.strokeY - frame.my),
      lat: round(Math.abs(frame.mx - state.strokeX)),
      pieceX: pieceX(),
      actions: [...actions],
    });
  }

  if (!frame.last) return;

  const all = current.flatMap((entry) => entry.actions);
  const trace: GestureTrace = {
    frames: current,
    actions: all,
    driftWhileRising: current.filter(
      (entry) =>
        entry.dy < 0 && entry.actions.some((a) => a === 'moveLeft' || a === 'moveRight'),
    ).length,
    hardDrop: all.includes('hardDrop'),
    axis: state.axis,
  };

  const log = (window.__gestureLog ??= []);
  log.push(trace);
  if (log.length > KEEP_GESTURES) log.shift();
  window.__gestureDump ??= () => log.map(toCsv).join('\n\n');

  const summary = `[gesture] axis=${trace.axis} frames=${trace.frames.length} drift=${trace.driftWhileRising} actions=${all.join(',') || 'none'}`;

  if (trace.hardDrop) {
    const seen = trace.frames.map((entry) => entry.pieceX).filter((x): x is number => x !== null);
    const rose = trace.frames.find((entry) => entry.up >= settings.axisLockPixels);
    console.warn(
      `${summary}\n` +
        `cell=${settings.dragCellPixels} dropPx=${settings.hardDropPixels} vel=${settings.hardDropVelocity} lock=${settings.axisLockPixels}\n` +
        `pieceX start=${seen[0] ?? '-'} atRise=${rose?.pieceX ?? '-'} end=${seen[seen.length - 1] ?? '-'}\n` +
        table(trace),
    );
  } else if (trace.driftWhileRising > 0) {
    console.warn(`${summary}\n${table(trace)}`);
  } else {
    console.log(summary);
  }

  showPanel(
    log.map(
      (entry) =>
        `${entry.hardDrop ? 'DROP' : '    '} drift=${entry.driftWhileRising} axis=${entry.axis} ${entry.actions.join(',') || 'none'}`,
    ),
    () => log.map(toCsv).join('\n\n'),
  );
}
