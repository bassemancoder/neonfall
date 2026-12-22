import { describe, expect, it } from 'vitest';
import { installSystemBack } from './systemBack';

/** A tiny history: entries plus an index, raising popstate the way browsers do on Back/Forward. */
function fakeWindow(initialState: unknown = null) {
  const entries: { state: unknown; url: string }[] = [{ state: initialState, url: 'https://neonfall.test/?debug=perf' }];
  let index = 0;
  let pushes = 0;
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const fire = (type: string, event: object = {}) => {
    for (const listener of listeners.get(type) ?? []) listener(event as Event);
  };
  const target = {
    history: {
      get state() { return entries[index]!.state; },
      pushState(state: unknown, _unused: string, url?: string | URL | null) {
        pushes++;
        entries.splice(index + 1);
        entries.push({ state, url: String(url ?? entries[index]!.url) });
        index++;
      },
      forward() {
        if (index === entries.length - 1) return;
        index++;
        fire('popstate', { state: entries[index]!.state });
      },
    },
    location: { get href() { return entries[index]!.url; } },
    addEventListener(type: string, listener: (event: Event) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
  };
  return {
    target,
    entries,
    get index() { return index; },
    get pushes() { return pushes; },
    tap: () => fire('pointerdown'),
    back: () => {
      if (index === 0) return false;
      index--;
      fire('popstate', { state: entries[index]!.state });
      return true;
    },
    forward: () => {
      target.history.forward();
    },
    listenerCount: () => [...listeners.values()].reduce((total, set) => total + set.size, 0),
  };
}

describe('system back guard', () => {
  it('waits for a user gesture before adding its same-URL entry', () => {
    const page = fakeWindow();
    installSystemBack(page.target, () => undefined);
    expect(page.entries).toHaveLength(1);
    page.tap();
    page.tap();
    expect(page.entries).toHaveLength(2);
    expect(page.entries[1]).toEqual({ state: { neonfallBack: true }, url: 'https://neonfall.test/?debug=perf' });
  });

  it('routes every Back to the app and stays on the page', () => {
    const page = fakeWindow();
    let backs = 0;
    const states: unknown[] = [];
    installSystemBack(page.target, () => {
      backs++;
      states.push(page.target.history.state);
    });
    page.tap();
    expect(page.pushes).toBe(1);
    for (let press = 1; press <= 3; press++) {
      expect(page.back()).toBe(true);
      expect(backs).toBe(press);
      expect(page.index).toBe(1);
      expect(page.entries).toHaveLength(2);
      expect(page.pushes).toBe(1);
    }
    expect(states).toEqual(Array.from({ length: 3 }, () => ({ neonfallBack: true })));
  });

  it('reuses the guard left by a reload and ignores Forward onto it', () => {
    const page = fakeWindow();
    page.target.history.pushState({ neonfallBack: true }, '', page.target.location.href);
    let backs = 0;
    installSystemBack(page.target, () => { backs++; });
    page.tap();
    expect(page.entries).toHaveLength(2);
    page.forward();
    expect(backs).toBe(0);
    page.back();
    expect(backs).toBe(1);
    expect(page.entries).toHaveLength(2);
  });

  it('removes its listeners when disposed', () => {
    const page = fakeWindow();
    const dispose = installSystemBack(page.target, () => undefined);
    expect(page.listenerCount()).toBe(3);
    dispose();
    expect(page.listenerCount()).toBe(0);
    page.tap();
    expect(page.entries).toHaveLength(1);
  });
});
