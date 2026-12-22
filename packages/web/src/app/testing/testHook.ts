import type { MatchSnapshot } from '@neonfall/core/game';

/**
 * Read-only view of the live match, published only when the page is loaded with `?e2e=1`.
 * End-to-end tests need it because the board is drawn to a canvas and has no DOM to
 * assert against. Input is deliberately absent: tests drive real pointer and keyboard
 * events, so that the input pipeline itself is under test rather than bypassed.
 */
export interface TestHook {
  snapshot: MatchSnapshot | null;
  /** The seat this client believes it owns, which no snapshot can tell it. */
  localPlayerId: string | null;
  /** Width of a drawn column, which a sideways drag follows. Varies with the viewport. */
  columnPixels: number;
  /** The drawn well, in CSS pixels, so a pixel test can ignore the chrome around it. */
  well: { x: number; y: number; width: number; height: number };
}

declare global {
  interface Window {
    __neonfall?: TestHook;
  }
}

const ENABLED =
  typeof window !== 'undefined' &&
  (() => {
    const query = new URLSearchParams(window.location.search);
    if (query.has('e2e') || query.get('debug') === 'touch') return true;
    try {
      return localStorage.getItem('neonfall.debug.touch') === '1';
    } catch {
      return false;
    }
  })();

function hook(): TestHook {
  return (window.__neonfall ??= {
    snapshot: null,
    localPlayerId: null,
    columnPixels: 0,
    well: { x: 0, y: 0, width: 0, height: 0 },
  });
}

export function publishSnapshot(snapshot: MatchSnapshot | null): void {
  if (!ENABLED) return;
  hook().snapshot = snapshot;
}

export function publishOwner(localPlayerId: string | null): void {
  if (!ENABLED) return;
  hook().localPlayerId = localPlayerId;
}

export function publishColumnPixels(columnPixels: number): void {
  if (!ENABLED) return;
  hook().columnPixels = columnPixels;
}

export function publishWell(well: TestHook['well']): void {
  if (!ENABLED) return;
  hook().well = well;
}
