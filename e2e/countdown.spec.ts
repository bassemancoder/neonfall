import { expect } from '@playwright/test';
import { test } from './fixtures';
import { match, openApp, readMatch, restartLocalMatch, resumeMatch, startSolo, Touch, waitForPiece, waitForTick } from './harness';

/** How long to sit still and confirm nothing moved. Well inside the three second count. */
const HELD_MS = 500;

test('fast test setup advances local startup, resume and restart but retains gameplay', async ({ page }) => {
  await openApp(page, { seed: true });
  await expect(Touch.open(page)).rejects.toThrow('Controlled touch timestamps require realCountdown');
  const expectFastCountdown = async (action: () => Promise<void>) => {
    const browserBefore = await page.evaluate(() => performance.now());
    const wallBefore = performance.now();
    await action();
    const elapsed = performance.now() - wallBefore;
    const browserElapsed = await page.evaluate((before) => performance.now() - before, browserBefore);
    expect(browserElapsed - elapsed).toBeGreaterThan(2500);
    await waitForTick(page);
    expect((await match(page)).active).not.toBeNull();
  };
  await expectFastCountdown(() => startSolo(page));
  const opening = await match(page);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(opening.active!.x - 1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
  const paused = await match(page);
  await expectFastCountdown(() => resumeMatch(page));
  expect((await match(page)).active!.x).toBe(paused.active!.x);
  await expectFastCountdown(() => restartLocalMatch(page, () => page.keyboard.press('KeyR')));
  expect(await match(page)).toMatchObject({ score: 0, filled: 0, piecesPlaced: 0, hold: null });
});

test.describe('the count before play begins', () => {
  test.use({ realCountdown: true });
  for (const width of [320, 1440]) {
    test(`keeps startup and resume on time with slow frames and pending audio at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 800 });
      await page.addInitScript(() => {
        window.requestAnimationFrame = (callback) => window.setTimeout(() => callback(performance.now()), 250);
        window.cancelAnimationFrame = (handle) => window.clearTimeout(handle);
      });
      let release = () => {};
      let audioRequests = 0;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      await page.route(/\/(music|sfx)\/[^/]+\.mp3(?:\?.*)?$/, async (route) => {
        audioRequests++;
        await gate;
        await route.continue();
      });

      try {
        await page.goto('/?e2e=1');
        await page.getByRole('button', { name: /Single Player/ }).click();
        await page.locator('button[aria-describedby="solo-marathon-eligibility"]').click();
        const countdown = page.getByRole('status').filter({ hasText: 'Play begins' });
        await expect(countdown).toBeVisible();
        await expect.poll(() => audioRequests).toBeGreaterThan(0);
        expect((await match(page)).tick).toBe(0);
        const durations: Record<string, number> = {};

        for (const phase of ['startup', 'resume']) {
          if (phase === 'resume') {
            await page.keyboard.press('Escape');
            await page.getByRole('button', { name: 'Resume', exact: true }).click();
            await expect(countdown).toBeVisible();
          }
          const held = (await match(page)).tick;
          const began = await page.evaluate(() => performance.now());
          await expect(countdown).toHaveCount(0, { timeout: 4500 });
          durations[phase] = await page.evaluate((began) => performance.now() - began, began);
          expect(durations[phase]).toBeLessThan(4500);
          await waitForPiece(page);
          await waitForTick(page);
          expect((await match(page)).tick).toBeGreaterThan(held);
        }

        await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();
        await expect.poll(() => page.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
          const context = canvas.getContext('2d');
          if (!context) return false;
          return context.getImageData(0, 0, canvas.width, canvas.height).data
            .some((value, index) => index % 4 !== 3 && value > 40);
        })).toBe(true);
        await testInfo.attach('countdown-durations-ms', {
          body: JSON.stringify(durations), contentType: 'application/json',
        });
        await page.screenshot({ path: testInfo.outputPath(`slow-frames-${width}.png`) });
      } finally {
        release();
      }
    });
  }

  test('holds the first piece of a new match until the count clears', async ({ page }) => {
    await openApp(page);
    await page.getByRole('button', { name: /Single Player/ }).click();
    await page.locator('button[aria-describedby="solo-marathon-eligibility"]').click();

    // The well is published straight away, so there is something to look at while waiting.
    await expect.poll(async () => (await readMatch(page)) !== null).toBe(true);

    // But the clock has not started, so nothing is falling in it yet.
    const opening = await match(page);
    expect(opening.tick).toBe(0);
    expect(opening.active).toBeNull();

    await waitForPiece(page);
    expect((await match(page)).tick).toBeGreaterThan(0);
  });

  test('leaves the board on show, with the menu gone, while it counts', async ({ page }) => {
    await openApp(page);
    await startSolo(page);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Resume', exact: true }).click();

    // The menu is out of the way immediately: the point is to read the stack.
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Menu', exact: true })).toHaveCount(0);
    await expect(page.getByRole('status')).toContainText('Play begins');
  });

  test('keeps the piece still until the count clears', async ({ page }) => {
    await openApp(page);
    await startSolo(page);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Resume', exact: true }).click();

    const held = (await match(page)).tick;
    await page.waitForTimeout(HELD_MS);
    expect((await match(page)).tick).toBe(held);

    // And then play begins on its own, without anything else being pressed.
    await waitForTick(page);
  });

  /**
   * The interesting case: mid-count the match is already held, so a pause that only guards
   * against pausing twice would quietly do nothing and drop the player into a live board.
   */
  test('puts the menu back when paused mid-count, and stays held', async ({ page }) => {
    await openApp(page);
    await startSolo(page);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveCount(0);

    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();

    const held = (await match(page)).tick;
    await page.waitForTimeout(HELD_MS);
    expect((await match(page)).tick).toBe(held);

    // And the way out is still the same one.
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await waitForTick(page);
  });
});
