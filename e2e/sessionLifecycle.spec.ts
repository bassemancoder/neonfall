import { expect, type ElementHandle, type Page } from '@playwright/test';
import { test } from './fixtures';

test.use({ realCountdown: true });
import {
  columnPixels,
  dropPiece,
  finishMatch,
  match,
  openApp,
  playCentre,
  readMatch,
  resumeMatch,
  startSolo,
  Touch,
  waitForPiece,
  waitForTick,
} from './harness';

const WORKER_HISTORY = 'neonfall.e2e.worker-lifecycle';

interface WorkerEvent {
  worker: number;
  type: 'start' | 'terminate';
}

interface RoundResources {
  worker: number;
  canvas: ElementHandle;
}

async function observeWorkers(page: Page): Promise<void> {
  await page.addInitScript((key) => {
    const identities = new WeakMap<Worker, number>();
    const history: WorkerEvent[] = [];
    let nextIdentity = 0;
    const record = (worker: Worker, type: WorkerEvent['type']) => {
      let identity = identities.get(worker);
      if (identity === undefined) {
        identity = ++nextIdentity;
        identities.set(worker, identity);
      }
      history.push({ worker: identity, type });
      sessionStorage.setItem(key, JSON.stringify(history));
    };
    const postMessage = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (
      message: unknown,
      options?: Transferable[] | StructuredSerializeOptions,
    ): void {
      if (message !== null && typeof message === 'object' && 'type' in message && message.type === 'start') {
        record(this, 'start');
      }
      Reflect.apply(postMessage, this, options === undefined ? [message] : [message, options]);
    };
    const terminate = Worker.prototype.terminate;
    Worker.prototype.terminate = function (): void {
      record(this, 'terminate');
      terminate.call(this);
    };
  }, WORKER_HISTORY);
}

async function workerHistory(page: Page): Promise<WorkerEvent[]> {
  return page.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? '[]'), WORKER_HISTORY);
}

async function roundResources(page: Page): Promise<RoundResources> {
  const history = await workerHistory(page);
  const terminated = new Set(history.filter((event) => event.type === 'terminate').map((event) => event.worker));
  const started = history.filter((event) => event.type === 'start').map((event) => event.worker);
  // StrictMode may start and dispose extra sessions, but no worker may own two rounds.
  expect(new Set(started).size, 'every start must belong to a new worker').toBe(started.length);
  const live = started.filter((worker) => !terminated.has(worker));
  expect(live, 'only the current started worker remains alive').toHaveLength(1);
  const canvas = await page.locator('canvas').elementHandle();
  expect(canvas).not.toBeNull();
  return { worker: live[0]!, canvas: canvas! };
}

async function expectFreshRound(page: Page, previous: RoundResources): Promise<RoundResources> {
  await expect.poll(() => previous.canvas.evaluate((canvas) => canvas.isConnected)).toBe(false);
  await waitForPiece(page);
  await waitForTick(page);
  const next = await roundResources(page);
  expect(next.worker).not.toBe(previous.worker);
  expect(await workerHistory(page)).toContainEqual({ worker: previous.worker, type: 'terminate' });
  expect(await next.canvas.evaluate((canvas) => canvas.isConnected)).toBe(true);
  expect(await match(page)).toMatchObject({
    finished: false,
    score: 0,
    lines: 0,
    piecesPlaced: 0,
    filled: 0,
    hold: null,
    holdLocked: false,
    active: { rotation: 0 },
  });
  await previous.canvas.dispose();
  return next;
}

async function savedSettings(page: Page): Promise<unknown> {
  return page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').settings);
}

