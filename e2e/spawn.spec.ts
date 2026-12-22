import { expect, type Page, type TestInfo } from '@playwright/test';
import { test } from './fixtures';

test.use({ realCountdown: true });
import { pieceCells } from '../packages/core/src/engine/pieces';
import type { E2ECheckpoint } from '../packages/web/src/app/testing/e2eDriver';
import { NEON_THEME, PILOT_COLORS } from '../packages/web/src/render/theme';
import { startLocalCoop, startMarathonWithSeed } from './harness';

const stress = process.env.NEONFALL_E2E_SPAWN_STRESS === '1';

interface SpawnCell {
  x: number;
  y: number;
  color: string;
}

async function openingBoard(page: Page) {
  const board = await page.evaluate(() => window.__neonfall?.snapshot?.boards[0] ?? null);
  expect(board).not.toBeNull();
  return board!;
}

async function advanceAndPaint(page: Page): Promise<E2ECheckpoint> {
  await expect.poll(() => page.evaluate(() => window.__neonfallE2E !== undefined), {
    message: 'Waiting for the isolated E2E coordinator to finish loading',
  }).toBe(true);
  return page.evaluate(async () => {
    const driver = window.__neonfallE2E;
    if (!driver) throw new Error('Spawn inspection requires the isolated E2E server');
    await driver.ready();
    const checkpoint = await driver.advance(1);
    await driver.painted(checkpoint);
    return checkpoint;
  });
}

async function spawnPixelsMatch(page: Page, cells: SpawnCell[], corrupt = false): Promise<boolean> {
  return page.evaluate(({ occupied, corrupt }) => {
    const canvas = document.querySelector('canvas');
    const ctx = canvas?.getContext('2d');
    const hook = window.__neonfall;
    if (!canvas || !ctx || !hook || hook.columnPixels <= 0) return false;
    const rect = canvas.getBoundingClientRect();
    const scale = canvas.width / rect.width;
    return occupied.every((cell, cellIndex) => {
      const x = Math.floor((hook.well.x + (cell.x + 0.5) * hook.columnPixels) * scale);
      const y = Math.floor((hook.well.y + (cell.y + 0.55) * hook.columnPixels) * scale);
      if (corrupt && cellIndex === 0) ctx.clearRect(x, y, 1, 1);
      const pixel = ctx.getImageData(x, y, 1, 1).data;
      const color = Number.parseInt(cell.color.slice(1), 16);
      const expected = [color >> 16, (color >> 8) & 255, color & 255];
      return expected.every((channel, index) => Math.abs(channel - pixel[index]!) < 55);
    });
  }, { occupied: cells, corrupt });
}

async function inspectSpawn(
  page: Page, testInfo: TestInfo, stage: string, dpr: number, checkpoint: E2ECheckpoint,
  board: Awaited<ReturnType<typeof openingBoard>>,
) {
  expect(board.tick).toBe(checkpoint.tick);
  const { visibleTop } = board.dimensions;
  const cells = board.pilots.flatMap((pilot, index) => {
    expect(pilot.active).not.toBeNull();
    const active = pilot.active!;
    expect(active.rotation).toBe(0);
    const occupied = pieceCells(active.type, active.rotation).map((cell) => ({
      x: active.x + cell.x, y: active.y + cell.y - visibleTop,
      color: board.pilots.length > 1 ? PILOT_COLORS[index]! : NEON_THEME.pieceColors[active.type],
    }));
    expect(occupied).toHaveLength(4);
    expect(Math.min(...occupied.map((cell) => cell.y))).toBe(0);
    expect(Math.max(...occupied.map((cell) => cell.y))).toBe(active.type === 'I' ? 0 : 1);
    return occupied;
  });

  // Sample the interiors of every occupied block, not badges, glow, or a null-renderer state.
  expect(await spawnPixelsMatch(page, cells)).toBe(true);
  if (stress) {
    expect(await spawnPixelsMatch(page, cells, true), 'A missing block pixel must fail even after a render receipt').toBe(false);
    await page.evaluate(async (checkpoint) => {
      const driver = window.__neonfallE2E!;
      const frame = await driver.painted(checkpoint);
      await driver.painted(checkpoint, frame.frame);
    }, checkpoint);
    expect(await spawnPixelsMatch(page, cells)).toBe(true);
  }

  const bounds = await page.evaluate(() => {
    const canvas = document.querySelector('canvas')!;
    const rect = canvas.getBoundingClientRect();
    const well = window.__neonfall!.well;
    return {
      x: rect.x + well.x, y: rect.y + well.y, width: well.width, height: well.height,
      scale: canvas.width / rect.width, dpr: window.devicePixelRatio,
      viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
    };
  });
  expect(bounds.dpr).toBe(dpr);
  expect(bounds.scale).toBeCloseTo(Math.min(dpr, 2), 1);
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(bounds.viewportWidth);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(bounds.viewportHeight);
  expect((await openingBoard(page)).pilots.map((pilot) => pilot.active))
    .toEqual(board.pilots.map((pilot) => pilot.active));
  await page.screenshot({ path: testInfo.outputPath(`${stage}.png`) });
  expect((await openingBoard(page)).tick).toBe(checkpoint.tick);
}

