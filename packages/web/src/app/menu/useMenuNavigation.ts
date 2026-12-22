import { useLayoutEffect, useRef } from 'react';
import { gamepadInput, menuAction, type GamepadScope, type MenuAction } from '@/input/gamepad/GamepadInput';
import { canScroll } from './scrollNavigation';

interface MenuOptions {
  id: string;
  enabled?: boolean;
  priority?: number;
  /** False starts from `data-pad-initial` every time, for menus a stray press must not act on. */
  restoreFocus?: boolean;
  onBack?: () => void;
  onMenu?: () => void;
  onAction?: (action: MenuAction, element: HTMLElement | null) => boolean;
  onAdjust?: (element: HTMLElement, direction: number) => boolean;
}

const remembered = new Map<string, string>();
const selector = 'button, input, select, a[href], [data-pad-scroll]';
const keyFor = (element: HTMLElement) =>
  element.id || element.getAttribute('aria-label') || element.textContent?.trim() || '';

function controls(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(selector)].filter(
    (element) =>
      !element.matches(':disabled, [aria-disabled="true"], [data-pad-skip]') &&
      !element.closest('[hidden], [inert]') &&
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility !== 'hidden',
  );
}

function focus(element: HTMLElement, scroll = true): void {
  document.querySelector('[data-pad-focus]')?.removeAttribute('data-pad-focus');
  element.dataset.padFocus = 'true';
  element.focus({ preventScroll: true });
  if (scroll) element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function scrolls(element: HTMLElement): boolean {
  return element.scrollHeight - element.clientHeight > 1 &&
    /(auto|scroll)/.test(getComputedStyle(element).overflowY);
}

/** The panel a focused control actually scrolls, falling back to the menu's own scrolling area. */
function scrollRegion(root: HTMLElement, from: HTMLElement | null): HTMLElement | null {
  for (let element = from; element; element = element.parentElement) {
    if (scrolls(element)) return element;
    if (element === root) break;
  }
  return [root, ...root.querySelectorAll<HTMLElement>('*')].find(scrolls) ?? null;
}

/** Scrolls that panel, reporting whether it still had room left in the requested direction. */
function scrollMenu(root: HTMLElement, amount: number, from: HTMLElement | null = null): boolean {
  const region = scrollRegion(root, from);
  if (!region || !canScroll(region, amount)) return false;
  region.scrollBy({ top: amount });
  return true;
}

export function useMenuNavigation(options: MenuOptions) {
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef(options);
  latest.current = options;
  const { id, enabled = true, priority = 10, restoreFocus = true } = options;

  useLayoutEffect(() => {
    const host = root.current;
    if (!host || !enabled) return;
    const ensureFocus = () => {
      const items = controls(host);
      const active = document.activeElement as HTMLElement | null;
      if (active && items.includes(active)) return active;
      const target = (restoreFocus
        ? items.find((item) => keyFor(item) === remembered.get(id))
        : undefined) ??
        items.find((item) => item.hasAttribute('data-pad-initial')) ?? items[0];
      if (target) focus(target, !target.hasAttribute('data-pad-scroll'));
      return target ?? null;
    };
    if (document.body.dataset.gamepad === 'true') ensureFocus();
    const scope: GamepadScope = {
      priority,
      repeat: true,
      systemBack: () => {
        const handlers = latest.current;
        if (handlers.onAction?.('back', document.activeElement as HTMLElement | null)) return;
        handlers.onBack?.();
      },
      press: (code) => {
        const action = menuAction(code);
        if (!action) return;
        document.body.dataset.gamepad = 'true';
        const active = ensureFocus();
        const handlers = latest.current;
        if (handlers.onAction?.(action, active)) return;
        if (action === 'back' || action === 'menu') {
          gamepadInput.reset();
          if (action === 'back') handlers.onBack?.();
          else handlers.onMenu?.();
          return;
        }
        if (action === 'scrollUp' || action === 'scrollDown') {
          scrollMenu(host, action === 'scrollUp' ? -100 : 100);
          return;
        }
        if (!active) return;
        focus(active, false);
        remembered.set(id, keyFor(active));
        if (action === 'accept') {
          gamepadInput.reset();
          if (
            active.tagName !== 'SELECT' &&
            !(active instanceof HTMLInputElement && active.type === 'range')
          )
            active.click();
          return;
        }
        if (active.hasAttribute('data-pad-scroll') && (action === 'up' || action === 'down')) {
          // At the end of the panel the press moves on, so a scrolling region never traps focus.
          if (scrollMenu(host, action === 'up' ? -100 : 100, active)) return;
        } else if (active.hasAttribute('data-pad-scroll')) {
          const next = controls(host).find((item) => item !== active);
          if (next) focus(next);
          return;
        }
        if (
          (action === 'left' || action === 'right') &&
          handlers.onAdjust?.(active, action === 'left' ? -1 : 1)
        )
          return;
        const rect = active.getBoundingClientRect();
        const horizontal = action === 'left' || action === 'right';
        const sign = action === 'left' || action === 'up' ? -1 : 1;
        const candidates = controls(host)
          .filter((item) => item !== active)
          .map((item) => {
            const other = item.getBoundingClientRect();
            const along = horizontal
              ? (other.left + other.right - rect.left - rect.right) / 2
              : (other.top + other.bottom - rect.top - rect.bottom) / 2;
            const across = horizontal
              ? (other.top + other.bottom - rect.top - rect.bottom) / 2
              : (other.left + other.right - rect.left - rect.right) / 2;
            const overlap = horizontal
              ? other.top < rect.bottom && other.bottom > rect.top
              : other.left < rect.right && other.right > rect.left;
            return {
              item,
              distance: along * sign,
              score: Math.abs(along) + Math.abs(across) * 2 + (overlap ? 0 : 10000),
            };
          })
          .filter((candidate) => candidate.distance > 1)
          .sort((first, second) => first.score - second.score);
        const next = candidates[0]?.item;
        if (next) {
          focus(next);
          remembered.set(id, keyFor(next));
        }
      },
    };
    const unsubscribe = gamepadInput.subscribe(scope);
    const observer = new MutationObserver(() => {
      if (gamepadInput.owns(scope) && document.body.dataset.gamepad === 'true') ensureFocus();
    });
    observer.observe(host, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'hidden'],
    });
    return () => {
      observer.disconnect();
      unsubscribe();
    };
  }, [id, enabled, priority, restoreFocus]);

  return root;
}
