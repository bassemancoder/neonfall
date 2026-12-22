import { gamepadInput } from '@/input/gamepad/GamepadInput';

const MARKER = 'neonfallBack';

interface BackTarget {
  history: Pick<History, 'state' | 'pushState' | 'forward'>;
  location: Pick<Location, 'href'>;
  addEventListener(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void;
  removeEventListener(type: string, listener: (event: Event) => void, options?: EventListenerOptions): void;
}

function isGuard(state: unknown): boolean {
  return typeof state === 'object' && state !== null && (state as Record<string, unknown>)[MARKER] === true;
}

/**
 * Keeps one same-URL history entry above the page so the browser or OS Back button runs the
 * current screen's own back action instead of leaving. Nothing to go back to means nothing happens.
 */
export function installSystemBack(
  target: BackTarget = window,
  onBack: () => void = () => { gamepadInput.systemBack(); },
): () => void {
  let armed = isGuard(target.history.state);
  let restoring = false;
  const arm = () => {
    if (armed) return;
    armed = true;
    target.history.pushState({ [MARKER]: true }, '', target.location.href);
  };
  // Chrome skips entries pushed before the page has had a user gesture.
  const activate = () => arm();
  const popstate = (event: Event) => {
    if (isGuard((event as PopStateEvent).state)) {
      armed = true;
      if (restoring) {
        restoring = false;
        onBack();
      }
      return;
    }
    if (restoring) return;
    restoring = true;
    target.history.forward();
  };
  const capture = { capture: true, passive: true };
  target.addEventListener('pointerdown', activate, capture);
  target.addEventListener('keydown', activate, capture);
  target.addEventListener('popstate', popstate);
  return () => {
    target.removeEventListener('pointerdown', activate, capture);
    target.removeEventListener('keydown', activate, capture);
    target.removeEventListener('popstate', popstate);
  };
}
