import { afterEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({ listeners: new Set<() => void>() }));
vi.mock('../persistence', () => ({
  loadSettings: () => ({ allowRotation: true }),
  subscribeSettings: (listener: () => void) => {
    settings.listeners.add(listener);
    return () => settings.listeners.delete(listener);
  },
}));

import { installOrientation } from './orientation';

type Listener = () => void;

function stubBrowser(lock: () => Promise<void>) {
  const listeners = new Map<string, Set<Listener>>();
  const orientation = { lock: vi.fn(lock), unlock: vi.fn() };
  const fake = {
    visibilityState: 'visible',
    addEventListener: (type: string, listener: Listener) => {
      listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
    },
    removeEventListener: (type: string, listener: Listener) => { listeners.get(type)?.delete(listener); },
  };
  vi.stubGlobal('document', fake);
  vi.stubGlobal('screen', { orientation });
  const fire = (type: string) => { for (const listener of listeners.get(type) ?? []) listener(); };
  return { orientation, fire, listeners, document: fake };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('installOrientation', () => {
  afterEach(() => {
    settings.listeners.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('never locks while rotation is allowed', async () => {
    const browser = stubBrowser(() => Promise.resolve());
    const dispose = installOrientation(() => true);
    browser.fire('fullscreenchange');
    await settle();
    expect(browser.orientation.lock).not.toHaveBeenCalled();
    expect(browser.orientation.unlock).not.toHaveBeenCalled();
    dispose();
  });

  it('locks portrait when rotation is off and unlocks when it is turned back on', async () => {
    let allowed = false;
    const browser = stubBrowser(() => Promise.resolve());
    const dispose = installOrientation(() => allowed);
    await settle();
    expect(browser.orientation.lock).toHaveBeenCalledWith('portrait');

    allowed = true;
    for (const listener of settings.listeners) listener();
    expect(browser.orientation.unlock).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('retries a refused lock on fullscreen and visibility changes', async () => {
    let refuse = true;
    const browser = stubBrowser(() => (refuse ? Promise.reject(new Error('not fullscreen')) : Promise.resolve()));
    const dispose = installOrientation(() => false);
    await settle();
    expect(browser.orientation.lock).toHaveBeenCalledTimes(1);

    browser.document.visibilityState = 'hidden';
    browser.fire('visibilitychange');
    expect(browser.orientation.lock).toHaveBeenCalledTimes(1);

    refuse = false;
    browser.fire('fullscreenchange');
    await settle();
    expect(browser.orientation.lock).toHaveBeenCalledTimes(2);

    browser.document.visibilityState = 'visible';
    browser.fire('visibilitychange');
    await settle();
    expect(browser.orientation.lock).toHaveBeenCalledTimes(3);
    dispose();
  });

  it('releases a lock that resolves after rotation was allowed again', async () => {
    let allowed = false;
    let resolve: () => void = () => undefined;
    const browser = stubBrowser(() => new Promise<void>((done) => { resolve = done; }));
    const dispose = installOrientation(() => allowed);
    allowed = true;
    for (const listener of settings.listeners) listener();
    expect(browser.orientation.unlock).not.toHaveBeenCalled();
    resolve();
    await settle();
    expect(browser.orientation.unlock).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('removes its listeners and releases the lock on disposal', async () => {
    const browser = stubBrowser(() => Promise.resolve());
    const dispose = installOrientation(() => false);
    await settle();
    dispose();
    expect(browser.orientation.unlock).toHaveBeenCalledTimes(1);
    expect(settings.listeners.size).toBe(0);
    expect([...browser.listeners.values()].every((set) => set.size === 0)).toBe(true);
  });

  it('does nothing where the browser has no orientation lock', () => {
    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' });
    vi.stubGlobal('screen', {});
    expect(() => installOrientation(() => false)()).not.toThrow();
  });
});
