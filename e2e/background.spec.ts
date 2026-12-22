import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import type * as BoardModule from '../packages/web/src/render/canvas2d/BoardView';
import type * as BackgroundModule from '../packages/web/src/render/canvas2d/background';
import type * as MotionModule from '../packages/web/src/render/canvas2d/backgroundMotion';
import type * as LayoutModule from '../packages/web/src/render/layout';
import type * as ThemeModule from '../packages/web/src/render/theme';
import { leaveSettings, openSettingsSection, startMarathonWithSeed } from './harness';

async function backgroundPixels(page: Page): Promise<number> {
  return page.evaluate(() => {
    const canvas = document.querySelector('canvas');
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) throw new Error('Missing gameplay canvas');
    // A narrow strip outside the well, below the HUD and clear of piece effects.
    const pixels = ctx.getImageData(
      Math.floor(canvas.width * 0.012), Math.floor(canvas.height * 0.68),
      Math.max(1, Math.floor(canvas.width * 0.012)), Math.floor(canvas.height * 0.3),
    ).data;
    let hash = 2166136261;
    for (const value of pixels) hash = Math.imul(hash ^ value, 16777619);
    return hash;
  });
}

async function motionDifference(page: Page, backdropOnly: boolean): Promise<number> {
  await page.goto('/?e2e=1');
  return page.evaluate(async (onlyBackdrop) => {
    const backgroundPath = '/src/render/canvas2d/background.ts';
    const themePath = '/src/render/theme.ts';
    const { BackgroundView }: typeof BackgroundModule = await import(backgroundPath);
    const { NEON_THEME }: typeof ThemeModule = await import(themePath);
    const canvas = document.createElement('canvas');
    canvas.width = 390;
    canvas.height = 844;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Missing test context');
    const drawImage = CanvasRenderingContext2D.prototype.drawImage;
    if (onlyBackdrop) {
      // Exclude the animated sprites to measure only the static backdrop.
      CanvasRenderingContext2D.prototype.drawImage = function (
        this: CanvasRenderingContext2D, image: CanvasImageSource, ...coordinates: number[]
      ) {
        if (image instanceof HTMLCanvasElement && image.width === 200 && image.height === 200) return;
        Reflect.apply(drawImage, this, [image, ...coordinates]);
      };
    }
    const background = new BackgroundView();
    try {
      background.configure(390, 844, NEON_THEME);
      background.render(ctx, 0, false);
      const initial = ctx.getImageData(0, 180, 20, 570).data;
      for (let frame = 1; frame <= 120; frame++) background.render(ctx, frame / 60, false);
      const later = ctx.getImageData(0, 180, 20, 570).data;
      let difference = 0;
      for (let i = 0; i < initial.length; i += 4) {
        for (let channel = 0; channel < 3; channel++) {
          difference += Math.abs(initial[i + channel]! - later[i + channel]!);
        }
      }
      return difference / (initial.length / 4 * 3);
    } finally {
      background.dispose();
      CanvasRenderingContext2D.prototype.drawImage = drawImage;
    }
  }, backdropOnly);
}

