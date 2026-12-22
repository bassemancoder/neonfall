import { useEffect } from 'react';

interface WakeLockSentinelLike {
  release(): Promise<void>;
  addEventListener(type: 'release', listener: () => void): void;
}

interface WakeLockNavigator {
  wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> };
}

/**
 * Keeps the screen awake while playing. The lock is dropped whenever the tab hides
 * and re-acquired on return, which is the behaviour the API requires.
 */
export function useWakeLock(active: boolean): void {
  useEffect(() => {
    if (!active) return;

    const api = (navigator as Navigator & WakeLockNavigator).wakeLock;
    if (!api) return;

    let sentinel: WakeLockSentinelLike | null = null;
    let released = false;

    const acquire = async () => {
      if (released || document.hidden) return;
      try {
        sentinel = await api.request('screen');
      } catch {
        // Denied, unsupported, or the document was not visible. Not worth surfacing.
      }
    };

    const onVisibilityChange = () => {
      if (!document.hidden) void acquire();
    };

    void acquire();
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      released = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      void sentinel?.release().catch(() => undefined);
    };
  }, [active]);
}
