import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fullscreenState,
  fullscreenSupported,
  isFullscreen,
  subscribeFullscreen,
  toggleFullscreen,
} from './fullscreen';

interface State {
  enabled: boolean;
  /** What `document.fullscreenElement` reports: only this page's own fullscreen. */
  element: object | null;
  /** What `(display-mode: fullscreen)` reports, which F11 also sets. */
  displayMode: boolean;
}

/** The suite runs in Node, so the few members this module touches are stubbed directly. */
function stubBrowser(state: State) {
  const documentElement = {
    requestFullscreen: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  };
  const media = {
    get matches() { return state.displayMode; },
    addEventListener: vi.fn<(type: string, listener: () => void) => void>(),
    removeEventListener: vi.fn<(type: string, listener: () => void) => void>(),
  };
  const fake = {
    documentElement,
    exitFullscreen: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    addEventListener: vi.fn<(type: string, listener: () => void) => void>(),
    removeEventListener: vi.fn<(type: string, listener: () => void) => void>(),
    get fullscreenEnabled() { return state.enabled; },
    get fullscreenElement() { return state.element; },
  };
  const matchMedia = vi.fn<(request: string) => typeof media>().mockReturnValue(media);
  vi.stubGlobal('document', fake);
  vi.stubGlobal('window', { matchMedia });
  return { ...fake, query: media, matchMedia };
}

const idle = (): State => ({ enabled: true, element: null, displayMode: false });

describe('fullscreen', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('separates support from the current state', () => {
    const state = idle();
    const fake = stubBrowser(state);
    expect(fullscreenSupported()).toBe(true);
    expect(fullscreenState()).toBe('none');
    expect(isFullscreen()).toBe(false);

    state.element = fake.documentElement;
    state.displayMode = true;
    expect(fullscreenState()).toBe('element');
    expect(isFullscreen()).toBe(true);

    state.enabled = false;
    expect(fullscreenSupported()).toBe(false);
  });

  it('reports F11 fullscreen the element API never sees', () => {
    const state = idle();
    const fake = stubBrowser(state);

    state.displayMode = true;
    expect(fullscreenState()).toBe('browser');
    expect(isFullscreen()).toBe(true);
    expect(fake.matchMedia).toHaveBeenCalledWith('(display-mode: fullscreen)');
  });

  it('leaves F11 fullscreen alone, having no way to exit or improve it', async () => {
    const state = idle();
    const fake = stubBrowser(state);
    state.displayMode = true;

    await expect(toggleFullscreen()).resolves.toBe(false);
    expect(fake.documentElement.requestFullscreen).not.toHaveBeenCalled();
    expect(fake.exitFullscreen).not.toHaveBeenCalled();
    expect(fullscreenState()).toBe('browser');
  });

  it('reports no support when the document is missing entirely', () => {
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('window', undefined);
    expect(fullscreenSupported()).toBe(false);
    expect(fullscreenState()).toBe('none');
    expect(isFullscreen()).toBe(false);
  });

  it('requests fullscreen on the document element and exits when already fullscreen', async () => {
    const state = idle();
    const fake = stubBrowser(state);

    await expect(toggleFullscreen()).resolves.toBe(true);
    expect(fake.documentElement.requestFullscreen).toHaveBeenCalledTimes(1);
    expect(fake.exitFullscreen).not.toHaveBeenCalled();

    state.element = fake.documentElement;
    state.displayMode = true;
    await expect(toggleFullscreen()).resolves.toBe(true);
    expect(fake.exitFullscreen).toHaveBeenCalledTimes(1);
    expect(fake.documentElement.requestFullscreen).toHaveBeenCalledTimes(1);
  });

  /**
   * Gamepad Accept reaches the DOM through a rAF poll and `element.click()`, which carries no user
   * activation, so the browser refuses. Reporting that is what lets the menu explain itself instead
   * of looking broken.
   */
  it('reports a refused request without throwing, leaving the state unchanged', async () => {
    const state = idle();
    const fake = stubBrowser(state);
    fake.documentElement.requestFullscreen.mockRejectedValue(new Error('no user activation'));

    await expect(toggleFullscreen()).resolves.toBe(false);
    expect(fullscreenState()).toBe('none');
  });

  it('listens for both browser-driven exits and F11 changes, then removes both listeners', () => {
    const fake = stubBrowser(idle());
    const listener = vi.fn();

    const unsubscribe = subscribeFullscreen(listener);
    expect(fake.addEventListener).toHaveBeenCalledWith('fullscreenchange', listener);
    expect(fake.query.addEventListener).toHaveBeenCalledWith('change', listener);
    expect(fake.removeEventListener).not.toHaveBeenCalled();
    expect(fake.query.removeEventListener).not.toHaveBeenCalled();

    unsubscribe();
    expect(fake.removeEventListener).toHaveBeenCalledWith('fullscreenchange', listener);
    expect(fake.query.removeEventListener).toHaveBeenCalledWith('change', listener);
  });

  it('still subscribes when media queries are unavailable', () => {
    const state = idle();
    stubBrowser(state);
    vi.stubGlobal('window', {});
    const listener = vi.fn();

    expect(fullscreenState()).toBe('none');
    expect(() => subscribeFullscreen(listener)()).not.toThrow();
  });
});

describe('launchedAsApp', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** Each case loads a fresh module, because the answer is frozen at first use. */
  async function load(matching: ReadonlySet<string>) {
    const matchMedia = vi.fn((query: string) => ({ matches: matching.has(query) }));
    vi.stubGlobal('window', { matchMedia });
    const module = await import('./fullscreen');
    return { launchedAsApp: module.launchedAsApp, matchMedia };
  }

  it.each(['standalone', 'minimal-ui', 'window-controls-overlay'])('recognises the %s display mode', async (mode) => {
    const { launchedAsApp } = await load(new Set([`(display-mode: ${mode})`]));
    expect(launchedAsApp()).toBe(true);
  });

  it('treats an ordinary browser tab, even in F11 fullscreen, as not installed', async () => {
    const { launchedAsApp } = await load(new Set(['(display-mode: fullscreen)']));
    expect(launchedAsApp()).toBe(false);
  });

  it('treats a missing window or media query support as not installed', async () => {
    vi.stubGlobal('window', undefined);
    expect((await import('./fullscreen')).launchedAsApp()).toBe(false);
    vi.resetModules();
    vi.stubGlobal('window', {});
    expect((await import('./fullscreen')).launchedAsApp()).toBe(false);
  });

  it('keeps its first answer after the display mode switches to fullscreen', async () => {
    const matching = new Set(['(display-mode: standalone)']);
    const { launchedAsApp, matchMedia } = await load(matching);
    expect(launchedAsApp()).toBe(true);

    matching.clear();
    matching.add('(display-mode: fullscreen)');
    const calls = matchMedia.mock.calls.length;
    expect(launchedAsApp()).toBe(true);
    expect(matchMedia.mock.calls.length).toBe(calls);
  });
});