for (const backdropOnly of [false, true]) {
  test(backdropOnly ? 'dark backdrop stays still while the piece layer animates' : 'large floating pieces visibly move within two seconds', async ({ page }) => {
    const difference = await motionDifference(page, backdropOnly);
    if (backdropOnly) expect(difference).toBe(0);
    else expect(difference).toBeGreaterThan(0.5);
  });
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
  for (const collisions of [true, false]) {
    const title = collisions
      ? `floating pieces rebound instead of overlapping at ${viewport.width}px`
      : `floating pieces drift through each other with collisions off at ${viewport.width}px`;
    test(title, async ({ page }, testInfo) => {
      await page.goto('/?e2e=1');
      const result = await page.evaluate(async ({ width, height, collisions }) => {
        const backgroundPath = '/src/render/canvas2d/background.ts';
        const motionPath = '/src/render/canvas2d/backgroundMotion.ts';
        const themePath = '/src/render/theme.ts';
        const { BackgroundView }: typeof BackgroundModule = await import(backgroundPath);
        const motion: typeof MotionModule = await import(motionPath);
        const { NEON_THEME }: typeof ThemeModule = await import(themePath);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Missing test context');
        const background = new BackgroundView();
        background.configure(width, height, NEON_THEME);
        const sprites = (background as unknown as { sprites: HTMLCanvasElement[] }).sprites;
        // Record each drawn piece's pose from the real drawing calls.
        type Pose = { tile: number; x: number; y: number; angle: number; size: number };
        let pose = { x: 0, y: 0, angle: 0 };
        let drawn: Pose[] = [];
        const translate = ctx.translate.bind(ctx);
        const rotate = ctx.rotate.bind(ctx);
        const drawImage = ctx.drawImage.bind(ctx) as (...args: unknown[]) => void;
        ctx.translate = (x: number, y: number) => { pose = { x, y, angle: 0 }; translate(x, y); };
        ctx.rotate = (angle: number) => { pose.angle = angle; rotate(angle); };
        ctx.drawImage = ((image: CanvasImageSource, ...rest: number[]) => {
          const tile = sprites.indexOf(image as HTMLCanvasElement);
          if (tile >= 0) drawn.push({ tile, ...pose, size: rest[2]! });
          drawImage(image, ...rest);
        }) as typeof ctx.drawImage;

        // Outline samples of each drawn 36px rounded block (plus half its stroke), in tile pixels,
        // tested against the other piece's block squares: independent of the solver's contact code.
        const half = 18.75;
        const corner = half - 6.75 + 6.75 / Math.SQRT2;
        const samples: [number, number][] = [];
        for (const sx of [-1, 1]) for (const sy of [-1, 1]) samples.push([sx * corner, sy * corner]);
        for (const t of [-12, -6, 0, 6, 12]) samples.push([t, -half], [t, half], [-half, t], [half, t]);
        const blocks = (piece: Pose) => {
          const body = motion.createBody(motion.SHAPES[piece.tile]!, piece.size);
          motion.placeBody(body, piece.x, piece.y, piece.angle);
          return body;
        };
        const overlap = (pieces: Pose[]) => {
          const bodies = pieces.map(blocks);
          let deepest = 0;
          for (const first of bodies) {
            const scale = first.cellHalf / half;
            for (const second of bodies) {
              if (first === second || Math.hypot(first.x - second.x, first.y - second.y) > first.bound + second.bound) continue;
              for (let i = 0; i < 8; i += 2) {
                for (const [lx, ly] of samples) {
                  const x = first.world[i]! + (lx * first.cos - ly * first.sin) * scale;
                  const y = first.world[i + 1]! + (lx * first.sin + ly * first.cos) * scale;
                  if (x < 0 || y < 0 || x > width || y > height) continue;
                  for (let j = 0; j < 8; j += 2) {
                    const dx = x - second.world[j]!;
                    const dy = y - second.world[j + 1]!;
                    const u = Math.abs(dx * second.cos + dy * second.sin);
                    const v = Math.abs(dy * second.cos - dx * second.sin);
                    deepest = Math.max(deepest, Math.min(second.cellHalf - u, second.cellHalf - v));
                  }
                }
              }
            }
          }
          return deepest;
        };

        let drawnDepth = 0;
        let pathDepth = 0;
        let maxTurn = 0;
        let maxShift = 0;
        let collisionFrame: number | null = null;
        let image = '';
        const base = motion.floatingBaseSize(width);
        for (let frame = 0; frame <= 120 * 60; frame++) {
          if (collisionFrame !== null && frame > collisionFrame + 20 * 60) break;
          drawn = [];
          const time = frame / 60;
          background.render(ctx, time, false, [], true, collisions);
          const depth = overlap(drawn);
          if (depth > drawnDepth) {
            drawnDepth = depth;
            if (!collisions) image = canvas.toDataURL('image/png');
          }
          // The original time-only path, where pieces pass through each other.
          const path = motion.FLOATING_PIECES.map(piece => {
            const size = base * piece.scale;
            const span = height + size * 2;
            return {
              tile: piece.tile, size,
              y: ((piece.y * height + size - time * height * piece.speed) % span + span) % span - size,
              x: width * piece.x + Math.sin(time * 0.22 + piece.tile) * width * 0.045,
              angle: piece.angle + Math.sin(time * 0.18 + piece.tile) * 0.12,
            };
          });
          const crossing = overlap(path);
          if (crossing > 10 && collisionFrame === null) {
            collisionFrame = frame;
            if (collisions) image = canvas.toDataURL('image/png');
          }
          pathDepth = Math.max(pathDepth, crossing);
          for (const piece of drawn) {
            const nominal = path.find(entry => entry.tile === piece.tile)!;
            maxTurn = Math.max(maxTurn, Math.abs(piece.angle - nominal.angle));
            maxShift = Math.max(maxShift, Math.hypot(piece.x - nominal.x, piece.y - nominal.y));
          }
        }
        background.dispose();
        return { drawnDepth, pathDepth, maxTurn, maxShift, collisionFrame, image };
      }, { ...viewport, collisions });
      await testInfo.attach(`${collisions ? 'rebound' : 'pass-through'}-${viewport.width}`, {
        body: Buffer.from(result.image.split(',')[1]!, 'base64'), contentType: 'image/png',
      });
      expect(result.collisionFrame).not.toBeNull();
      expect(result.pathDepth).toBeGreaterThan(10);
      if (collisions) {
        expect(result.drawnDepth).toBeLessThan(1);
        expect(result.maxTurn).toBeGreaterThan(0.01);
      } else {
        expect(result.drawnDepth).toBeGreaterThan(10);
        expect(result.maxTurn).toBeLessThan(1e-6);
        expect(result.maxShift).toBeLessThan(1e-3);
      }
    });
  }
}

