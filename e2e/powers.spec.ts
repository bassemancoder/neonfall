import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import { readMatch } from './harness';

/**
 * One colour per power. Counting is confined to the well, so the chrome around it cannot
 * answer for a mark: with the whole canvas in scope, blackout's near-white matched
 * fourteen interface pixels on a board that had no powers at all.
 */
const MARKS: Record<string, { r: number; g: number; b: number }> = {
  purge: { r: 0x00, g: 0xff, b: 0x6a },
  dump: { r: 0xff, g: 0x5a, b: 0x3c },
  reverse: { r: 0xc9, g: 0xa0, b: 0xff },
  blackout: { r: 0xe6, g: 0xec, b: 0xff },
  haste: { r: 0xa6, g: 0xff, b: 0x00 },
  drift: { r: 0x00, g: 0xff, b: 0xc8 },
  quake: { r: 0xff, g: 0x2f, b: 0xd0 },
  cargo: { r: 0x3f, g: 0xa9, b: 0xff },
};

/**
 * The app seeds a match with `Math.floor(Math.random() * 0x7fffffff)`, so pinning that one
 * value pins the seed. Half a step in keeps the value clear of the floor either side.
 */
function seedValue(seed: number): number {
  return (seed + 0.5) / 0x7fffffff;
}

/**
 * Seeds whose opening piece carries each power, so no test waits on chance. Which power a
 * seed rolls depends on how many there are, so adding one means rescanning all of these.
 */
const OPENS_WITH: Record<string, number> = {
  haste: seedValue(4),
  dump: seedValue(12),
  cargo: seedValue(16),
  drift: seedValue(18),
  purge: seedValue(46),
  blackout: seedValue(112),
  quake: seedValue(123),
  reverse: seedValue(171),
};

/**
 * Two colours are counted for their own power but never used to assert an absence.
 * Reverse's violet is a T piece blended towards white, and blackout's near-white is a
 * lit I piece; either would answer for a mark on a board that has none.
 */
const CROSS_CHECKED = Object.keys(MARKS).filter(
  (id) => id !== 'reverse' && id !== 'blackout',
);

/**
 * Matches on hue rather than exact values. The renderer lays a dim overlay across the
 * whole surface, so a mark reaches the pixels a shade darker than it was drawn.
 */
async function countMarks(page: Page, powers: string[]): Promise<number> {
  const wanted = powers.map((power) => MARKS[power] as { r: number; g: number; b: number });

  return page.evaluate((marks) => {
    const canvas = document.querySelector('canvas');
    const ctx = canvas?.getContext('2d');
    const well = window.__neonfall?.well;
    if (!canvas || !ctx || !well || well.width <= 0) return -1;

    // The hook reports CSS pixels; the backing store may be denser. Full width covers
    // both wells, while the band excludes the hold and next panels sitting above them.
    const scale = canvas.width / (canvas.clientWidth || canvas.width);
    const { data } = ctx.getImageData(
      0,
      Math.round(well.y * scale),
      canvas.width,
      Math.round(well.height * scale),
    );

    const shape = (r: number, g: number, b: number) => {
      const peak = Math.max(r, g, b) || 1;
      return [r / peak, g / peak, b / peak];
    };
    const targets = marks.map((m) => shape(m.r, m.g, m.b));

    let hits = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      // Edge blends between a piece and the background land on other powers' hues, so
      // only solidly lit pixels count.
      if (Math.max(r, g, b) < 170) continue;

      const [nr, ng, nb] = shape(r, g, b);
      for (const [wr, wg, wb] of targets) {
        if (
          Math.abs((nr as number) - (wr as number)) < 0.06 &&
          Math.abs((ng as number) - (wg as number)) < 0.06 &&
          Math.abs((nb as number) - (wb as number)) < 0.06
        ) {
          hits++;
          break;
        }
      }
    }
    return hits;
  }, wanted);
}

async function startWar(page: Page, powers: boolean, random = 0.04): Promise<void> {
  // Fixes the match seed, and with it which power the opening piece carries.
  await page.addInitScript((value) => {
    Math.random = () => value;
  }, random);
  await page.goto('/?e2e=1');
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
  await page.getByRole('button', { name: '2', exact: true }).click();
  // The accessible name runs on into the blurb, so match the start of each.
  await page
    .getByRole('button', { name: powers ? /^Versus War: Powers/ : /^Versus War One board/ })
    .click();
  await page.getByRole('button', { name: 'Start' }).click();
  await expect
    .poll(async () => (await readMatch(page))?.active != null, { timeout: 15_000 })
    .toBe(true);
}

/** Waits for the named power to be riding the falling piece, which its seed guarantees. */
async function waitForCharge(page: Page, power: string): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate((want) => {
          const boards = window.__neonfall?.snapshot?.boards ?? [];
          return boards.some((b) => b.pilots.some((p) => p.activePower === want));
        }, power),
      { timeout: 15_000 },
    )
    .toBe(true);
}

test.describe('charged pieces', () => {

  for (const power of Object.keys(OPENS_WITH)) {
    test(`wear a ${power} mark inside every cell`, async ({ page }) => {
      await startWar(page, true, OPENS_WITH[power] as number);
      await waitForCharge(page, power);

      /*
       * Four cells of mark run to hundreds of pixels within the well; an outline alone
       * would leave far fewer, and a piece drawn plain would leave none.
       */
      await expect
        .poll(() => countMarks(page, [power]), { timeout: 10_000 })
        .toBeGreaterThan(200);
    });

    test(`draw a ${power} mark in its own colour, not another power's`, async ({ page }) => {
      await startWar(page, true, OPENS_WITH[power] as number);
      await waitForCharge(page, power);
      await expect.poll(() => countMarks(page, [power]), { timeout: 10_000 }).toBeGreaterThan(200);

      const others = CROSS_CHECKED.filter((id) => id !== power);
      expect(await countMarks(page, others)).toBe(0);
    });
  }

  test('never appear in plain versus war', async ({ page }) => {
    // Eight quick drops warm the streak, whose heat wash tints pieces towards power hues.
    await page.addInitScript(() => {
      if (!localStorage.getItem('neonfall.v1')) {
        localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { streakEffects: false } }));
      }
    });
    await startWar(page, false);
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Space');
      await page.waitForTimeout(120);
    }

    const charged = await page.evaluate(() =>
      (window.__neonfall?.snapshot?.boards ?? []).some((b) => (b.charged?.length ?? 0) > 0),
    );
    expect(charged).toBe(false);
    expect(await countMarks(page, CROSS_CHECKED)).toBe(0);
  });
});
