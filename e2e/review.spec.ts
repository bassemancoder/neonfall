import { expect, type Locator, type Page } from '@playwright/test';
import { test } from './fixtures';
import { TICKS_PER_SECOND } from '@neonfall/core/engine/constants';
import type { PlayerResult } from '@neonfall/core/game';
import { finishMatch, openApp, readMatch, startSolo, Touch, waitForPiece } from './harness';

function stat(card: Locator, label: string): Locator {
  return card
    .locator('dl > div')
    .filter({
      has: card
        .page()
        .locator('dt')
        .filter({ hasText: new RegExp(`^${label}$`) }),
    })
    .locator('dd');
}

async function orderedResults(page: Page) {
  return page.evaluate(() => {
    const { snapshot, localPlayerId } = window.__neonfall!;
    return {
      localPlayerId,
      winnerId: snapshot!.outcome.winnerId,
      results: [...snapshot!.outcome.results].sort(
        (left, right) =>
          Number(right.playerId === localPlayerId) - Number(left.playerId === localPlayerId),
      ),
    };
  });
}

async function expectStatistics(
  page: Page,
  result: PlayerResult,
  options: {
    versus?: boolean;
    war?: boolean;
    coop?: boolean;
    localPlayerId?: string | null;
    winnerId?: string | null;
  } = {},
) {
  const region = page.getByRole('region', { name: 'Player statistics', exact: true });
  await expect(region.getByRole('article')).toHaveCount(1);
  const card = region.getByRole('article', { name: `${result.name} statistics`, exact: true });
  await expect(card).toBeVisible();
  await expect(
    card.getByRole('heading', { name: result.name, level: 3, exact: true }),
  ).toBeVisible();
  await expect(card.getByText('You', { exact: true })).toHaveCount(
    result.playerId === options.localPlayerId ? 1 : 0,
  );
  await expect(card.getByText('Winner', { exact: true })).toHaveCount(
    result.playerId === options.winnerId && !options.coop ? 1 : 0,
  );
  const seconds = result.elapsedTicks / TICKS_PER_SECOND;
  const time = `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}.${String(Math.floor((seconds * 100) % 100)).padStart(2, '0')}`;
  for (const [label, value] of [
    ['Score', result.score.toLocaleString('en-US')],
    ['Time', time],
    ['Lines', result.lines.toLocaleString('en-US')],
    ['Level', String(result.level)],
    ['Pieces', result.piecesPlaced.toLocaleString('en-US')],
    ['Pieces / sec', (seconds > 0 ? result.piecesPlaced / seconds : 0).toFixed(2)],
    [
      'Lines / piece',
      (result.piecesPlaced > 0 ? result.lines / result.piecesPlaced : 0).toFixed(2),
    ],
    ['Lines / sec', (seconds > 0 ? result.lines / seconds : 0).toFixed(2)],
    ['Singles', result.clears.singles.toLocaleString('en-US')],
    ['Doubles', result.clears.doubles.toLocaleString('en-US')],
    ['Triples', result.clears.triples.toLocaleString('en-US')],
    ['4-line clears', result.clears.fourLineClears.toLocaleString('en-US')],
    ['Best combo', result.clears.maxCombo.toLocaleString('en-US')],
    ['Best back to back', result.clears.maxBackToBack.toLocaleString('en-US')],
    ['Holds', result.clears.holds.toLocaleString('en-US')],
  ] as const) {
    await expect(stat(card, label)).toHaveText(value);
  }
  for (const [label, key] of [
    ['T-spins', 'tSpins'],
    ['T-spin singles', 'tSpinSingles'],
    ['T-spin doubles', 'tSpinDoubles'],
    ['T-spin triples', 'tSpinTriples'],
    ['Perfect clears', 'perfectClears'],
    ['Powers fired', 'powersFired'],
  ] as const) {
    if (result.clears[key] > 0) {
      await expect(stat(card, label)).toHaveText(result.clears[key].toLocaleString('en-US'));
    } else {
      await expect(stat(card, label)).toHaveCount(0);
    }
  }
  if (options.versus) {
    await expect(stat(card, 'Rank')).toHaveText(String(result.rank));
    for (const [label, key] of [
      ['Total lines sent', 'garbageSent'],
      ['Total lines received', 'garbageReceived'],
    ] as const) {
      expect(Number.isFinite(result[key])).toBe(true);
      await expect(stat(card, label)).toHaveText(result[key].toLocaleString('en-US'));
    }
  } else {
    for (const label of ['Rank', 'Total lines sent', 'Total lines received']) {
      await expect(stat(card, label)).toHaveCount(0);
    }
  }
  if (options.war) {
    await expect(stat(card, 'Attack / min')).toHaveText(
      (seconds > 0 ? result.attackSent / (seconds / 60) : 0).toFixed(1),
    );
  } else {
    await expect(stat(card, 'Attack / min')).toHaveCount(0);
  }
  return card;
}

