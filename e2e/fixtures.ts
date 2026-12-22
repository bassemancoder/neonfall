import { test as base, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import { COUNTDOWN_SECONDS } from '../packages/web/src/app/session/resumeCountdown';

interface CountdownState {
  active: boolean;
  pending: Promise<void>;
  error: unknown;
}

const countdowns = new WeakMap<BrowserContext, CountdownState>();
const countdownTests = new WeakMap<TestInfo, Set<CountdownState>>();

export function hasFastCountdown(page: Page): boolean {
  return countdowns.has(page.context());
}

export async function prepareFastCountdown(context: BrowserContext): Promise<void> {
  const states = countdownTests.get(base.info());
  if (states) states.add(await installFastCountdown(context));
}

async function installFastCountdown(context: BrowserContext): Promise<CountdownState> {
  const existing = countdowns.get(context);
  if (existing) return existing;
  const state: CountdownState = { active: true, pending: Promise.resolve(), error: null };
  countdowns.set(context, state);
  context.once('close', () => { state.active = false; });
  await context.clock.install();
  await context.exposeBinding('__neonfallAdvanceCountdown', ({ page, frame }, token: string) => {
    state.pending = state.pending.then(async () => {
      try {
        if (!state.active || page.isClosed() || frame !== page.mainFrame()) return;
        const present = await frame.evaluate((token) =>
          document.querySelector(`[data-e2e-countdown="${token}"]`) !== null, token);
        if (!present) return;
        await context.clock.fastForward(COUNTDOWN_SECONDS * 1000);
        await context.clock.resume();
      } catch (error) {
        if (state.active && !page.isClosed()) state.error = error;
      }
    });
    return state.pending;
  });
  await context.addInitScript(() => {
    if (window !== window.top) return;
    const handled = new WeakSet<Element>();
    const inspect = () => {
      for (const element of document.querySelectorAll<HTMLElement>('[role="status"]')) {
        if (handled.has(element) || !/^Play begins in \d+ seconds?$/.test(element.textContent?.trim() ?? '')) continue;
        handled.add(element);
        const token = crypto.randomUUID();
        element.setAttribute('data-e2e-countdown', token);
        const advance = (window as unknown as {
          __neonfallAdvanceCountdown: (token: string) => Promise<void>;
        }).__neonfallAdvanceCountdown;
        void advance(token);
      }
    };
    new MutationObserver(inspect).observe(document, { childList: true, subtree: true });
    inspect();
  });
  return state;
}

export const test = base.extend<{ realCountdown: boolean; countdownPolicy: void }>({
  realCountdown: [false, { option: true }],
  countdownPolicy: [async ({ realCountdown }, use, testInfo) => {
    if (realCountdown || testInfo.tags.includes('@real-countdown')) {
      await use();
      return;
    }
    const states = new Set<CountdownState>();
    countdownTests.set(testInfo, states);
    try {
      await use();
    } finally {
      countdownTests.delete(testInfo);
      for (const state of states) state.active = false;
      await Promise.all([...states].map((state) => state.pending));
    }
    for (const state of states) {
      if (state.error !== null) throw state.error;
    }
  }, { auto: true }],
  context: async ({ context, countdownPolicy: _countdownPolicy }, use) => {
    await prepareFastCountdown(context);
    await use(context);
  },
});