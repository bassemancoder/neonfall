import { expect } from '@playwright/test';
import { test } from './fixtures';
import { match, openApp, readMatch, startSolo } from './harness';

test.describe('starting a game', () => {
  test('shows the menu, then plays', async ({ page }) => {
    await openApp(page);

    await expect(page.getByRole('heading', { name: 'Neonfall' })).toBeVisible();
    await expect(page.locator('[data-about-entry]')).toBeVisible();

    await startSolo(page, 'Marathon');

    const view = await match(page);
    expect(view.active).not.toBeNull();
    expect(view.finished).toBe(false);
    expect(view.status).toBe('playing');
  });

  test('advances on its own once playing', async ({ page }) => {
    await openApp(page);
    await startSolo(page);

    const start = (await match(page)).tick;
    await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(start + 20);
  });

  test('draws with the real renderer without console errors', async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (message) => {
      // The shard is not running here, and the menu is meant to survive that quietly.
      if (message.type() === 'error' && !message.text().includes('Failed to load resource')) {
        errors.push(message.text());
      }
    });
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto('/?e2e=1');
    await startSolo(page);

    await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(30);
    expect(errors).toEqual([]);
  });
});
