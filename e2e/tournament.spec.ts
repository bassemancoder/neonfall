import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { test } from './fixtures';
import { accountHeaders, fakeGoogle, signIn } from './authHarness';
import { installPad, press } from './gamepadHarness';
import { BACKEND_URL, climbToMainMenu, enableOnline, expectCanvasPixels, finishLocalPlayer, openApp, presetOnline, readMatch } from './harness';

// Tournament rooms start on the server's schedule, never from a browser countdown.
test.use({ realCountdown: true });

/** A short, out-of-schedule tournament on the isolated backend; its date only has to be unique. */
async function createTournament(startsInMs: number): Promise<string> {
  const random = (limit: number) => 1 + Math.floor(Math.random() * limit);
  const date = `${2100 + random(899)}-${String(random(12)).padStart(2, '0')}-${String(random(28)).padStart(2, '0')}`;
  const response = await fetch(`${BACKEND_URL}/__e2e/tournaments`, {
    method: 'POST', body: JSON.stringify({ date, startsInMs, betweenGamesMs: 4_000 }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

async function signedInPlayer(context: BrowserContext, page: Page, subject: string): Promise<string> {
  await fakeGoogle(context, subject);
  await presetOnline(page, 'Entrant');
  await openApp(page);
  return signIn(page);
}

async function openTournament(page: Page, id: string): Promise<void> {
  const entry = page.locator('[data-tournament-entry]');
  await expect(entry).toBeVisible();
  await entry.click();
  await expect(page.getByRole('heading', { name: 'Tournament' })).toBeVisible();
  // The catalog is read when the screen opens, so a tournament created just before is listed.
  await page.locator(`[data-tournament-id="${id}"]`).click();
  await expect(page.locator(`[data-tournament-id="${id}"]`)).toHaveAttribute('aria-pressed', 'true');
}

async function register(page: Page): Promise<void> {
  const button = page.locator('[data-tournament-register]');
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.locator('[data-tournament-me="registered"]')).toBeVisible();
  await expect(button).toHaveText('Withdraw');
}

async function localPlayerId(page: Page): Promise<string> {
  const id = (await readMatch(page))?.localPlayerId ?? null;
  expect(id, 'a tournament player owns a seat').not.toBeNull();
  return id!;
}

/** Waits for a running game other than `previous`, then returns its match ID. */
async function nextGame(page: Page, previous: string | null): Promise<string> {
  await expect.poll(async () => {
    const state = await readMatch(page);
    return state !== null && state.matchId !== previous && !state.finished && state.active !== null;
  }, { timeout: 60_000, intervals: [250, 500] }).toBe(true);
  return (await readMatch(page))!.matchId;
}

async function newPage(browser: Browser, baseURL: string | undefined): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: baseURL! });
  return { context, page: await context.newPage() };
}

