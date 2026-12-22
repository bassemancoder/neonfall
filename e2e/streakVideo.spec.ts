import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, type Browser, type Page } from '@playwright/test';
import { test } from './fixtures';
import { startSolo, waitForPiece } from './harness';

async function open(browser: Browser, width: number, height: number): Promise<Page> {
  const context = await browser.newContext({
    baseURL: test.info().project.use.baseURL!,
    viewport: { width, height }, recordVideo: { dir: test.info().outputPath('raw'), size: { width, height } },
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    if (localStorage.getItem('neonfall.v1')) return;
    localStorage.setItem('neonfall.v1', JSON.stringify({
      settingsVersion: 2, settings: { music: false, sound: false, reduceMotion: 'off' },
    }));
  });
  await page.goto('/?e2e=1');
  return page;
}

async function startAces(page: Page) {
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
  await page.getByRole('button', { name: '2', exact: true }).click();
  await page.getByRole('button', { name: /^Versus One board/ }).click();
  for (const seat of [1, 2]) await page.getByRole('button', { name: `P${seat} CPU Ace`, exact: true }).click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await waitForPiece(page);
}

async function save(page: Page, name: string) {
  const video = page.video()!;
  await page.context().close();
  const path = test.info().outputPath(name);
  mkdirSync(dirname(path), { recursive: true });
  await video.saveAs(path);
  await video.delete();
}

test.describe.configure({ mode: 'serial' });

test('aces heat up', async ({ browser }) => {
  test.setTimeout(120_000);
  const page = await open(browser, 1280, 720);
  await startAces(page);
  await page.waitForTimeout(35_000);
  await save(page, '1-aces-heat-up-1280.webm');
});

test('aces heat up on a phone', async ({ browser }) => {
  test.setTimeout(120_000);
  const page = await open(browser, 390, 844);
  await startAces(page);
  await page.waitForTimeout(30_000);
  await save(page, '2-aces-heat-up-390.webm');
});

test('player heats up then cools down', async ({ browser }) => {
  test.setTimeout(120_000);
  const page = await open(browser, 1280, 720);
  await startSolo(page, 'Chill');
  await page.locator('canvas').last().focus();
  const offsets = [-4, 4, -2, 2, 0, -3, 3, -1, 1];
  const until = Date.now() + 5_500;
  for (let index = 0; Date.now() < until; index++) {
    const offset = offsets[index % offsets.length]!;
    for (let step = 0; step < Math.abs(offset); step++) await page.keyboard.press(offset < 0 ? 'ArrowLeft' : 'ArrowRight');
    await page.keyboard.press('Space');
    await page.waitForTimeout(220);
  }
  await expect(page.getByRole('heading', { name: 'Game over' })).toHaveCount(0);
  await page.waitForTimeout(10_000);
  await save(page, '3-player-in-and-out-1280.webm');
});
