import { expect } from '@playwright/test';
import { test } from './fixtures';
import { finishMatch, hostRoom, joinRoom, readMatch, startRoom, waitForPiece } from './harness';

test('a party plays another round in the same room with fresh state', async ({ browser }) => {
  const alice = await browser.newPage();
  const bob = await browser.newPage();
  try {
    const code = await hostRoom(alice, 'RemHost');
    await joinRoom(bob, 'RemGuest', code);
    await expect(alice.getByRole('button', { name: 'Start match' })).toBeDisabled();
    await startRoom(alice, [bob]);
    await Promise.all([alice, bob].map(waitForPiece));
    const first = (await readMatch(alice))!.matchId;
    const owners = await Promise.all([alice, bob].map(async (page) => (await readMatch(page))?.localPlayerId));
    const canvases = await Promise.all([alice, bob].map((page) => page.locator('canvas').elementHandle()));
    await finishMatch(alice);
    await expect(alice.getByRole('heading', { name: 'Match over', exact: true })).toBeVisible();
    await expect(bob.getByRole('button', { name: 'Waiting for host' })).toBeDisabled();
    await alice.getByRole('button', { name: 'Back to lobby', exact: true }).click();
    for (const page of [alice, bob]) {
      await expect(page.getByRole('heading', { name: 'Lobby' })).toBeVisible();
      await expect(page.locator('button[title="Copy code"]')).toHaveText(code);
      await expect(page.getByRole('button', { name: 'Ready', exact: true })).toBeVisible();
    }
    await startRoom(alice, [bob]);
    await expect.poll(async () => (await readMatch(alice))?.matchId).not.toBe(first);
    await waitForPiece(alice);
    const second = (await readMatch(alice))!;
    expect(second.filled).toBe(0);
    expect(second.score).toBe(0);
    expect(second.finished).toBe(false);
    await expect.poll(async () => (await readMatch(bob))?.matchId).toBe(second.matchId);
    await waitForPiece(bob);

    for (const [index, page] of [alice, bob].entries()) {
      const previousCanvas = canvases[index]!;
      expect(previousCanvas).not.toBeNull();
      expect(await previousCanvas.evaluate((canvas) => canvas.isConnected)).toBe(false);
      await previousCanvas.dispose();
      const owner = (await readMatch(page))!.localPlayerId;
      expect(owner).toBe(owners[index]);
      expect(owner).not.toBeNull();
      const x = await page.evaluate((playerId) =>
        window.__neonfall?.snapshot?.boards.flatMap((board) => board.pilots)
          .find((pilot) => pilot.playerId === playerId)?.active?.x,
      owner);
      expect(x).toBeDefined();
      await page.keyboard.press('ArrowLeft');
      // Both peers must see the new session's input reach the existing room.
      for (const observer of [alice, bob]) {
        await expect.poll(() => observer.evaluate((playerId) =>
          window.__neonfall?.snapshot?.boards.flatMap((board) => board.pilots)
            .find((pilot) => pilot.playerId === playerId)?.active?.x,
        owner)).toBe(x! - 1);
      }
    }
  } finally {
    await alice.close();
    await bob.close();
  }
});
