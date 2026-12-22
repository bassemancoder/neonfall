import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  blockedShortcut,
  enforcedFullscreen,
  installEnforcedFullscreen,
  readEnforceFullscreen,
  resetEnforcedFullscreen,
} from './enforcedFullscreen';

function key(code: string, modifiers: Partial<Record<'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey', boolean>> = {}) {
  return { code, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...modifiers };
}

function event<T extends object>(type: string, fields: T = {} as T): Event & T {
  return Object.assign(new Event(type, { cancelable: true }), fields);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The suite runs in Node, so window/document are EventTargets carrying the few members used. */
function stubBrowser() {
  const state = { element: null as object | null, displayMode: false };
  const attributes = new Map<string, string>();
  const documentElement = {
    requestFullscreen: vi.fn<(options?: FullscreenOptions) => Promise<void>>().mockResolvedValue(undefined),
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
  };
  const fakeDocument = Object.assign(new EventTarget(), { documentElement, fullscreenEnabled: true });
  // Object.assign would freeze a getter's current value.
  Object.defineProperty(fakeDocument, 'fullscreenElement', { get: () => state.element });
  const fakeWindow = Object.assign(new EventTarget(), {
    location: { search: '' },
    matchMedia: () => ({ get matches() { return state.displayMode; } }),
  });
  const keyboard = { lock: vi.fn<(codes: string[]) => Promise<void>>().mockResolvedValue(undefined), unlock: vi.fn() };
  vi.stubGlobal('document', fakeDocument);
  vi.stubGlobal('window', fakeWindow);
  vi.stubGlobal('navigator', { keyboard });
  return { state, attributes, documentElement, document: fakeDocument, window: fakeWindow, keyboard };
}

describe('readEnforceFullscreen', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetEnforcedFullscreen();
  });

  it('accepts only the exact, case-sensitive EnforceFullScreen=1', () => {
    expect(readEnforceFullscreen('?EnforceFullScreen=1')).toBe(true);
    expect(readEnforceFullscreen('?e2e=1&EnforceFullScreen=1&join=A2B3C4')).toBe(true);
    for (const search of ['', '?EnforceFullScreen', '?EnforceFullScreen=true', '?EnforceFullScreen=0', '?enforcefullscreen=1', '?enforceFullscreen=1']) {
      expect(readEnforceFullscreen(search)).toBe(false);
    }
  });

  it('reads the launch URL once', () => {
    const { window } = stubBrowser();
    window.location.search = '?EnforceFullScreen=1';
    expect(enforcedFullscreen()).toBe(true);
    window.location.search = '';
    expect(enforcedFullscreen()).toBe(true);
  });
});

describe('blockedShortcut', () => {
  it.each([
    key('F5'), key('F11'), key('F12'), key('F5', { ctrlKey: true }),
    key('KeyR', { ctrlKey: true }), key('KeyR', { ctrlKey: true, shiftKey: true }), key('KeyF', { ctrlKey: true }),
    key('KeyP', { metaKey: true }), key('KeyS', { ctrlKey: true }), key('KeyU', { ctrlKey: true }),
    key('KeyI', { ctrlKey: true, shiftKey: true }), key('KeyJ', { ctrlKey: true, shiftKey: true }),
    key('KeyC', { ctrlKey: true, shiftKey: true }), key('KeyI', { metaKey: true, altKey: true }),
    key('Equal', { ctrlKey: true }), key('Minus', { ctrlKey: true }), key('Digit0', { ctrlKey: true }),
  ])('blocks %o', (shortcut) => {
    expect(blockedShortcut(shortcut)).toBe(true);
  });

  it.each([
    key('Escape'), key('KeyR'), key('KeyC', { ctrlKey: true }), key('KeyV', { ctrlKey: true }),
    key('KeyI', { ctrlKey: true }), key('ArrowLeft'), key('Space'), key('ShiftRight', { shiftKey: true }),
  ])('leaves %o to the page', (shortcut) => {
    expect(blockedShortcut(shortcut)).toBe(false);
  });
});