test('background collisions switch updates the running menu scene and persists', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.addInitScript(() => {
    // Count backdrop scene creations: each one opens the canvas's opaque 2D context.
    const getContext = HTMLCanvasElement.prototype.getContext;
    (window as unknown as { backdropScenes: number }).backdropScenes = 0;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      if (this.hasAttribute('data-backdrop') && (args[1] as { alpha?: boolean } | undefined)?.alpha === false) {
        (window as unknown as { backdropScenes: number }).backdropScenes++;
      }
      return Reflect.apply(getContext, this, args) as RenderingContext | null;
    } as typeof getContext;
  });
  await page.goto('/?e2e=1');
  const backdrop = page.locator('canvas[data-backdrop]');
  const scenes = () => page.evaluate(() => (window as unknown as { backdropScenes: number }).backdropScenes);
  const hash = () => backdrop.evaluate((canvas: HTMLCanvasElement) => {
    const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    let value = 2166136261;
    for (const channel of pixels) value = Math.imul(value ^ channel, 16777619);
    return value;
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await openSettingsSection(page, 'graphics');
  const animation = page.locator('section').filter({ has: page.getByText('Background animation', { exact: true }) });
  const collisions = page.locator('section').filter({ has: page.getByText('Background collisions', { exact: true }) });
  await expect(collisions.getByRole('button', { name: 'On', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const reference = (await animation.getByRole('button', { name: 'On', exact: true }).boundingBox())!;
  for (const option of await collisions.getByRole('button').all()) {
    const box = (await option.boundingBox())!;
    expect(box.height).toBeCloseTo(reference.height, 0);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
  }
  await page.screenshot({ path: testInfo.outputPath('settings-background-collisions-320.png') });
  const created = await scenes();
  expect(created).toBeGreaterThan(0);

  await collisions.getByRole('button', { name: 'Off', exact: true }).click();
  await expect(collisions.getByRole('button', { name: 'Off', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const before = await hash();
  await expect.poll(hash).not.toBe(before);
  expect(await scenes()).toBe(created);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').settings))
    .toMatchObject({ backgroundCollisions: false, backgroundAnimation: true });

  await animation.getByRole('button', { name: 'Off', exact: true }).click();
  await expect(page.getByText('Background collisions', { exact: true })).toHaveCount(0);
  await animation.getByRole('button', { name: 'On', exact: true }).click();
  await expect(collisions.getByRole('button', { name: 'Off', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await page.reload();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await openSettingsSection(page, 'graphics');
  await expect(collisions.getByRole('button', { name: 'Off', exact: true })).toHaveAttribute('aria-pressed', 'true');
});
for (const reducedMotion of ['reduce', 'no-preference'] as const) {
  test.describe(`scenery with motion preference ${reducedMotion}`, () => {
    test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, reducedMotion });

    test('animates only when allowed and redraws after portrait/landscape resize', async ({ page }, testInfo) => {
      await page.goto('/?e2e=1');
      await startMarathonWithSeed(page, 12345);
      for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
        await page.setViewportSize(viewport);
        await expect.poll(() => page.locator('canvas').getAttribute('width')).toBe(String(viewport.width * 2));
        await page.waitForTimeout(100);
        const before = await backgroundPixels(page);
        await page.waitForTimeout(700);
        const after = await backgroundPixels(page);
        if (reducedMotion === 'reduce') expect(after).toBe(before);
        else expect(after).not.toBe(before);
        await page.screenshot({ path: testInfo.outputPath(`scene-${viewport.width}-${reducedMotion}.png`) });
      }
    });
  });
}

for (const viewport of [{ width: 320, height: 640 }, { width: 1440, height: 900 }]) {
  test(`menus share one drifting backdrop that a match replaces at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.goto('/?e2e=1');
    const backdrop = page.locator('canvas[data-backdrop]');
    await expect(backdrop).toHaveCount(1);
    const frame = () => backdrop.evaluate((canvas: HTMLCanvasElement) => {
      const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
      let hash = 2166136261;
      let lit = 0;
      for (let index = 0; index < pixels.length; index += 4) {
        hash = Math.imul(hash ^ pixels[index]! ^ (pixels[index + 1]! << 8) ^ (pixels[index + 2]! << 16), 16777619);
        if (Math.max(pixels[index]!, pixels[index + 1]!, pixels[index + 2]!) > 40) lit++;
      }
      return { hash, lit, width: canvas.width };
    });
    await expect.poll(async () => (await frame()).lit).toBeGreaterThan(100);
    const first = await frame();
    expect(first.width).toBeGreaterThanOrEqual(viewport.width);
    await expect.poll(async () => (await frame()).hash).not.toBe(first.hash);
    await page.screenshot({ path: testInfo.outputPath(`menu-backdrop-${viewport.width}.png`) });

    const element = await backdrop.elementHandle();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    expect(await element!.evaluate((canvas) => canvas.isConnected)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`settings-backdrop-${viewport.width}.png`) });
    await leaveSettings(page);

    await startMarathonWithSeed(page, 12345);
    await expect(backdrop).toHaveCount(0);
    await expect(page.locator('canvas')).toHaveCount(1);
  });
}

test('turning background animation off stills the menu backdrop at once', async ({ page }) => {
  await page.goto('/?e2e=1');
  const backdrop = page.locator('canvas[data-backdrop]');
  const hash = () => backdrop.evaluate((canvas: HTMLCanvasElement) => {
    const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    let value = 2166136261;
    for (const channel of pixels) value = Math.imul(value ^ channel, 16777619);
    return value;
  });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await openSettingsSection(page, 'graphics');
  const before = await hash();
  await expect.poll(hash).not.toBe(before);
  const group = page.locator('section').filter({ has: page.getByText('Background animation', { exact: true }) });
  await group.getByRole('button', { name: 'Off', exact: true }).click();
  await expect(group.getByRole('button', { name: 'Off', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const still = await hash();
  await page.waitForTimeout(300);
  expect(await hash()).toBe(still);
});

test('well suppresses at least 95% of background contrast, including during a pulse', async ({ page }) => {
  await page.goto('/?e2e=1');
  await startMarathonWithSeed(page, 12345);
  const pixels = await page.evaluate(async () => {
    const boardPath = '/src/render/canvas2d/BoardView.ts';
    const layoutPath = '/src/render/layout.ts';
    const themePath = '/src/render/theme.ts';
    const { BoardView }: typeof BoardModule = await import(boardPath);
    const { computeMatchLayout }: typeof LayoutModule = await import(layoutPath);
    const { NEON_THEME }: typeof ThemeModule = await import(themePath);
    const snapshot = window.__neonfall?.snapshot?.boards[0];
    if (!snapshot) throw new Error('Missing test snapshot');
    const layout = computeMatchLayout(390, 844, [{ dimensions: snapshot.dimensions, pilotCount: 1 }]).boards[0]!;
    const canvas = document.createElement('canvas');
    canvas.width = 390;
    canvas.height = 844;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Missing test context');
    function sample(backdrop: string, pulse: boolean): number[] {
      ctx!.fillStyle = backdrop;
      ctx!.fillRect(0, 0, 390, 844);
      const board = new BoardView(layout, NEON_THEME, 1);
      board.render(ctx!, {
        snapshot: snapshot!,
        fx: pulse ? [{ kind: 'pulse', strength: 1 }] : [],
        rank: null,
      }, 0, 0, false);
      const pixel = Array.from(ctx!.getImageData(
        Math.floor(layout.well.x + layout.cell * 0.5),
        Math.floor(layout.well.y + layout.cell * 4.5), 1, 1,
      ).data);
      board.dispose();
      return pixel;
    }
    return {
      normalBlack: sample('#000000', false), normalWhite: sample('#ffffff', false),
      pulseBlack: sample('#000000', true), pulseWhite: sample('#ffffff', true),
    };
  });
  for (let channel = 0; channel < 3; channel++) {
    expect(Math.abs(pixels.normalWhite[channel]! - pixels.normalBlack[channel]!)).toBeLessThanOrEqual(13);
    expect(Math.abs(pixels.pulseWhite[channel]! - pixels.pulseBlack[channel]!)).toBeLessThanOrEqual(13);
    expect(Math.abs(pixels.pulseBlack[channel]! - pixels.normalBlack[channel]!)).toBeLessThanOrEqual(2);
  }
});
