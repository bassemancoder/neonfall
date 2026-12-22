import { fullscreenState } from './fullscreen';

/** Native-app presentation for embedding hosts; best-effort, never a security control. */
export const ENFORCE_FULLSCREEN_PARAM = 'EnforceFullScreen';

export function readEnforceFullscreen(search: string): boolean {
  return new URLSearchParams(search).get(ENFORCE_FULLSCREEN_PARAM) === '1';
}

let enforced: boolean | undefined;

export function enforcedFullscreen(): boolean {
  enforced ??= typeof window !== 'undefined' && readEnforceFullscreen(window.location.search);
  return enforced;
}

export function resetEnforcedFullscreen(): void {
  enforced = undefined;
}

type ShortcutKey = Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>;

const ALWAYS_BLOCKED = new Set(['F5', 'F11', 'F12']);
const COMMAND_BLOCKED = new Set([
  'KeyR', 'KeyF', 'KeyG', 'KeyP', 'KeyS', 'KeyU', 'KeyO',
  'Equal', 'Minus', 'Digit0', 'NumpadAdd', 'NumpadSubtract', 'Numpad0',
]);
// Only with Shift (Windows/Linux) or Alt (macOS): plain Ctrl+C must still copy.
const INSPECT_BLOCKED = new Set(['KeyI', 'KeyJ', 'KeyC', 'KeyK']);

/** Reload, find, print, save, view-source, zoom, fullscreen and DevTools shortcuts. */
export function blockedShortcut(event: ShortcutKey): boolean {
  if (ALWAYS_BLOCKED.has(event.code)) return true;
  if (!event.ctrlKey && !event.metaKey) return false;
  return COMMAND_BLOCKED.has(event.code) || ((event.shiftKey || event.altKey) && INSPECT_BLOCKED.has(event.code));
}

interface KeyboardLock {
  lock?: (codes: string[]) => Promise<void>;
  unlock?: () => void;
}

function keyboardLock(): KeyboardLock | undefined {
  return typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { keyboard?: KeyboardLock }).keyboard;
}

/** Installs the enforced-mode listeners on the current window and document; returns their disposal. */
export function installEnforcedFullscreen(): () => void {
  const root = document.documentElement;
  root.setAttribute('data-enforce-fullscreen', '');
  let requesting = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // Fullscreen needs user activation, which only a real gesture (never page load or a gamepad poll) gives.
  const enter = () => {
    timer = undefined;
    if (requesting || !document.fullscreenEnabled || fullscreenState() !== 'none') return;
    requesting = true;
    root.requestFullscreen({ navigationUI: 'hide' })
      .catch(() => undefined)
      .finally(() => { requesting = false; });
  };
  // requestFullscreen consumes the activation, so wait until the gesture's click (sign-in popup, Share) has used it.
  const schedule = () => {
    timer ??= setTimeout(enter, 0);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // Not stopPropagation: a seat may still bind these keys, and Settings must be able to capture them.
    if (blockedShortcut(event)) event.preventDefault();
  };
  // Keyup, not keydown: Space clicks a focused button only when released.
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.code !== 'Escape' && !blockedShortcut(event)) schedule();
  };
  const prevent = (event: Event) => event.preventDefault();
  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey) event.preventDefault();
  };
  // With Escape locked, a short press reaches the game; holding it still exits, by browser design.
  const onFullscreenChange = () => {
    if (document.fullscreenElement !== null) keyboardLock()?.lock?.(['Escape']).catch(() => undefined);
  };

  const capture = { capture: true } as const;
  const active = { capture: true, passive: false } as const;
  window.addEventListener('pointerup', schedule, capture);
  window.addEventListener('keydown', onKeyDown, capture);
  window.addEventListener('keyup', onKeyUp, capture);
  window.addEventListener('contextmenu', prevent, capture);
  window.addEventListener('dragstart', prevent, capture);
  window.addEventListener('wheel', onWheel, active);
  window.addEventListener('gesturestart', prevent, active);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  onFullscreenChange();

  return () => {
    clearTimeout(timer);
    window.removeEventListener('pointerup', schedule, capture);
    window.removeEventListener('keydown', onKeyDown, capture);
    window.removeEventListener('keyup', onKeyUp, capture);
    window.removeEventListener('contextmenu', prevent, capture);
    window.removeEventListener('dragstart', prevent, capture);
    window.removeEventListener('wheel', onWheel, active);
    window.removeEventListener('gesturestart', prevent, active);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    keyboardLock()?.unlock?.();
    root.removeAttribute('data-enforce-fullscreen');
  };
}