describe('installEnforcedFullscreen', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('enters fullscreen after each gesture only while not already fullscreen', async () => {
    const fake = stubBrowser();
    const dispose = installEnforcedFullscreen();
    let requestedDuringGesture = true;
    fake.window.addEventListener('pointerup', () => {
      requestedDuringGesture = fake.documentElement.requestFullscreen.mock.calls.length > 0;
    });

    fake.window.dispatchEvent(event('pointerup'));
    fake.window.dispatchEvent(event('pointerup'));
    // Later handlers (sign-in's popup, Web Share) must get the activation first.
    expect(requestedDuringGesture).toBe(false);
    await flush();
    expect(fake.documentElement.requestFullscreen).toHaveBeenCalledTimes(1);
    expect(fake.documentElement.requestFullscreen).toHaveBeenCalledWith({ navigationUI: 'hide' });
    await flush();

    fake.state.element = fake.documentElement;
    fake.window.dispatchEvent(event('keyup', key('KeyA')));
    await flush();
    expect(fake.documentElement.requestFullscreen).toHaveBeenCalledTimes(1);

    fake.state.element = null;
    fake.window.dispatchEvent(event('keydown', key('KeyA')));
    await flush();
    expect(fake.documentElement.requestFullscreen).toHaveBeenCalledTimes(1);
    fake.window.dispatchEvent(event('keyup', key('KeyA')));
    await flush();
    expect(fake.documentElement.requestFullscreen).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('never requests on Escape, shortcuts or over browser fullscreen, and survives a refusal', async () => {
    const fake = stubBrowser();
    fake.documentElement.requestFullscreen.mockRejectedValue(new Error('no user activation'));
    const dispose = installEnforcedFullscreen();

    fake.window.dispatchEvent(event('keyup', key('Escape')));
    fake.window.dispatchEvent(event('keyup', key('KeyR', { ctrlKey: true })));
    await flush();
    expect(fake.documentElement.requestFullscreen).not.toHaveBeenCalled();

    fake.state.displayMode = true;
    fake.window.dispatchEvent(event('pointerup'));
    await flush();
    expect(fake.documentElement.requestFullscreen).not.toHaveBeenCalled();

    fake.state.displayMode = false;
    fake.window.dispatchEvent(event('pointerup'));
    await flush();
    expect(fake.documentElement.requestFullscreen).toHaveBeenCalledTimes(1);
    await flush();
    fake.window.dispatchEvent(event('pointerup'));
    await flush();
    expect(fake.documentElement.requestFullscreen).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('cancels a scheduled request on disposal', async () => {
    const fake = stubBrowser();
    const dispose = installEnforcedFullscreen();
    fake.window.dispatchEvent(event('pointerup'));
    dispose();
    await flush();
    expect(fake.documentElement.requestFullscreen).not.toHaveBeenCalled();
  });

  it('prevents browser defaults without stopping the game from seeing keys', () => {
    const fake = stubBrowser();
    const dispose = installEnforcedFullscreen();
    const seen: string[] = [];
    fake.window.addEventListener('keydown', (pressed) => seen.push((pressed as KeyboardEvent).code));

    const reload = event('keydown', key('KeyR', { ctrlKey: true }));
    const devtools = event('keydown', key('F12'));
    const escape = event('keydown', key('Escape'));
    const copy = event('keydown', key('KeyC', { ctrlKey: true }));
    for (const pressed of [reload, devtools, escape, copy]) fake.window.dispatchEvent(pressed);
    expect([reload.defaultPrevented, devtools.defaultPrevented, escape.defaultPrevented, copy.defaultPrevented])
      .toEqual([true, true, false, false]);
    expect(seen).toEqual(['KeyR', 'F12', 'Escape', 'KeyC']);

    const menu = event('contextmenu');
    const drag = event('dragstart');
    const zoom = event('wheel', { ctrlKey: true, metaKey: false });
    const scroll = event('wheel', { ctrlKey: false, metaKey: false });
    for (const action of [menu, drag, zoom, scroll]) fake.window.dispatchEvent(action);
    expect([menu.defaultPrevented, drag.defaultPrevented, zoom.defaultPrevented, scroll.defaultPrevented])
      .toEqual([true, true, true, false]);
    dispose();
  });

  it('locks Escape once fullscreen, tolerating a missing Keyboard Lock API', () => {
    const fake = stubBrowser();
    const dispose = installEnforcedFullscreen();
    expect(fake.keyboard.lock).not.toHaveBeenCalled();

    fake.state.element = fake.documentElement;
    fake.document.dispatchEvent(new Event('fullscreenchange'));
    expect(fake.keyboard.lock).toHaveBeenCalledWith(['Escape']);
    dispose();
    expect(fake.keyboard.unlock).toHaveBeenCalledTimes(1);

    vi.stubGlobal('navigator', {});
    const again = installEnforcedFullscreen();
    expect(() => fake.document.dispatchEvent(new Event('fullscreenchange'))).not.toThrow();
    again();
  });

  it('marks the root and removes every listener on disposal', async () => {
    const fake = stubBrowser();
    const dispose = installEnforcedFullscreen();
    expect(fake.attributes.has('data-enforce-fullscreen')).toBe(true);
    dispose();
    expect(fake.attributes.has('data-enforce-fullscreen')).toBe(false);

    const menu = event('contextmenu');
    const reload = event('keydown', key('KeyR', { ctrlKey: true }));
    fake.window.dispatchEvent(menu);
    fake.window.dispatchEvent(reload);
    fake.window.dispatchEvent(event('pointerup'));
    fake.window.dispatchEvent(event('keyup', key('KeyA')));
    await flush();
    expect(menu.defaultPrevented).toBe(false);
    expect(reload.defaultPrevented).toBe(false);
    expect(fake.documentElement.requestFullscreen).not.toHaveBeenCalled();
  });
});
