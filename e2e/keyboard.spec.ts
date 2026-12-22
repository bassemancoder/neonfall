import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import { pieceCells } from '../packages/core/src/engine/pieces';
import { NEON_THEME } from '../packages/web/src/render/theme';
import { dropPiece, leaveSettings, match, openApp, openSettingsSection, readMatch, resumeMatch, startLocalCoop, startMarathonWithSeed, startSolo, waitForTick } from './harness';

/**
 * Horizontal position and rotation are the assertions of choice: level-one gravity is
 * 0.8s per cell, so they hold still long enough to be checked, while `y` does not.
 */
test.describe('keyboard controls', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.install();
    await openApp(page);
    await startSolo(page, 'Marathon', { fastCountdown: true });
  });

  test('moves the piece left and right', async ({ page }) => {
    const start = (await match(page)).active!.x;

    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(start - 2);

    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(start - 1);
  });

  test('stops at the wall rather than leaving the board', async ({ page }) => {
    const active = (await rotationPilot(page)).active!;
    const wall = 0 - Math.min(...pieceCells(active.type, active.rotation).map(cell => cell.x));
    for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowLeft');

    await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(wall);
    await page.keyboard.press('ArrowLeft');
    await waitForTick(page);
    expect((await match(page)).active!.x).toBe(wall);
    expect(wall).toBeGreaterThanOrEqual(-1);
  });

  test('rotates both ways', async ({ page }) => {
    const start = (await match(page)).active!.rotation;

    await page.keyboard.press('KeyX');
    await expect.poll(async () => (await readMatch(page))?.active?.rotation).toBe((start + 1) % 4);

    await page.keyboard.press('KeyZ');
    await expect.poll(async () => (await readMatch(page))?.active?.rotation).toBe(start);
  });

  test('hard drops to the floor, locking the piece and spawning the next', async ({ page }) => {
    const before = await match(page);
    const spawnDepth = before.active!.y;

    await page.keyboard.press('Space');

    await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBe(before.filled + 4);

    const after = await match(page);
    expect(after.lowestRow).toBe(after.height - 1);
    expect(after.score).toBeGreaterThan(before.score);
    // A fresh piece is back at spawn depth rather than still sitting on the floor.
    expect(after.active!.y).toBeLessThanOrEqual(spawnDepth + 1);
  });

  test('soft drops while the key is held', async ({ page }) => {
    const before = await match(page);

    await page.keyboard.down('ArrowDown');
    await expect.poll(async () => (await readMatch(page))?.active?.y ?? 0).toBeGreaterThan(
      before.active!.y + 3,
    );
    await page.keyboard.up('ArrowDown');
  });

  test('holds a piece, and refuses a second hold before it locks', async ({ page }) => {
    expect((await match(page)).hold).toBeNull();

    await page.keyboard.press('ShiftRight');
    await expect.poll(async () => (await readMatch(page))?.hold).not.toBeNull();

    const held = (await match(page)).hold;
    await page.keyboard.press('ShiftRight');
    await expect.poll(async () => (await readMatch(page))?.holdLocked).toBe(true);
    expect((await match(page)).hold).toBe(held);
  });

  test('pauses on Escape and resumes from the overlay', async ({ page }) => {
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Paused' })).toBeVisible();

    const frozen = (await match(page)).tick;
    await page.waitForTimeout(400);
    expect((await match(page)).tick).toBe(frozen);

    // Escape only pauses; resuming is the overlay's job.
    await resumeMatch(page);
    await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(frozen);
  });

  test('identify does not disturb the piece it points at', async ({ page }) => {
    const before = (await match(page)).active!;

    await page.keyboard.down('Slash');
    await page.waitForTimeout(250);
    await page.keyboard.up('Slash');

    const after = (await match(page)).active!;
    expect(after.x).toBe(before.x);
    expect(after.rotation).toBe(before.rotation);
  });
});

test.describe('identify in local co-op', () => {
  test('lights one name while held, and only that one', async ({ page }) => {
    await openApp(page);
    await startLocalCoop(page);

    const firstName = page.getByText('Player 1', { exact: true });
    const secondName = page.getByText('Player 2', { exact: true });
    await expect(firstName).toBeVisible();
    await expect(secondName).toBeVisible();
    await expect(firstName).toHaveCSS('text-shadow', 'none');
    await expect(secondName).toHaveCSS('text-shadow', 'none');

    await page.keyboard.down('Slash');
    await expect(firstName).not.toHaveCSS('text-shadow', 'none');
    await expect(secondName).toHaveCSS('text-shadow', 'none');

    await page.keyboard.up('Slash');
    await expect(firstName).toHaveCSS('text-shadow', 'none');
    await expect(secondName).toHaveCSS('text-shadow', 'none');
  });
});

async function rotationPilot(page: Page) {
  return page.evaluate(() => window.__neonfall!.snapshot!.boards[0].pilots[0]);
}

