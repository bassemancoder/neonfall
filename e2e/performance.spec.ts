import { devices, expect } from '@playwright/test';
import { test } from './fixtures';

test.use({ realCountdown: true });
import type * as RendererModule from '../packages/web/src/render/canvas2d/Canvas2DRenderer';
import { columnPixels, expectGameplayHeader, match, playCentre, readMatch, startSolo, Touch } from './harness';

test.use({ ...devices['Pixel 7'] });

test('normal play has no performance diagnostics', async ({ page }) => {
  await page.goto('/?e2e=1');
  await startSolo(page);
  await expect(page.getByRole('region', { name: 'Performance diagnostics' })).toHaveCount(0);
});

test('phone diagnostics measure real swipes, freeze on pause, reset, and clean up', async ({ page }, testInfo) => {
  await page.goto('/?e2e=1&debug=perf');
  await startSolo(page);
  const panel = page.getByRole('region', { name: 'Performance diagnostics' });
  await expect(panel).toHaveCount(1);
  await expect(panel).toContainText('PERF | playing');
  await expect(panel.getByRole('link')).toHaveCount(0);
  await expect(panel).toContainText(/FPS \d+\.\d/);
  await expect(panel).toContainText('Callback p95');
  await expect(panel).toContainText('Timer late');
  await expect(panel).toContainText('First 5s');
  await expect(panel).toContainText('browser tab');
  const before = await match(page);
  const touch = await Touch.open(page);
  const centre = await playCentre(page);
  const column = await columnPixels(page);
  await touch.down(centre);
  await touch.stroke(centre, { x: centre.x + column * 2.2, y: centre.y }, 6, 25);
  await touch.up();
  await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(before.active!.x + 2);
  await expect(panel).toContainText(/touch dispatch p95 \d+\.\dms/);
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await expect(panel).toContainText('frozen');
  const frozen = await panel.innerText();
  await page.waitForTimeout(1100);
  await expect(panel).toHaveText(frozen, { useInnerText: true });
  const bounds = await panel.boundingBox();
  const viewport = page.viewportSize()!;
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport.height);
  await page.screenshot({ path: testInfo.outputPath('phone-performance.png') });
  await panel.getByRole('button', { name: 'Reset stats' }).click();
  await expect(panel).toContainText('Samples: 0 frames, 0 touch events');
  await expect(panel).toContainText('First 5s partial | FPS -- | max --ms');
  await expect(panel).toContainText('Worst +--s: --ms');
  await page.getByRole('button', { name: 'Quit to menu', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await startSolo(page);
  await expect(panel).toHaveCount(1);
  await expect(panel).toContainText('PERF | playing');
});

test.describe('retained startup diagnostics', () => {
  test.use({
    deviceScaleFactor: 1.25, isMobile: false, hasTouch: false,
    userAgent: devices['Desktop Chrome'].userAgent,
  });

  for (const { viewport, drawStall } of [
    { viewport: { width: 320, height: 720 }, drawStall: true },
    { viewport: { width: 390, height: 844 }, drawStall: false },
    { viewport: { width: 1536, height: 826 }, drawStall: false },
  ]) {
    test(`keeps a ${drawStall ? 'drawing' : 'main-thread'} stall after the live window at ${viewport.width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      await page.goto('/?e2e=1&debug=perf');
      if (drawStall) {
        await page.evaluate(async () => {
          const rendererPath = '/src/render/canvas2d/Canvas2DRenderer.ts';
          const { Canvas2DRenderer }: typeof RendererModule = await import(rendererPath);
          const render = Canvas2DRenderer.prototype.render;
          let stalled = false;
          Canvas2DRenderer.prototype.render = function (this: InstanceType<typeof Canvas2DRenderer>, frame) {
            if (!stalled && frame.boards[0]?.snapshot.tick > 0) {
              stalled = true;
              const deadline = performance.now() + 250;
              while (performance.now() < deadline) performance.now();
            }
            render.call(this, frame);
          };
        });
      }
      await startSolo(page);
      const panel = page.getByRole('region', { name: 'Performance diagnostics' });
      await expect(panel).toContainText('PERF | playing');
      if (!drawStall) {
        await page.evaluate(() => {
          const deadline = performance.now() + 350;
          while (performance.now() < deadline) performance.now();
        });
      }
      const first = panel.getByText(/^First 5s /);
      const peaks = panel.getByText(/^Start max CPU /);
      await expect(first).toContainText('kept', { timeout: 10_000 });
      const retained = await first.innerText();
      const retainedPeaks = await peaks.innerText();
      expect(Number(retained.match(/max ([\d.]+)ms/)![1])).toBeGreaterThanOrEqual(200);
      if (drawStall) {
        expect(Number(retainedPeaks.match(/draw ([\d.]+)ms/)![1])).toBeGreaterThanOrEqual(250);
        expect(Number(retainedPeaks.match(/CPU ([\d.]+)ms/)![1])).toBeGreaterThanOrEqual(250);
      } else {
        expect(Number(retainedPeaks.match(/timer ([\d.]+)ms/)![1])).toBeGreaterThanOrEqual(90);
      }
      await expect.poll(async () => (await readMatch(page))?.tick, { timeout: 10_000 }).toBeGreaterThan(600);
      await expect(first).toHaveText(retained);
      await expect(peaks).toHaveText(retainedPeaks);
      const layout = await expectGameplayHeader(page);
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await expect(panel).toContainText('PERF | frozen');
      expect(Number((await panel.getByText(/^Worst /).innerText()).match(/s: ([\d.]+)ms/)![1])).toBeGreaterThanOrEqual(200);
      const bounds = (await panel.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.y).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height);
      expect(await panel.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
      const painted = await page.evaluate((well) => {
        const canvas = document.querySelector('canvas')!;
        const context = canvas.getContext('2d')!;
        const scale = canvas.width / Math.floor(canvas.getBoundingClientRect().width);
        const pixels = context.getImageData(
          Math.floor((well.x + 2) * scale), Math.floor((well.y + 2) * scale),
          Math.floor((well.width - 4) * scale), Math.floor((well.height - 4) * scale),
        ).data;
        let bright = 0;
        for (let index = 0; index < pixels.length; index += 4) {
          if (pixels[index] + pixels[index + 1] + pixels[index + 2] > 120) bright++;
        }
        return bright;
      }, layout.boards[0].well);
      expect(painted).toBeGreaterThan(100);
      await page.screenshot({ path: testInfo.outputPath(`startup-performance-${viewport.width}.png`) });
      await panel.getByRole('button', { name: 'Reset stats' }).click();
      await expect(first).toHaveText('First 5s partial | FPS -- | max --ms');
      await expect(panel).toContainText('Worst +--s: --ms');
    });
  }
});
