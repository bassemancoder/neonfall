import { expect } from '@playwright/test';
import { test } from './fixtures';
import {
  expectCanvasPixels,
  match,
  openApp,
  openSettingsSection,
  readMatch,
  startSolo,
} from './harness';

async function selectProjectedSolo(page: Parameters<typeof startSolo>[0]): Promise<void> {
  await page.getByRole('button', { name: /Single Player/ }).click();
  const blocks = page.getByRole('group', { name: 'Blocks', exact: true });
  await expect(blocks.getByRole('button', { name: '2D', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await blocks.getByRole('button', { name: 'Projected 3D', exact: true }).click();
  await expect(blocks.getByRole('button', { name: 'Projected 3D', exact: true })).toHaveAttribute('aria-pressed', 'true');
}

test('Controls exposes configurable Tilt bindings', async ({ page }) => {
  await openApp(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await openSettingsSection(page, 'controls');
  const label = page.getByText('Tilt (Projected 3D)', { exact: true });
  const row = label.locator('..');
  const key = row.getByRole('button').first();
  await expect(key).toHaveText('C');
  await expect(page.getByRole('button', { name: 'Tilt (Projected 3D) controller', exact: true })).toHaveText('RB');
  await key.click();
  await page.keyboard.press('KeyV');
  await expect(key).toHaveText('V');
});

test('projected blocks compose with solo Marathon, Tilt and Hold', async ({ page }) => {
  await page.addInitScript(() => { Math.random = () => 0.4242; });
  await page.goto('/?e2e=1');
  await selectProjectedSolo(page);
  await startSolo(page);

  const opening = await match(page);
  expect(opening.blockGeometry).toBe('projected3d');
  expect(opening.active?.projectedOrientation).toBe(0);
  const openingType = opening.active!.type;

  await page.keyboard.press('KeyC');
  await expect.poll(async () => (await readMatch(page))?.active?.projectedOrientation).not.toBe(0);
  await expectCanvasPixels(page);

  await page.keyboard.press('ShiftRight');
  await expect.poll(async () => (await readMatch(page))?.hold).toBe(openingType);
  expect((await match(page)).active?.projectedOrientation).toBe(0);
});

test('Local Play runs configured CPUs in projected matches', async ({ page }) => {
  await openApp(page);
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
  const blocks = page.getByRole('group', { name: 'Blocks', exact: true });
  const projected = blocks.getByRole('button', { name: 'Projected 3D', exact: true });
  await projected.click();
  await expect(projected).toHaveAttribute('aria-pressed', 'true');
  const cpu = page.getByRole('button', { name: 'P1 CPU Easy', exact: true });
  await expect(cpu).toBeEnabled();
  await cpu.click();
  await expect(projected).toBeEnabled();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect.poll(async () => (await readMatch(page))?.blockGeometry).toBe('projected3d');
  await expect.poll(async () => (await readMatch(page, 'p1'))?.piecesPlaced).toBeGreaterThan(0);
});