async function expectNoOverflow(page: Page, width: number) {
  const region = page.getByRole('region', { name: 'Player statistics', exact: true });
  await expect(region.getByRole('article')).toHaveCount(1);
  const bounds = await region.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      width: rect.width,
      rem: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
      overflow: element.scrollWidth > element.clientWidth + 1,
    };
  });
  expect(bounds.left).toBeGreaterThanOrEqual(0);
  expect(bounds.right).toBeLessThanOrEqual(width);
  expect(bounds.width).toBeLessThanOrEqual(28 * bounds.rem);
  expect(bounds.overflow).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    width,
  );
}

async function swipePlayer(page: Page, direction: 'next' | 'previous', distance = 110) {
  const region = page.getByRole('region', { name: 'Player statistics', exact: true });
  const box = (await region.boundingBox())!;
  const start = {
    x: direction === 'next' ? box.x + box.width - 30 : box.x + 30,
    y: box.y + Math.min(100, box.height / 2),
  };
  const touch = await Touch.open(page, { browserTiming: true });
  await touch.down(start);
  await touch.stroke(
    start,
    { x: start.x + (direction === 'next' ? -distance : distance), y: start.y },
    6,
    25,
  );
  await touch.up();
}

async function scrollStatistics(page: Page) {
  const region = page.getByRole('region', { name: 'Player statistics', exact: true });
  const box = (await region.boundingBox())!;
  const touch = await Touch.open(page, { browserTiming: true });
  const start = { x: box.x + box.width / 2, y: box.y + box.height - 25 };
  await touch.down(start);
  await touch.stroke(start, { x: start.x + 8, y: box.y + 60 }, 8, 25);
  await touch.up();
  await expect.poll(() => region.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
}

/**
 * Brightness of a strip across the bottom of the well, which the results card never
 * reaches. Measuring the whole surface instead lets the card's own glow into the
 * baseline, and that swings far more than the veil being lifted does.
 */
async function wellBrightness(page: Page): Promise<number> {
  return page.evaluate(() => {
    const canvas = document.querySelector('canvas');
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return -1;
    const top = Math.floor(canvas.height * 0.78);
    const { data } = ctx.getImageData(0, top, canvas.width, Math.floor(canvas.height * 0.18));
    let lit = 0;
    for (let i = 0; i < data.length; i += 4) {
      if ((data[i] ?? 0) + (data[i + 1] ?? 0) + (data[i + 2] ?? 0) > 240) lit++;
    }
    return lit;
  });
}

test.describe('phone results against a bot', () => {
  test.use({ isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  for (const width of [320, 393]) {
    test(`shows my card first after losing and swipes to the winning bot at ${width}px`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 740 });
      await openApp(page, { seed: true });
      await page.getByRole('button', { name: /Multiplayer/ }).click();
      await page.getByRole('button', { name: /^Local/ }).click();
      await page.getByRole('button', { name: 'P2 CPU Hard', exact: true }).click();
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      await waitForPiece(page);
      await finishMatch(page);
      await expect(page.getByRole('heading', { name: 'Match over', exact: true })).toBeVisible();
      const state = await orderedResults(page);
      expect(state.localPlayerId).toBe('p1');
      expect(state.winnerId).toBe('p2');
      expect(state.results.map((result) => result.playerId)).toEqual(['p1', 'p2']);
      const [player, bot] = state.results;
      expect(player!.rank).toBe(2);
      expect(bot!.rank).toBe(1);
      const options = { ...state, versus: true };
      const selected = page.getByLabel('Selected player', { exact: true });
      await expect(selected).toHaveText('1 / 2');
      await expectStatistics(page, player!, options);
      await expectNoOverflow(page, width);
      await page.screenshot({ path: testInfo.outputPath('phone-versus-bot.png') });
      await swipePlayer(page, 'next');
      await expect(selected).toHaveText('2 / 2');
      await expectStatistics(page, bot!, options);
      await expectNoOverflow(page, width);
      await scrollStatistics(page);
      await expect(selected).toHaveText('2 / 2');
      await swipePlayer(page, 'previous');
      await expect(selected).toHaveText('1 / 2');
      await expectStatistics(page, player!, options);
      await expectNoOverflow(page, width);
    });
  }
});

