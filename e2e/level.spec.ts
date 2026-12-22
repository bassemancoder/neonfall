import { expect } from '@playwright/test';
import { test } from './fixtures';
import { finishMatch, openApp, readMatch, startSolo } from './harness';

test.describe('the level readout', () => {
  test('is on screen while playing, and again when the run ends', async ({ page }) => {
    await openApp(page);
    await startSolo(page);

    // Beside the score during play, spelled out on the card afterwards.
    await expect(page.getByText(/^Lv \d+$/)).toBeVisible();

    await finishMatch(page);

    // The HUD keeps its own copy behind the card, so this is scoped to the card itself.
    const card = page
      .getByRole('region', { name: 'Player statistics', exact: true })
      .getByRole('article');
    const result = await page.evaluate(() => window.__neonfall!.snapshot!.outcome.results[0]!);
    await expect(card).toHaveCount(1);
    const level = card
      .locator('dl > div')
      .filter({ has: page.locator('dt').filter({ hasText: /^Level$/ }) });
    await expect(level.locator('dt')).toBeVisible();
    await expect(level.locator('dd')).toHaveText(String(result.level));
  });

  test('is a definition row on each multiplayer player card', async ({ page }) => {
    await openApp(page);
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Local/ }).click();
    await page.getByRole('button', { name: '2', exact: true }).click();
    await page.getByRole('button', { name: /^Versus War One board/ }).click();
    await page.getByRole('button', { name: 'Start' }).click();
    await expect
      .poll(async () => (await readMatch(page))?.active != null, { timeout: 15_000 })
      .toBe(true);

    await finishMatch(page);

    const results = await page.evaluate(() => {
      const { snapshot, localPlayerId } = window.__neonfall!;
      return [...snapshot!.outcome.results].sort(
        (left, right) =>
          Number(right.playerId === localPlayerId) - Number(left.playerId === localPlayerId),
      );
    });
    expect(results).toHaveLength(2);
    const region = page.getByRole('region', { name: 'Player statistics', exact: true });
    for (const [index, result] of results.entries()) {
      if (index > 0) await page.getByRole('button', { name: 'Next player', exact: true }).click();
      await expect(region.getByRole('article')).toHaveCount(1);
      const card = region.getByRole('article', { name: `${result.name} statistics`, exact: true });
      const row = card
        .locator('dl > div')
        .filter({ has: page.locator('dt').filter({ hasText: /^Level$/ }) });
      await expect(row.locator('dt')).toBeVisible();
      await expect(row.locator('dd')).toHaveText(String(result.level));
    }
  });
});
