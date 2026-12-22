import { loadSettings, subscribeSettings } from '../persistence';

interface LockableOrientation {
  lock?: (orientation: 'portrait') => Promise<void>;
  unlock?: () => void;
}

function screenOrientation(): LockableOrientation | undefined {
  return typeof screen === 'undefined' ? undefined : (screen as Screen & { orientation?: LockableOrientation }).orientation;
}

/** Follows the rotation setting for the page lifetime; returns its disposal. */
export function installOrientation(allowed: () => boolean = () => loadSettings().allowRotation): () => void {
  let locked = false;
  let pending = false;
  let disposed = false;

  const release = () => {
    if (!locked) return;
    locked = false;
    try { screenOrientation()?.unlock?.(); } catch { /* Nothing was locked after all. */ }
  };
  const apply = () => {
    const orientation = screenOrientation();
    if (disposed || !orientation?.lock) return;
    if (allowed()) return release();
    if (pending) return;
    pending = true;
    // Browsers refuse outside fullscreen or an installed app; the next fullscreen or visibility change retries.
    orientation.lock('portrait').then(() => {
      locked = true;
      if (disposed || allowed()) release();
    }, () => undefined).finally(() => { pending = false; });
  };
  const onVisibility = () => {
    if (document.visibilityState === 'visible') apply();
  };

  const unsubscribe = subscribeSettings(apply);
  document.addEventListener('fullscreenchange', apply);
  document.addEventListener('visibilitychange', onVisibility);
  apply();
  return () => {
    disposed = true;
    unsubscribe();
    document.removeEventListener('fullscreenchange', apply);
    document.removeEventListener('visibilitychange', onVisibility);
    release();
  };
}
