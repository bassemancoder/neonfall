import { expect } from '@playwright/test';
import { test } from './fixtures';
import { dropPiece, finishMatch, match, openApp, startSolo, waitForPiece } from './harness';

test.describe('Blitz', () => {
  test('plays solo and keeps its records separate from Ultra after restart and reload', async ({ page }) => {
    await openApp(page, { seed: true });
    const ultra = { score: 9999, lines: 12, elapsedTicks: 7200, piecesPlaced: 50, at: 1 };
    await page.evaluate((run) => {
      const saved = JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}');
      localStorage.setItem('neonfall.v1', JSON.stringify({
        ...saved, bests: { ultra: run }, history: { ultra: [run, run] },
      }));
    }, ultra);
    await expect(page.getByRole('button', { name: /Single Player/ })).toContainText('Classic modes, Practice and Architect.');
    await startSolo(page, 'Blitz');
    expect(await page.evaluate(() => window.__neonfall?.snapshot?.gameMode)).toBe('blitz');
    await dropPiece(page);
    expect((await match(page)).score).toBeGreaterThan(0);

    await finishMatch(page);
    const completed = await page.evaluate(() => window.__neonfall!.snapshot!.boards[0]);
    expect(completed).toMatchObject({ status: 'gameOver', stats: { level: 1 } });
    expect(['blockOut', 'lockOut']).toContain(completed.endReason);
    expect(completed.stats.elapsedTicks).toBeLessThan(3600);
    await expect(page.getByRole('heading', { name: 'Game over', exact: true })).toBeVisible();
    await expect(page.locator('p').filter({ hasText: /^Blitz 1:00/ })).toBeVisible();
    await expect(page.getByText('Best', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Play again', exact: true }).click();
    await waitForPiece(page);
    expect(await page.evaluate(() => window.__neonfall?.snapshot?.gameMode)).toBe('blitz');
    await finishMatch(page);
    await expect.poll(() => page.evaluate(() =>
      JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').history?.blitz?.length,
    )).toBe(2);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}'));
    expect(saved.bests.ultra).toEqual(ultra);
    expect(saved.history.ultra).toEqual([ultra, ultra]);
    expect(saved.bests.blitz.score).toBe(Math.max(...saved.history.blitz.map((run: { score: number }) => run.score)));
    const recent = Math.round(saved.history.blitz.reduce((sum: number, run: { score: number }) => sum + run.score, 0) / 2);

    await page.reload();
    await page.getByRole('button', { name: /Single Player/ }).click();
    const blitz = page.getByRole('button', { name: /^Blitz 1:00/ });
    await expect(blitz).toContainText('One minute. Score as high as possible.');
    await expect(blitz).toContainText(`Best ${saved.bests.blitz.score.toLocaleString('en-US')}`);
    await expect(blitz).toContainText(`Recent ${recent.toLocaleString('en-US')}`);
    const ultraButton = page.getByRole('button', { name: /^Ultra 2:00/ });
    await expect(ultraButton).toContainText('Best 9,999');
    await expect(ultraButton).toContainText('Recent 9,999');
  });

  for (const matchMode of ['versus', 'coop'] as const) {
    test(`selects Blitz for local ${matchMode} and accepts both players' input`, async ({ page }) => {
      await openApp(page, { seed: true });
      await page.getByRole('button', { name: /Multiplayer/ }).click();
      await page.getByRole('button', { name: /^Local/ }).click();
      if (matchMode === 'coop') await page.getByRole('button', { name: /^Co-op One standard board/ }).click();
      const blitz = page.getByRole('button', { name: /^Blitz 1:00/ });
      await blitz.click();
      await expect(blitz).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('button', { name: /^Ultra 2:00/ })).toHaveAttribute('aria-pressed', 'false');
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      await waitForPiece(page);
      const initial = await page.evaluate(() => window.__neonfall!.snapshot!);
      expect(initial).toMatchObject({ gameMode: 'blitz', matchMode });
      expect(initial.boards).toHaveLength(matchMode === 'coop' ? 1 : 2);
      expect(initial.boards.flatMap((board) => board.pilots)).toHaveLength(2);
      await dropPiece(page);
      const secondPieces = () => page.evaluate(() =>
        window.__neonfall!.snapshot!.boards.flatMap((board) => board.pilots)[1].stats.piecesPlaced,
      );
      const before = await secondPieces();
      await page.keyboard.press('ShiftLeft');
      await expect.poll(secondPieces).toBe(before + 1);
      const playing = await page.evaluate(() => window.__neonfall!.snapshot!);
      expect(playing.finished).toBe(false);
      expect(playing.boards.every((board) => board.stats.level === 1)).toBe(true);
      expect(playing.boards.flatMap((board) => board.pilots).every((pilot) => pilot.stats.score > 0)).toBe(true);
      if (matchMode === 'coop') {
        await finishMatch(page);
        await expect(page.getByRole('heading', { name: 'Run over', exact: true })).toBeVisible();
        await expect(page.locator('p').filter({ hasText: /^Blitz 1:00/ })).toBeVisible();
        await expect(page.getByText('Best', { exact: true })).toHaveCount(0);
        const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}'));
        expect(saved.bests?.blitz).toBeUndefined();
        expect(saved.history?.blitz).toBeUndefined();
      }
    });
  }
});
