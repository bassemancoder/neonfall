/**
 * The browser Fullscreen API, narrowed to what the menu needs. Support and current state are
 * separate questions: `fullscreenEnabled` decides whether the control exists at all, while the
 * state below answers whether we are fullscreen right now, and whose fullscreen it is.
 *
 * `element` is fullscreen this page requested and can therefore leave. `browser` is chrome-level
 * fullscreen the user started with F11, which `fullscreenElement` deliberately never reports and
 * no web API can exit; only the same key can.
 */
export type FullscreenState = 'none' | 'element' | 'browser';

const DISPLAY_MODE_FULLSCREEN = '(display-mode: fullscreen)';

function displayMode(): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(DISPLAY_MODE_FULLSCREEN)
    : null;
}

export function fullscreenSupported(): boolean {
  return typeof document !== 'undefined' && document.fullscreenEnabled;
}

const INSTALLED_DISPLAY_MODES = ['standalone', 'minimal-ui', 'window-controls-overlay'] as const;
let launchedAsInstalledApp: boolean | undefined;

/**
 * An installed app window already has no browser chrome to escape, so the toggle adds nothing.
 * Frozen at first use: entering fullscreen later switches the display mode to `fullscreen`.
 */
export function launchedAsApp(): boolean {
  if (launchedAsInstalledApp === undefined) {
    const matchMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia.bind(window)
      : null;
    launchedAsInstalledApp = matchMedia !== null
      && INSTALLED_DISPLAY_MODES.some((mode) => matchMedia(`(display-mode: ${mode})`).matches);
  }
  return launchedAsInstalledApp;
}

export function fullscreenState(): FullscreenState {
  if (typeof document === 'undefined') return 'none';
  if (document.fullscreenElement !== null) return 'element';
  return displayMode()?.matches ? 'browser' : 'none';
}

export function isFullscreen(): boolean {
  return fullscreenState() !== 'none';
}

/**
 * Covers exits the browser performs itself, such as Escape, and F11 transitions that raise no
 * `fullscreenchange` event at all.
 */
export function subscribeFullscreen(listener: () => void): () => void {
  document.addEventListener('fullscreenchange', listener);
  const query = displayMode();
  query?.addEventListener('change', listener);
  return () => {
    document.removeEventListener('fullscreenchange', listener);
    query?.removeEventListener('change', listener);
  };
}

/**
 * Requesting needs a trusted gesture and can still be refused, so the result is reported rather
 * than thrown into React: gamepad Accept reaches the DOM through a `requestAnimationFrame` poll
 * and `element.click()`, which carries no user activation, so the caller must be able to explain
 * the refusal instead of appearing inert. Chrome-level fullscreen has no exit to offer, and
 * requesting element fullscreen on top of it would only strand the player, so that state does
 * nothing here and the control is disabled instead.
 *
 * Resolves true when the browser actually entered or left fullscreen.
 */
export function toggleFullscreen(): Promise<boolean> {
  if (fullscreenState() === 'browser') return Promise.resolve(false);
  const request = document.fullscreenElement
    ? document.exitFullscreen()
    : document.documentElement.requestFullscreen();
  return request.then(() => true, () => false);
}