test.describe('fresh local sessions', () => {
  test.beforeEach(async ({ page }) => {
    await observeWorkers(page);
    await openApp(page, { seed: true });
    await startSolo(page);
  });

  test('KeyR and Play again repeatedly replace the worker and canvas while keeping settings', async ({ page }) => {
    test.setTimeout(60_000);
    let resources = await roundResources(page);
    await page.keyboard.press('Escape');
    const effects = page.getByRole('switch', { name: 'Sound effects', exact: true });
    await expect(effects).toBeChecked();
    await effects.uncheck();
    const settings = await savedSettings(page);
    expect(settings).toMatchObject({ sound: false });
    await resumeMatch(page);

    for (const restart of ['KeyR', 'Play again', 'KeyR']) {
      await page.keyboard.press('ShiftRight');
      await expect.poll(async () => (await readMatch(page))?.hold).not.toBeNull();
      await dropPiece(page);
      expect((await match(page)).piecesPlaced).toBeGreaterThan(0);
      expect((await match(page)).score).toBeGreaterThan(0);

      if (restart === 'Play again') {
        await finishMatch(page);
        await page.getByRole('button', { name: 'Play again', exact: true }).click();
      } else {
        await page.keyboard.press(restart);
      }

      resources = await expectFreshRound(page, resources);
      expect(await savedSettings(page)).toEqual(settings);
    }

    await page.keyboard.press('Escape');
    await expect(effects).not.toBeChecked();
    await resources.canvas.dispose();
  });

  test('held keyboard direction and soft drop do not enter the replacement session', async ({ page }) => {
    const resources = await roundResources(page);
    const spawnX = (await match(page)).active!.x;
    await page.keyboard.down('ArrowLeft');
    await page.keyboard.down('ArrowDown');
    try {
      await expect.poll(async () => (await readMatch(page))?.score ?? 0).toBeGreaterThan(0);
      await expect.poll(async () => (await readMatch(page))?.active?.x).toBeLessThan(spawnX);
      await page.keyboard.press('KeyR');
      const next = await expectFreshRound(page, resources);
      const fresh = await match(page);

      // Keep both physical keys down well beyond DAS and one gravity step.
      await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(fresh.tick + 60);
      expect(await match(page)).toMatchObject({
        score: 0,
        filled: 0,
        active: { x: spawnX, rotation: 0 },
      });
      await next.canvas.dispose();
    } finally {
      await page.keyboard.up('ArrowLeft');
      await page.keyboard.up('ArrowDown');
    }

    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(spawnX + 1);
    await page.keyboard.down('ArrowDown');
    try {
      await expect.poll(async () => (await readMatch(page))?.score ?? 0).toBeGreaterThan(0);
    } finally {
      await page.keyboard.up('ArrowDown');
    }
  });
});

test.describe('fresh touch sessions', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('a finger held through the entire restart cannot act on the new canvas', async ({ page }) => {
    await observeWorkers(page);
    await openApp(page, { seed: true });
    await startSolo(page);
    const resources = await roundResources(page);
    const touch = await Touch.open(page);
    const centre = await playCentre(page);
    const col = await columnPixels(page);
    const across = { x: centre.x + col * 2, y: centre.y };
    const initialX = (await match(page)).active!.x;

    await touch.down(centre);
    let fingerHeld = true;
    try {
      await touch.stroke(centre, across, 4, 25);
      await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(initialX + 2);
      await page.keyboard.press('KeyR');
      const next = await expectFreshRound(page, resources);
      const fresh = await match(page);

      // The old contact continues moving only after the new countdown has completed.
      await touch.stroke(across, { x: centre.x - col * 2, y: centre.y }, 6, 25);
      await touch.stroke(
        { x: centre.x - col * 2, y: centre.y },
        { x: centre.x - col * 2, y: centre.y - 150 },
        5,
        2,
      );
      await touch.up();
      fingerHeld = false;
      await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(fresh.tick + 30);
      expect(await match(page)).toMatchObject({
        score: 0,
        piecesPlaced: 0,
        filled: 0,
        hold: null,
        active: { x: fresh.active!.x, rotation: fresh.active!.rotation },
      });
      await next.canvas.dispose();

      const newCentre = await playCentre(page);
      const newCol = await columnPixels(page);
      await touch.down(newCentre);
      fingerHeld = true;
      await touch.stroke(newCentre, { x: newCentre.x + newCol * 2, y: newCentre.y }, 4, 25);
      await touch.up();
      fingerHeld = false;
      await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(fresh.active!.x + 2);
      await touch.tap(newCentre);
      await expect.poll(async () => (await readMatch(page))?.active?.rotation)
        .toBe((fresh.active!.rotation + 1) % 4);
    } finally {
      if (fingerHeld) await touch.up();
    }
  });
});