async function expectPaintedRotation(page: Page) {
  const pilot = await rotationPilot(page);
  const active = pilot.active!;
  const cells = pieceCells(active.type, active.rotation);
  await expect.poll(() => page.evaluate(({ offsets, color, type, rotation }) => {
    const canvas = document.querySelector('canvas');
    const context = canvas?.getContext('2d');
    const hook = window.__neonfall;
    if (!canvas || !context || !hook?.snapshot || hook.columnPixels <= 0) return false;
    const scale = canvas.width / canvas.getBoundingClientRect().width;
    const board = hook.snapshot.boards[0];
    const current = board.pilots[0].active;
    if (!current || current.type !== type || current.rotation !== rotation) return false;
    const { visibleTop } = board.dimensions;
    const occupied = offsets.map((cell) => ({ x: current.x + cell.x, y: current.y + cell.y }))
      .filter((cell) => cell.y >= visibleTop);
    const value = Number.parseInt(color.slice(1), 16);
    const expected = [value >> 16, (value >> 8) & 255, value & 255];
    return occupied.length >= 3 && occupied.every((cell) => {
      const column = Math.floor((hook.well.x + (cell.x + 0.5) * hook.columnPixels) * scale);
      const row = Math.floor((hook.well.y + (cell.y - visibleTop + 0.55) * hook.columnPixels) * scale);
      const pixel = context.getImageData(column, row, 1, 1).data;
      return expected.every((channel, index) => Math.abs(channel - pixel[index]!) < 55);
    });
  }, { offsets: cells, color: NEON_THEME.pieceColors[active.type], type: active.type, rotation: active.rotation }), {
    timeout: 1_500, intervals: [16, 32, 50],
  }).toBe(true);
}

for (const width of [1440, 390, 320]) {
  for (const [type, seed] of [['Z', 2], ['S', 6], ['I', 14]] as const) {
    test(`stable rotation: ${type} persists and lands in the same columns at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 740 });
      await page.goto('/?e2e=1&renderer=canvas2d');
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await openSettingsSection(page, 'gameplay');
      const modes = page.getByRole('group', { name: 'Rotation mode', exact: true });
      await expect(modes.getByRole('button', { name: 'Standard (SRS)', exact: true })).toHaveAttribute('aria-pressed', 'true');
      const stable = modes.getByRole('button', { name: 'Stable alignment', exact: true });
      await stable.focus();
      await page.keyboard.press('Enter');
      await expect(stable).toHaveAttribute('aria-pressed', 'true');
      for (const control of await modes.getByRole('button').all()) {
        const bounds = await control.boundingBox();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
        expect(await control.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      }
      if (type === 'Z') await page.screenshot({ path: testInfo.outputPath('rotation-settings.png') });
      await page.reload();
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await openSettingsSection(page, 'gameplay');
      await expect(stable).toHaveAttribute('aria-pressed', 'true');
      await leaveSettings(page);
      await startMarathonWithSeed(page, seed);
      await waitForTick(page);
      expect((await rotationPilot(page)).active!.type).toBe(type);
      const columns = (pilot: Awaited<ReturnType<typeof rotationPilot>>) =>
        pieceCells(pilot.active!.type, pilot.active!.rotation).map((cell) => pilot.active!.x + cell.x).sort();
      await page.keyboard.press('KeyX');
      await expect.poll(async () => (await rotationPilot(page)).active!.rotation).toBe(1);
      const first = await rotationPilot(page);
      await expectPaintedRotation(page);
      await page.screenshot({ path: testInfo.outputPath('first-vertical.png') });
      for (const rotation of [2, 3]) {
        await page.keyboard.press('KeyX');
        await expect.poll(async () => (await rotationPilot(page)).active!.rotation).toBe(rotation);
      }
      const third = await rotationPilot(page);
      expect(columns(third)).toEqual(columns(first));
      expect(third.ghostY).toBe(first.ghostY);
      await expectPaintedRotation(page);
      await page.screenshot({ path: testInfo.outputPath('third-vertical.png') });
      const landing = pieceCells(type, third.active!.rotation).map((cell) => ({
        x: third.active!.x + cell.x, y: third.ghostY + cell.y,
      }));
      await dropPiece(page);
      expect(await page.evaluate((cells) => {
        const board = window.__neonfall!.snapshot!.boards[0];
        return cells.every((cell) => board.cells[cell.y * board.dimensions.width + cell.x] !== 0);
      }, landing)).toBe(true);

      if (type === 'Z' && width === 1440) {
        await page.goto('/?e2e=1&renderer=canvas2d');
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await openSettingsSection(page, 'gameplay');
        await modes.getByRole('button', { name: 'Standard (SRS)', exact: true }).click();
        await leaveSettings(page);
        await startMarathonWithSeed(page, seed);
        await waitForTick(page);
        await page.keyboard.press('KeyX');
        await expect.poll(async () => (await rotationPilot(page)).active!.rotation).toBe(1);
        const standardFirst = await rotationPilot(page);
        for (const rotation of [2, 3]) {
          await page.keyboard.press('KeyX');
          await expect.poll(async () => (await rotationPilot(page)).active!.rotation).toBe(rotation);
        }
        expect(columns(await rotationPilot(page))).toEqual(columns(standardFirst).map((column) => column - 1));
      }
    });
  }
}