test('waits for delayed E2E bootstrap before inspecting the first spawn', async ({ page }, testInfo) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => url.pathname === '/src/app/testing/e2eDriver.ts', async (route) => {
    await gate;
    await route.continue();
  });
  try {
    await page.goto('/?e2e=1&renderer=canvas2d&testClock=manual');
    expect(await page.evaluate(() => window.__neonfallE2E !== undefined)).toBe(false);
    const inspection = Promise.all([
      advanceAndPaint(page),
      startMarathonWithSeed(page, 1),
    ]).then(
      ([checkpoint]) => ({ checkpoint, error: null }),
      (error: unknown) => ({ checkpoint: null, error }),
    );
    expect(await page.evaluate(() => ({ state: document.readyState, installed: window.__neonfallE2E !== undefined })))
      .toEqual({ state: 'complete', installed: false });
    release();
    const result = await inspection;
    if (!result.checkpoint) throw result.error;
    expect(result.checkpoint.tick).toBe(1);
    const board = await openingBoard(page);
    await inspectSpawn(page, testInfo, 'delayed-bootstrap-spawn', 1, result.checkpoint, board);
  } finally {
    release();
  }
});

for (const device of [
  { name: 'desktop', viewport: { width: 1440, height: 900 }, touch: false },
  { name: 'small-phone', viewport: { width: 320, height: 568 }, touch: true },
]) {
  for (const dpr of [1, 3]) {
    for (const coop of [false, true]) {
      test(`${device.name} ${coop ? 'co-op' : 'solo'} DPR ${dpr}: initial and hold spawn are fully painted in rows 1-2`, async ({
        browser, baseURL,
      }, testInfo) => {
        const seed = coop ? 4 : device.touch ? dpr === 1 ? 4 : 12345 : dpr === 1 ? 1 : 12;
        const context = await browser.newContext({
          baseURL: baseURL!, viewport: device.viewport, deviceScaleFactor: dpr,
          hasTouch: device.touch, isMobile: device.touch, reducedMotion: 'reduce', serviceWorkers: 'block',
        });
        try {
          const page = await context.newPage();
          await page.addInitScript((value) => {
            Math.random = () => (value + 0.25) / 0x7fffffff;
          }, seed);
          await page.goto('/?e2e=1&renderer=canvas2d&testClock=manual');
          const [initialCheckpoint] = await Promise.all([
            advanceAndPaint(page),
            coop ? startLocalCoop(page) : startMarathonWithSeed(page, seed),
          ]);
          expect(initialCheckpoint.tick).toBe(1);
          const stressSession = stress ? await context.newCDPSession(page) : null;
          if (stressSession) {
            await stressSession.send('Emulation.setCPUThrottlingRate', { rate: 6 });
            await page.evaluate(() => {
              const deadline = performance.now() + 4000;
              while (performance.now() < deadline) performance.now();
            });
          }
          const initial = await openingBoard(page);
          expect(initial.pilots).toHaveLength(coop ? 2 : 1);
          await inspectSpawn(page, testInfo, 'initial-spawn', dpr, initialCheckpoint, initial);
          if (stressSession) await stressSession.send('Emulation.setCPUThrottlingRate', { rate: 1 });

          const inputMark = await page.evaluate(() => window.__neonfallE2E!.markInput());
          await page.keyboard.press('ShiftRight');
          if (coop) await page.keyboard.press('KeyE');
          await page.evaluate(async ({ mark, coop }) => {
            const driver = window.__neonfallE2E!;
            await driver.input(mark, 'p1', 'hold');
            if (coop) await driver.input(mark, 'p2', 'hold');
          }, { mark: inputMark, coop });
          const heldCheckpoint = await advanceAndPaint(page);
          expect(heldCheckpoint.tick).toBe(2);
          const held = await openingBoard(page);
          expect(held.pilots.every((pilot) => pilot.holdLocked)).toBe(true);
          expect(held.pilots.map((pilot) => pilot.hold)).toEqual(initial.pilots.map((pilot) => pilot.active!.type));
          expect(held.pilots.map((pilot) => pilot.active?.type)).toEqual(initial.pilots.map((pilot) => pilot.next[0]!.type));
          expect(held.stats.score).toBe(0);
          expect(held.stats.piecesPlaced).toBe(0);
          await inspectSpawn(page, testInfo, 'hold-spawn', dpr, heldCheckpoint, held);
        } catch (error) {
          const page = context.pages()[0];
          if (page) {
            const diagnostics = await page.evaluate(() => window.__neonfallE2E?.diagnostics() ?? null).catch(() => null);
            await testInfo.attach('game-timeline', { body: JSON.stringify(diagnostics, null, 2), contentType: 'application/json' });
          }
          throw error;
        } finally {
          try {
            await test.step('Close spawn pages', () => Promise.all(context.pages().map((page) => page.close())));
          } finally {
            await test.step('Close spawn context', () => context.close());
          }
        }
      });
    }
  }
}
