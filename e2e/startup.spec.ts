import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';

test.use({ realCountdown: true });
import { readMatch, waitForPiece } from './harness';

const WORKER = '**/matchWorker.ts*';

async function startWideCoop(page: Page): Promise<void> {
  await page.goto('/?e2e=1');
  await page.getByRole('button', { name: /^Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
  await page.getByRole('button', { name: /^Co-op Wide/ }).click();
  await page.getByRole('button', { name: /^Start$/ }).click();
}

test('waits for the opening board before starting the countdown', async ({ page }) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(WORKER, async (route) => {
    await gate;
    await route.continue();
  });
  try {
    await startWideCoop(page);
    await expect(page.getByRole('heading', { name: 'Starting game' })).toBeVisible();
    // Longer than the countdown: a slow worker must not leave only a Menu button.
    await page.waitForTimeout(3500);
    await expect(page.getByRole('heading', { name: 'Starting game' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Menu', exact: true })).toHaveCount(0);
    expect(await readMatch(page)).toBeNull();
    release();
    await expect(page.getByRole('status')).toContainText('Play begins');
    expect((await readMatch(page))?.tick).toBe(0);
    await waitForPiece(page);
    await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();
  } finally {
    release();
  }
});

test('shows a retryable error instead of a blank screen when the worker fails to load', async ({ page }) => {
  await page.route(WORKER, (route) => route.abort());
  await startWideCoop(page);
  await expect(page.getByRole('alert')).toContainText('The game could not start.');
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toHaveCount(0);
  expect(await readMatch(page)).toBeNull();

  await page.unroute(WORKER);
  await page.getByRole('button', { name: 'Try again' }).click();
  await waitForPiece(page);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.__neonfall?.snapshot?.boards[0]?.dimensions.width)).toBe(20);
  expect(await page.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
    const context = canvas.getContext('2d');
    if (!context) return false;
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    return pixels.some((value, index) => index % 4 !== 3 && value > 40);
  })).toBe(true);
});

test('can leave a game that is still loading', async ({ page }) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(WORKER, async (route) => {
    await gate;
    await route.continue();
  });
  try {
    await startWideCoop(page);
    await expect(page.getByRole('heading', { name: 'Starting game' })).toBeVisible();
    await page.getByRole('button', { name: 'Quit to menu' }).click();
    await expect(page.getByRole('heading', { name: 'Local Play', exact: true })).toBeVisible();
    release();
    await page.unrouteAll({ behavior: 'wait' });
    await startWideCoop(page);
    await waitForPiece(page);
    await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();
  } finally {
    release();
  }
});
