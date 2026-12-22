import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import { TICKS_PER_SECOND } from '@neonfall/core/engine/constants';
import { finishMatch, guestTag, openOnlineRoomSetup as openOnline, readMatch, startRoom } from './harness';

async function litPixels(page: Page): Promise<number> {
  return page.evaluate(() => {
    const canvas = document.querySelector('canvas');
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return -1;
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let lit = 0;
    for (let i = 0; i < data.length; i += 4) {
      if ((data[i] ?? 0) + (data[i + 1] ?? 0) + (data[i + 2] ?? 0) > 240) lit++;
    }
    return lit;
  });
}

test('a watcher can study the boards once the match ends', async ({ browser }) => {
  const alice = await browser.newPage();
  const bob = await browser.newPage();
  const telly = await browser.newPage();

  await openOnline(alice, 'ABCDEFGHIJ');
  await alice.getByRole('button', { name: 'Host a room', exact: true }).click();
  await alice.getByRole('button', { name: 'Private', exact: true }).click();
  await alice.getByRole('button', { name: 'Create room' }).click();
  await expect(alice.getByRole('heading', { name: 'Lobby' })).toBeVisible();
  const code = (await alice.locator('button[title="Copy code"]').innerText()).trim();

  await openOnline(bob, 'BobGuest');
  await bob.locator('#code').fill(code);
  await bob.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(bob.getByRole('heading', { name: 'Lobby' })).toBeVisible();

  await startRoom(alice, [bob]);
  await expect
    .poll(async () => (await readMatch(alice))?.active != null, {
      timeout: 15_000,
    })
    .toBe(true);

  // The watcher draws for real, since the point is whether the boards become visible.
  await openOnline(telly, 'Telly', true);
  await telly.locator('#code').fill(code);
  await telly.getByRole('button', { name: 'Join', exact: true }).click();
  await expect
    .poll(async () => (await readMatch(telly))?.active != null, {
      timeout: 15_000,
    })
    .toBe(true);

  // Topping Alice out ends a two-player match.
  await finishMatch(alice);
  await expect.poll(async () => (await readMatch(telly))?.finished, { timeout: 30_000 }).toBe(true);

  const card = telly.getByRole('button', { name: 'See the board' });
  await expect(card).toBeVisible();
  for (const page of [alice, bob, telly]) {
    const state = await page.evaluate(() => {
      const localPlayerId = window.__neonfall!.localPlayerId;
      const outcome = window.__neonfall!.snapshot!.outcome;
      return {
        localPlayerId,
        winnerId: outcome.winnerId,
        rankedIds: outcome.results.map((result) => result.playerId),
        results: [...outcome.results].sort(
          (left, right) =>
            Number(right.playerId === localPlayerId) - Number(left.playerId === localPlayerId),
        ),
      };
    });
    expect(state.results).toHaveLength(2);
    if (page === telly) {
      expect(state.localPlayerId).toBeNull();
      expect(state.results.map((result) => result.playerId)).toEqual(state.rankedIds);
      expect(state.results[0]!.playerId).toBe(state.winnerId);
    } else {
      expect(state.results[0]!.playerId).toBe(state.localPlayerId);
    }
    const region = page.getByRole('region', { name: 'Player statistics', exact: true });
    const chooser = page.getByRole('group', { name: 'Choose player', exact: true });
    const selected = chooser.getByLabel('Selected player', { exact: true });
    await expect(
      chooser.getByRole('button', { name: 'Previous player', exact: true }),
    ).toBeDisabled();
    for (const [index, result] of state.results.entries()) {
      if (index > 0)
        await chooser.getByRole('button', { name: 'Next player', exact: true }).click();
      await expect(selected).toHaveText(`${index + 1} / 2`);
      await expect(region.getByRole('article')).toHaveCount(1);
      const statistics = region.getByRole('article', {
        name: `${guestTag(result.name)} statistics`,
        exact: true,
      });
      const name = statistics.getByRole('heading', { name: guestTag(result.name), exact: true, level: 3 });
      await expect(name).toBeVisible();
      expect(await name.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
        true,
      );
      await expect(statistics.getByText('You', { exact: true })).toHaveCount(
        result.playerId === state.localPlayerId ? 1 : 0,
      );
      await expect(statistics.getByText('Winner', { exact: true })).toHaveCount(
        result.playerId === state.winnerId ? 1 : 0,
      );
      const seconds = result.elapsedTicks / TICKS_PER_SECOND;
      const time = `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}.${String(Math.floor((seconds * 100) % 100)).padStart(2, '0')}`;
      const expectedStatistics = [
        ['Rank', String(result.rank)],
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
        ['Total lines sent', result.garbageSent.toLocaleString('en-US')],
        ['Total lines received', result.garbageReceived.toLocaleString('en-US')],
        ['Singles', String(result.clears.singles)],
        ['Doubles', String(result.clears.doubles)],
        ['Triples', String(result.clears.triples)],
        ['4-line clears', String(result.clears.fourLineClears)],
        ['Holds', String(result.clears.holds)],
      ] as const;
      await expect.poll(() => statistics.locator('dl > div').evaluateAll((rows, labels) =>
        labels.map((label) => ({
          label,
          values: rows.filter((row) => row.querySelector('dt')?.textContent?.trim() === label)
            .flatMap((row) => Array.from(row.querySelectorAll('dd'), (value) => value.textContent?.trim())),
        })), expectedStatistics.map(([label]) => label)),
      ).toEqual(expectedStatistics.map(([label, value]) => ({ label, values: [value] })));
      expect(
        await region.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      ).toBe(true);
    }
    await expect(chooser.getByRole('button', { name: 'Next player', exact: true })).toBeDisabled();
    await region.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(selected).toHaveText('1 / 2');
    await expect(
      region.getByRole('article', { name: `${guestTag(state.results[0]!.name)} statistics`, exact: true }),
    ).toBeVisible();
  }
  const veiled = await litPixels(telly);

  await card.click();
  await expect(telly.getByRole('button', { name: 'Results' })).toBeVisible();
  await expect.poll(litPixels.bind(null, telly)).toBeGreaterThan(veiled * 1.5);

  await telly.close();
  await alice.close();
  await bob.close();
});