test.describe('looking back at a finished board', () => {
  test.use({ hasTouch: true });
  for (const width of [320, 390, 1440]) {
    test(`the results card steps aside and comes back without covering the clock at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto('/?e2e=1');
      await startSolo(page, 'Sprint');
      const menu = page.getByRole('button', { name: 'Menu', exact: true });
      await expect(menu).toBeVisible();
      const menuBounds = await menu.boundingBox();

      await finishMatch(page);

      const card = page.getByRole('button', { name: 'See the board' });
      await expect(card).toBeVisible();
      const state = await orderedResults(page);
      expect(state.results).toHaveLength(1);
      await expectStatistics(page, state.results[0]!, state);
      await expect(page.getByRole('group', { name: 'Choose player', exact: true })).toHaveCount(0);
      await expect(page.getByText('Total lines sent', { exact: true })).toHaveCount(0);
      await expect(page.getByText('Total lines received', { exact: true })).toHaveCount(0);
      const veiled = await wellBrightness(page);
      const clock = page.getByRole('group', { name: 'Match time', exact: true });
      const elapsedTime = await clock.textContent();

      await card.tap();
      const results = page.getByRole('button', { name: 'Results', exact: true });
      await expect(results).toBeVisible();
      await expect(card).toBeHidden();
      await expect(menu).toBeHidden();
      await expect(clock).toBeVisible();
      await expect(clock).toHaveText(elapsedTime!);
      const resultsBounds = (await results.boundingBox())!;
      const clockBounds = (await clock.boundingBox())!;
      expect(resultsBounds).toEqual(menuBounds);
      expect(resultsBounds.height).toBeGreaterThanOrEqual(44);
      expect(clockBounds.x + clockBounds.width).toBeLessThanOrEqual(resultsBounds.x);
      expect(await results.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

      await expect.poll(wellBrightness.bind(null, page)).toBeGreaterThan(veiled * 3);
      await page.screenshot({ path: testInfo.outputPath(`board-review-${width}.png`) });

      await results.tap();
      await expect(card).toBeVisible();
    });
  }

  for (const [name, option, playerCount] of [
    ['Solo', null, 1],
    ['Versus', /^Versus One board each\. Same pieces/, 2],
    ['Versus War', /^Versus War One board each/, 3],
    ['Versus War: Powers', /^Versus War: Powers War, plus/, 4],
  ] as const) {
    for (const width of [320, 1440]) {
      test(`${name} shows one detailed player card at a time for ${playerCount} players at ${width}px`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize({ width, height: 800 });
        await openApp(page, { seed: true });
        if (option === null) {
          await startSolo(page);
        } else {
          await page.getByRole('button', { name: /Multiplayer/ }).click();
          await page.getByRole('button', { name: /^Local/ }).click();
          await page.getByRole('button', { name: String(playerCount), exact: true }).click();
          await page.getByRole('button', { name: option }).click();
          await page.getByRole('button', { name: 'Start', exact: true }).click();
        }
        await waitForPiece(page);
        const keys = ['Space', 'ShiftLeft', 'KeyN'].slice(0, Math.max(1, playerCount - 1));
        for (let i = 0; i < 120; i++) {
          if ((await readMatch(page))?.finished) break;
          const before = await page.evaluate((count) =>
            window.__neonfall!.snapshot!.boards.slice(0, count)
              .map((board) => board.pilots[0]!.stats.piecesPlaced),
          keys.length);
          for (const key of keys) {
            await page.keyboard.press(key);
          }
          await page.waitForFunction((placed) => {
            const snapshot = window.__neonfall?.snapshot;
            return snapshot?.finished || placed.every((count, index) => {
              const board = snapshot?.boards[index];
              return board && (board.status !== 'playing' || board.pilots[0]!.stats.piecesPlaced > count);
            });
          }, before);
        }
        await expect(
          page.getByRole('heading', {
            name: playerCount === 1 ? 'Game over' : 'Match over',
            exact: true,
          }),
        ).toBeVisible();
        const state = await orderedResults(page);
        const { results } = state;
        expect(results).toHaveLength(playerCount);
        const region = page.getByRole('region', { name: 'Player statistics', exact: true });
        await expect(region).toHaveAttribute('tabindex', '0');
        await expect(region).toHaveAttribute('data-pad-scroll');
        await expect(region).toHaveAttribute('data-results-scroll');
        const chooser = page.getByRole('group', { name: 'Choose player', exact: true });
        const previous = chooser.getByRole('button', { name: 'Previous player', exact: true });
        const next = chooser.getByRole('button', { name: 'Next player', exact: true });
        const selected = chooser.getByLabel('Selected player', { exact: true });
        const options = { ...state, versus: playerCount > 1, war: playerCount > 2 };
        if (playerCount === 1) {
          await expect(chooser).toHaveCount(0);
        } else {
          await expect(chooser).toBeVisible();
          await expect(previous).toBeDisabled();
          await expect(next).toBeEnabled();
          await expect(selected).toHaveAttribute('aria-live', 'polite');
          await expect(selected).toHaveText(`1 / ${playerCount}`);
        }
        for (const [index, result] of results.entries()) {
          if (index > 0) await next.click();
          await expectStatistics(page, result, options);
          await expectNoOverflow(page, width);
          if (playerCount > 1) {
            await expect(selected).toHaveText(`${index + 1} / ${playerCount}`);
          }
        }
        if (playerCount > 1) {
          await expect(next).toBeDisabled();
          await expect(previous).toBeEnabled();
          await region.focus();
          await page.keyboard.press('ArrowRight');
          await expect(selected).toHaveText(`${playerCount} / ${playerCount}`);
          for (let index = playerCount - 2; index >= 0; index--) {
            await previous.click();
            await expectStatistics(page, results[index]!, options);
          }
          await expect(previous).toBeDisabled();
          await region.focus();
          await page.keyboard.press('ArrowLeft');
          await expect(selected).toHaveText(`1 / ${playerCount}`);
          await page.keyboard.press('ArrowRight');
          await expect(selected).toHaveText(`2 / ${playerCount}`);
          await expectStatistics(page, results[1]!, options);
          await page.keyboard.press('ArrowLeft');
          await expectStatistics(page, results[0]!, options);
        }
        await expect(
          page.getByRole('button', { name: 'Play again', exact: true }),
        ).toBeInViewport();
        await expect(
          page.getByRole('button', { name: 'Back', exact: true }),
        ).toBeInViewport();
        await page.screenshot({ path: testInfo.outputPath('player-card.png') });
        if (width === 320) {
          if (playerCount > 1) {
            await swipePlayer(page, 'previous');
            await expect(selected).toHaveText(`1 / ${playerCount}`);
            await swipePlayer(page, 'next', 35);
            await expect(selected).toHaveText(`1 / ${playerCount}`);
            for (let index = 1; index < playerCount; index++) {
              await swipePlayer(page, 'next');
              await expect(selected).toHaveText(`${index + 1} / ${playerCount}`);
              await expectStatistics(page, results[index]!, options);
              await expectNoOverflow(page, width);
            }
            await swipePlayer(page, 'next');
            await expect(selected).toHaveText(`${playerCount} / ${playerCount}`);
          }
          await scrollStatistics(page);
          if (playerCount > 1) {
            await expect(selected).toHaveText(`${playerCount} / ${playerCount}`);
          }
        }
        await region.evaluate((element) => {
          element.scrollTop = element.scrollHeight;
        });
        await expect(region.locator('dt').filter({ hasText: /^Holds$/ })).toBeInViewport();
        await expect(region.getByRole('heading', { level: 3 })).toBeInViewport();
        await page.getByRole('button', { name: 'See the board', exact: true }).click();
        await expect(region).toBeHidden();
        await page.getByRole('button', { name: 'Results', exact: true }).click();
        await expect(region).toBeVisible();
        await expect(region.getByRole('article')).toHaveCount(1);
        await page.getByRole('button', { name: 'Play again', exact: true }).click();
        await waitForPiece(page);
        const reset = await page.evaluate(() =>
          window.__neonfall!.snapshot!.outcome.results.map((result) => [
            result.garbageSent,
            result.garbageReceived,
          ]),
        );
        expect(reset).toEqual(Array.from({ length: playerCount }, () => [0, 0]));
      });
    }
  }

  test('co-op switches per-player contributions and labels each shared board breakdown', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await openApp(page, { seed: true });
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Local/ }).click();
    await page.getByRole('button', { name: '4', exact: true }).click();
    await page.getByRole('button', { name: /^Co-op One standard board/ }).click();
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await waitForPiece(page);
    await finishMatch(page);
    await expect(page.getByRole('heading', { name: 'Run over', exact: true })).toBeVisible();
    const state = await orderedResults(page);
    expect(state.results).toHaveLength(4);
    expect(state.results.find((result) => result.playerId === 'p1')!.piecesPlaced).toBeGreaterThan(
      0,
    );
    expect(state.results.find((result) => result.playerId === 'p2')!.piecesPlaced).toBe(0);
    for (const [index, result] of state.results.entries()) {
      if (index > 0) await page.getByRole('button', { name: 'Next player', exact: true }).click();
      const card = await expectStatistics(page, result, { ...state, coop: true });
      await expect(page.getByLabel('Selected player', { exact: true })).toHaveText(
        `${index + 1} / 4`,
      );
      await expect(
        card.getByRole('heading', { name: 'Shared board breakdown', exact: true }),
      ).toHaveCount(1);
      await expectNoOverflow(page, 390);
    }
    await page.screenshot({ path: testInfo.outputPath('player-card.png') });
  });
});