test('two accounts play a best-of-three final that a guest watches, and the champion is ranked', { tag: '@serial' }, async ({
  page, browser, baseURL,
}) => {
  test.setTimeout(180_000);
  // A long-lived backend keeps ratings from earlier runs, so each run rates fresh accounts.
  const run = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0');
  const others: BrowserContext[] = [];
  try {
    const champion = await signedInPlayer(page.context(), page, `tournament-champion-${run}`);
    const second = await newPage(browser, baseURL);
    others.push(second.context);
    const runnerUp = await signedInPlayer(second.context, second.page, `tournament-runner-up-${run}`);
    const watcher = await newPage(browser, baseURL);
    others.push(watcher.context);
    await watcher.page.setViewportSize({ width: 320, height: 700 });
    await presetOnline(watcher.page, 'Watcher');
    await watcher.page.goto('/?e2e=1');

    const id = await createTournament(15_000);
    for (const player of [page, second.page]) {
      await openTournament(player, id);
      await register(player);
    }
    await expect(page.getByText('Players: 2/64')).toBeVisible();

    // At the start both players are checked in, seeded into a one-match bracket and pulled into its room.
    // Every game opens with the 3-2-1 countdown while the server holds the simulation.
    await expect(page.getByRole('status').filter({ hasText: /^Play begins in [1-3] seconds?$/ })).toBeAttached({ timeout: 30_000 });
    await nextGame(page, null);
    const first = await nextGame(second.page, null);
    const winner = await localPlayerId(page);
    const loser = await localPlayerId(second.page);
    expect(winner).not.toBe(loser);

    // The final is watchable by anyone, guests included.
    await enableOnline(watcher.page, 'Watcher');
    await openTournament(watcher.page, id);
    const watch = watcher.page.locator('[data-tournament-watch]');
    await expect(watch).toHaveCount(1, { timeout: 15_000 });
    await expect(watch).toHaveAccessibleName(`Watch ${champion} against ${runnerUp}`);
    await watch.click();
    await expectCanvasPixels(watcher.page);

    await finishLocalPlayer(second.page, { playerId: loser, key: 'Space' });
    const results = page.getByRole('button', { name: /^Next game in \d+ s$/ });
    await expect(results).toBeDisabled();
    await nextGame(second.page, first);
    await finishLocalPlayer(second.page, { playerId: loser, key: 'Space' });

    await expect(page.getByRole('button', { name: 'Match over', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.locator('[data-tournament-me="champion"]')).toHaveText('You won the tournament!', { timeout: 15_000 });
    await expect(page.locator(`[data-tournament-status="finished"]`)).toContainText(`Champion: ${champion}`);
    await second.page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(second.page.locator('[data-tournament-me="eliminated"]')).toBeVisible({ timeout: 15_000 });

    // Elo: the winner of the only match gains exactly what the loser drops, from the shared 1500 start.
    await expect.poll(async () => {
      const response = await fetch(`${BACKEND_URL}/tournaments/ranking`);
      const ranking = await response.json() as { entries: { name: string; rating: number; titles: number }[] };
      return ranking.entries.filter((entry) => entry.name === champion || entry.name === runnerUp)
        .map(({ name, rating, titles }) => ({ name, rating, titles }));
    }).toEqual([{ name: champion, rating: 1524, titles: 1 }, { name: runnerUp, rating: 1476, titles: 0 }]);
    await expect(page.locator('[data-tournament-ranking] li').filter({ hasText: champion })).toContainText('1524');

    // Once the final is over, anyone can replay each of its games to the exact recorded result.
    await watcher.page.getByRole('button', { name: 'Back', exact: true }).click();
    const replays = watcher.page.locator('[data-tournament-replay]');
    await expect(replays).toHaveCount(2);
    await replays.first().click();
    await expect(watcher.page.getByRole('heading', { name: /Final, game 1/ })).toBeVisible();
    await expect(watcher.page.getByLabel('Replay players')).toHaveText(`${champion} against ${runnerUp}`);
    await expectCanvasPixels(watcher.page);
    const view = await (await fetch(`${BACKEND_URL}/tournaments/view?id=${encodeURIComponent(id)}`)).json() as {
      matches: { games: { scores: [number, number] }[] }[];
    };
    const slider = watcher.page.getByRole('slider', { name: 'Replay position' });
    await slider.focus();
    await watcher.page.keyboard.press('End');
    await expect(watcher.page.getByText('Replay finished', { exact: true })).toBeVisible();
    await expect.poll(async () => [(await readMatch(watcher.page, 'p1'))?.score, (await readMatch(watcher.page, 'p2'))?.score])
      .toEqual(view.matches[0]!.games[0]!.scores);
    await watcher.page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(replays).toHaveCount(2);
    for (const [player, count] of [[page, 3], [second.page, 1]] as const) {
      const headers = await accountHeaders(player);
      await expect.poll(async () => {
        const response = await player.request.get(`${BACKEND_URL}/account/profile`, { headers });
        if (response.status() === 503 || response.status() === 429) return -1;
        expect(response.status()).toBe(200);
        return ((await response.json()) as { unlocks: unknown[] }).unlocks.length;
      }, { timeout: 30_000, intervals: [1_000, 2_000, 5_000] }).toBe(count);
      await climbToMainMenu(player);
      await player.locator('[data-gamer-tag]').click();
      await expect(player.locator('[data-achievement="tournament_first_match"]')).toHaveAttribute('data-unlocked', 'true');
      await expect(player.locator('[data-achievement][data-unlocked="true"]')).toHaveCount(count);
    }
    await expect(page.locator('[data-achievement="tournament_champion"]')).toHaveAttribute('data-unlocked', 'true');
    await expect(second.page.locator('[data-achievement="tournament_champion"]')).toHaveAttribute('data-unlocked', 'false');
  } finally {
    await Promise.all(others.map((context) => context.close()));
  }
});

test('a host crash mid-game reopens the match: both players rejoin by themselves and only that game is replayed', { tag: '@serial' }, async ({
  page, browser, baseURL,
}) => {
  test.setTimeout(150_000);
  const run = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0');
  const others: BrowserContext[] = [];
  try {
    await signedInPlayer(page.context(), page, `tournament-crash-a-${run}`);
    const second = await newPage(browser, baseURL);
    others.push(second.context);
    await signedInPlayer(second.context, second.page, `tournament-crash-b-${run}`);
    const id = await createTournament(12_000);
    for (const player of [page, second.page]) {
      await openTournament(player, id);
      await register(player);
    }

    await nextGame(page, null);
    const first = await nextGame(second.page, null);
    const loser = await localPlayerId(second.page);
    await finishLocalPlayer(second.page, { playerId: loser, key: 'Space' });
    const interrupted = await nextGame(second.page, first);
    await nextGame(page, first);

    const crash = await fetch(`${BACKEND_URL}/__e2e/tournaments/crash`, { method: 'POST', body: JSON.stringify({ id }) });
    expect((await crash.json() as { codes: string[] }).codes).toHaveLength(1);

    // The dropped sockets fail to rejoin the vanished room, so both lobbies follow the match into its new room.
    const replayed = await nextGame(second.page, interrupted);
    await nextGame(page, interrupted);
    expect(replayed).not.toBe(interrupted);
    const view = await (await fetch(`${BACKEND_URL}/tournaments/view?id=${encodeURIComponent(id)}`)).json() as {
      matches: { wins: [number, number]; games: unknown[] }[];
    };
    expect(view.matches[0]).toMatchObject({ wins: [1, 0] });
    expect(view.matches[0]!.games).toHaveLength(1);

    await finishLocalPlayer(second.page, { playerId: loser, key: 'Space' });
    await expect(page.getByRole('button', { name: 'Match over', exact: true })).toBeDisabled();
  } finally {
    await Promise.all(others.map((context) => context.close()));
  }
});

test('the main-screen entry counts down while Online and opens the lobby by controller', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await installPad(page);
  await openApp(page);
  const entry = page.locator('[data-tournament-entry]');
  await expect(entry).toBeDisabled();
  await expect(entry.locator('[data-tournament-summary]')).toHaveCount(0);
  await enableOnline(page, 'PadGuest');
  await expect(entry).toBeEnabled();
  await expect(entry.locator('[data-tournament-summary]'))
    .toHaveText(/Next tournament at .+ in |Tournament live|Semifinals live|Final live|Tournament starting now/);
  expect((await entry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await entry.screenshot({ path: test.info().outputPath('tournament-entry-320.png') });
  await entry.focus();
  await press(page, 0);
  await expect(page.getByRole('heading', { name: 'Tournament' })).toBeVisible();
  await expect(page.getByText('Sign in on the main screen to register.')).toBeVisible();
  await press(page, 1);
  await expect(entry).toBeFocused();
  await page.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: 'Offline', exact: true }).click();
  await expect(entry).toBeDisabled();
  await expect(entry.locator('[data-tournament-summary]')).toHaveCount(0);
});
