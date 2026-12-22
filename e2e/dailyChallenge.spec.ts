import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import { DAILY_MODES, DAILY_RULES_VERSION, dailyChallengeId, dailyMatchRequest, dailyWindow, type DailyCatalog, type DailyLeaderboardPage, type DailyModeId, type RunTicketGrant } from '@neonfall/core/net';
import { localMatchConfig, playMatchReplay } from '@neonfall/core/game';
import { ACHIEVEMENT_IDS } from '@neonfall/core/net/profile';
import { formatTime } from '../packages/web/src/app/format';
import { anonTagFor,
  BACKEND_URL, climbToMainMenu, dropPiece, expectCanvasPixels, expectGameplayHeader, expectMenuBack, finishMatch, presetOnline, readMatch,
  restartLocalMatch, waitForPiece, waitForTick,
  mockDailyWinnerReplay, nextSettledScoreUpload,
} from './harness';
import { signIn } from './authHarness';
import { installPad, press, stick, stickSequence } from './gamepadHarness';

test.beforeAll(async ({ request }) => {
  // A cold catalog needs three descriptor writes; after tournament profile awards the shared write budget refills one per 5s.
  await expect.poll(async () => {
    const response = await request.get(`${BACKEND_URL}/daily`);
    const status = response.status();
    await response.dispose();
    return status;
  }, { timeout: 40000, intervals: [1000, 2000, 5000] }).toBe(200);
});

test.beforeEach(async ({ page }) => { await presetOnline(page, 'DailyGuest'); });

/** Leaderboard mode button names; the Daily play screen's buttons start with the bare mode name. */
const DAILY_BOARD_LABELS: Record<DailyModeId, string> = { blitz: 'Blitz 1:00', ultra: 'Ultra 2:00', marathon: 'Marathon' };

async function openDaily(page: Page): Promise<void> {
  const entry = page.getByRole('button', { name: 'Daily Challenge', exact: true });
  const singlePlayer = page.getByRole('button', { name: /^Single Player/ });
  await expect(entry).toBeVisible();
  expect((await entry.boundingBox())!.y + (await entry.boundingBox())!.height).toBeLessThanOrEqual((await singlePlayer.boundingBox())!.y);
  await entry.click();
  await expect(page.getByRole('heading', { name: 'Daily Challenge', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Play Daily/ })).toBeEnabled();
  await expect(page.getByRole('button', { name: /^(Sign in with Google|Sign out|Cancel sign-in)$/ })).toHaveCount(0);
  const playArea = page.getByRole('region', { name: 'Play daily challenge', exact: true });
  await expect(playArea.getByRole('group', { name: 'Daily challenge mode' })).toBeVisible();
  await expect(playArea.getByRole('button', { name: /^Play Daily/ })).toBeVisible();
  await expect(playArea.getByRole('button', { name: 'Leaderboard', exact: true })).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
  await expect(page.getByRole('combobox')).toHaveCount(0);
  await expect(page.getByRole('tablist')).toHaveCount(0);
  await expect(page.getByLabel('Your daily standing')).toHaveCount(0);
}

async function openDailyStandings(page: Page, mode: DailyModeId = 'ultra', day: 'today' | 'yesterday' = 'today'): Promise<void> {
  await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Leaderboard', exact: true })).toBeVisible();
  const matchType = page.getByRole('combobox', { name: 'Match type', exact: true });
  await expect(matchType).toHaveValue('dailyToday');
  await expect(page.getByRole('group', { name: 'Mode', exact: true }).getByRole('button', {
    name: DAILY_BOARD_LABELS[mode], exact: true,
  })).toHaveAttribute('aria-pressed', 'true');
  if (day === 'yesterday') await matchType.selectOption('dailyYesterday');
  await expect(page.getByRole('combobox', { name: 'Input', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Source', exact: true })).toHaveCount(0);
  await expect(page.getByRole('tablist')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Play Daily/ })).toHaveCount(0);
}

async function openSavedDailyStandings(page: Page, mode: DailyModeId): Promise<void> {
  const nextResponse = () => page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/account/daily/leaderboard' && url.searchParams.get('mode') === mode;
  });
  const initial = nextResponse();
  await openDailyStandings(page, mode);
  let status = (await initial).status();
  if (status === 503) {
    await expect.poll(async () => {
      const refreshed = nextResponse();
      await page.getByRole('button', { name: 'Refresh daily challenge', exact: true }).click();
      status = (await refreshed).status();
      return status;
    }, { timeout: 15000, intervals: [1000, 2000, 5000] }).not.toBe(503);
  }
  expect(status).toBe(200);
}

async function readMenuHeaderLayout(page: Page) {
  return page.getByRole('banner').evaluate((header) => {
    const content = header.parentElement!;
    const screen = content.parentElement!.parentElement!;
    const appearance = getComputedStyle(screen);
    return {
      wordmark: header.querySelector('h1')!.getBoundingClientRect().toJSON(),
      beta: header.querySelector('h1 + span')!.getBoundingClientRect().toJSON(),
      title: header.querySelector('h2')!.getBoundingClientRect().toJSON(),
      contentWidth: content.getBoundingClientRect().width,
      contentLeft: content.getBoundingClientRect().left,
      padding: appearance.padding,
      background: appearance.backgroundImage,
    };
  });
}

for (const mode of ['ultra', 'marathon'] as const) {
  test(`Daily ${mode} opens preselected standings before its first response and filters without requests`, async ({ page }) => {
    const recording = await mockDailyWinnerReplay(page, mode, 'today');
    const { replayId: _replayId, ...row } = recording.entry;
    const entries: DailyLeaderboardPage['entries'] = [recording.entry,
      { ...row, rank: 2, name: 'Touch player', controlType: 'touch' },
      { ...row, rank: 3, name: 'Controller player', controlType: 'gamepad' },
      { ...row, rank: 4, name: 'Unattributed input', controlType: 'unknown' },
    ];
    const ordinary: string[] = [];
    const standings: URL[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (['/leaderboard', '/account/leaderboard'].includes(url.pathname)) ordinary.push(request.url());
      if (url.pathname.endsWith('/daily/leaderboard')) standings.push(url);
    });
    let holdCatalog = false;
    let release: () => void = () => {};
    const pending = new Promise<void>((resolve) => { release = resolve; });
    await page.route((url) => url.pathname === '/daily', async (route) => {
      if (holdCatalog) await pending;
      await route.fallback().catch(() => {});
    });
    await page.route((url) => url.pathname.endsWith('/daily/leaderboard'), (route) => {
      const date = new URL(route.request().url()).searchParams.get('day')!;
      return route.fulfill({ json: { date, mode, serverNow: Date.now(),
        endsAt: Date.parse(`${date}T05:00:00Z`) + 86400000, entries, own: [] } satisfies DailyLeaderboardPage });
    });
    try {
      await page.goto('/?e2e=1');
      await openDaily(page);
      await page.getByRole('group', { name: 'Daily challenge mode' }).getByRole('button', { name: mode === 'ultra' ? /^Ultra/ : /^Marathon/ }).click();
      expect(standings).toHaveLength(0);
      holdCatalog = true;
      const catalogRequest = page.waitForRequest((request) => new URL(request.url()).pathname === '/daily');
      await openDailyStandings(page, mode);
      await catalogRequest;
      await expect(page.getByRole('status')).toHaveText('Loading\u2026');
      expect(ordinary).toEqual([]);
      expect(standings).toHaveLength(0);
      release();
      await expect(page.locator('tbody tr')).toHaveCount(4);
      expect(standings).toHaveLength(1);
      expect(standings[0]?.searchParams.get('day')).toBe(recording.challenge.date);
      expect(standings[0]?.searchParams.get('mode')).toBe(mode);
      const input = page.getByRole('combobox', { name: 'Input', exact: true });
      for (const [controlType, rank] of [['keyboard', '1'], ['touch', '2'], ['gamepad', '3'], ['unknown', '4']] as const) {
        await input.selectOption(controlType);
        await expect(page.locator('tbody tr td:first-child')).toHaveText([rank]);
        await expect(page.getByRole('button', { name: /^Watch #1/ })).toHaveCount(rank === '1' ? 1 : 0);
      }
      expect(standings).toHaveLength(1);
      expect(ordinary).toEqual([]);
      await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption('dailyYesterday');
      await expect(page.getByText('Closed', { exact: true })).toBeVisible();
      await expect(page.locator('tbody tr td:first-child')).toHaveText(['4']);
      await expect(input).toHaveValue('unknown');
      await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption('solo');
      await page.getByRole('button', { name: 'Sprint 40', exact: true }).click();
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Leaderboard', exact: true })).toBeFocused();
      await expect(page.getByRole('group', { name: 'Daily challenge mode' }).getByRole('button', { name: mode === 'ultra' ? /^Ultra/ : /^Marathon/ }))
        .toHaveAttribute('aria-pressed', 'true');
    } finally { release(); }
  });
}

for (const width of [320, 390, 1440]) {
  test(`daily guest menus, shared deal and canvas fit at ${width}px`, { tag: '@serial' }, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const uploads: string[] = [];
    page.on('request', (request) => { if (request.method() === 'POST' && new URL(request.url()).pathname.includes('scores')) uploads.push(request.url()); });
    await page.goto('/?e2e=1');
    await expect(page.getByRole('button', { name: 'Sign in with Google', exact: true })).toBeVisible();
    await page.getByRole('button', { name: /^Single Player/ }).click();
    const menuLayout = await readMenuHeaderLayout(page);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await openDaily(page);
    const header = page.getByRole('banner');
    await expect(header.getByRole('heading', { name: 'Neonfall', level: 1, exact: true })).toBeInViewport();
    await expect(header.getByRole('heading', { name: 'Daily Challenge', level: 2, exact: true })).toBeInViewport();
    await expect(header.getByText('Beta', { exact: true })).toBeInViewport();
    await expect(header.getByText(anonTagFor('DailyGuest'), { exact: true })).toBeVisible();
    await expect(page.getByText('Beta', { exact: true })).toHaveCount(1);
    expect(await readMenuHeaderLayout(page)).toEqual(menuLayout);
    expect(menuLayout.contentWidth).toBe(Math.min(384, width - 48));
    await expect(page.getByRole('group', { name: 'Connection mode' })).toHaveCount(0);
    await expect(page.getByText(/^build /)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Play Daily/ })).toHaveAccessibleDescription('Unranked: sign in before starting.');
    await expect(page.locator('[data-leaderboard]')).toHaveAttribute('data-leaderboard', 'unranked');
    await expect(page.getByText('00:00 EST (UTC-5)', { exact: true })).toBeVisible();
    await openDailyStandings(page, 'ultra', 'yesterday');
    await expect(page.getByText('Closed', { exact: true })).toBeVisible();
    await expectMenuBack(page);
    await page.getByRole('button', { name: 'Marathon', exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Match type', exact: true })).toHaveValue('dailyYesterday');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Leaderboard', exact: true })).toBeFocused();
    await expect(page.getByRole('button', { name: 'Play Daily Marathon', exact: true })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Play Daily Marathon', exact: true })).toHaveAccessibleDescription('Unranked: sign in before starting.');
    const currentDate = await page.getByRole('region', { name: 'Play daily challenge', exact: true }).locator('time').getAttribute('datetime');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`daily-hub-${width}.png`), fullPage: true });
    await page.getByRole('button', { name: 'Play Daily Marathon', exact: true }).click();
    await waitForPiece(page);
    await waitForTick(page);
    await expect(page.locator('[data-leaderboard]')).toHaveCount(0);
    const status = page.getByText(`Daily Marathon | ${currentDate}`, { exact: true });
    await expect(status).toBeVisible();
    const opening = await page.evaluate(() => {
      const pilot = window.__neonfall!.snapshot!.boards[0].pilots[0];
      return { next: pilot.next, type: pilot.active!.type };
    });
    await expectGameplayHeader(page);
    const statusBounds = (await status.boundingBox())!;
    const clockBounds = (await page.getByRole('group', { name: 'Match time', exact: true }).boundingBox())!;
    expect(statusBounds.x + statusBounds.width).toBeLessThanOrEqual(clockBounds.x);
    expect(statusBounds.y + statusBounds.height).toBeLessThanOrEqual(clockBounds.y + clockBounds.height);
    expect(await status.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await expectCanvasPixels(page);
    await page.screenshot({ path: testInfo.outputPath(`daily-game-${width}.png`) });
    await finishMatch(page);
    await expect(page.getByText('Guest game. No score submitted.', { exact: true })).toBeVisible();
    await expect(page.locator('[data-leaderboard]')).toHaveAttribute('data-leaderboard', 'unranked');
    await page.screenshot({ path: testInfo.outputPath(`daily-results-${width}.png`) });
    // A Daily run can be watched again too, then Back returns to its results.
    const terminal = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
    await page.getByRole('button', { name: 'Replay', exact: true }).click();
    await expect(page.getByRole('heading', { name: /^Daily Marathon/ })).toBeVisible();
    await expect(page.locator('header time')).toHaveText(currentDate!);
    const timeline = page.getByRole('slider', { name: 'Replay position', exact: true });
    await expect(timeline).toBeEnabled();
    await timeline.press('End');
    await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
    await expectCanvasPixels(page);
    await page.screenshot({ path: testInfo.outputPath(`daily-replay-${width}.png`) });
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
    await expect(page.getByText('Guest game. No score submitted.', { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
    await expectCanvasPixels(page);
    await restartLocalMatch(page, () => page.getByRole('button', { name: 'Play again', exact: true }).click());
    const restarted = await page.evaluate(() => {
      const pilot = window.__neonfall!.snapshot!.boards[0].pilots[0];
      return { next: pilot.next, type: pilot.active!.type };
    });
    expect(restarted).toEqual(opening);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(page.getByText(/Closes at 00:00 EST/)).toBeVisible();
    await page.getByRole('button', { name: 'Quit to menu', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Daily Challenge', exact: true })).toBeVisible();
    expect(uploads).toEqual([]);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Sign in with Google', exact: true })).toBeVisible();
  });
}

test('a ranked Daily Marathon races today\'s standings and drops the names it passes', { tag: '@serial' }, async ({ page }, testInfo) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?e2e=1');
  await signIn(page, `daily-race-${testInfo.testId}`);
  const rivals = [['Nova', 10], ['Pixel', 60], ['Quasar', 120], ['Rocket', 180], ['Zenith', 260], ['Comet', 400],
    ['Orbit', 800], ['Vega', 1500], ['Aurora', 3000]] as const;
  let reads = 0;
  await page.route((url) => url.pathname === '/account/daily/leaderboard', (route) => {
    reads++;
    const url = new URL(route.request().url());
    const date = url.searchParams.get('day')!;
    const base = { playerCount: 1, country: 'XX', lines: 0, level: 1, elapsedTicks: 600, piecesPlaced: 10, createdAt: 0, controlType: 'keyboard' as const };
    const entries: DailyLeaderboardPage['entries'] = [
      ...rivals.map(([name, score]) => ({ ...base, name, score, rank: 0, isMine: false })),
      { ...base, name: 'Me', score: 90, rank: 0, isMine: true },
    ].sort((a, b) => b.score - a.score).map((entry, index) => ({ ...entry, rank: index + 1 }));
    return route.fulfill({ json: { date, mode: 'marathon', serverNow: Date.now(),
      endsAt: Date.parse(`${date}T05:00:00Z`) + 86400000, entries, own: entries.filter((entry) => entry.isMine) } satisfies DailyLeaderboardPage });
  });
  await openDaily(page);
  await page.getByRole('group', { name: 'Daily challenge mode' }).getByRole('button', { name: /^Marathon/ }).click();
  const status = page.locator('[data-race-status]');
  for (const [width, height] of [[1440, 900], [390, 844], [320, 568]] as const) {
    await page.setViewportSize({ width, height });
    const before = reads;
    await page.getByRole('button', { name: 'Play Daily Marathon', exact: true }).click();
    await waitForPiece(page);
    await waitForTick(page);
    await expect.poll(() => reads).toBeGreaterThan(before);
    await expect(status).toHaveText('');
    const chip = page.locator('[data-race-chip]');
    await expect(chip).toHaveText('#10+11 Nova');
    const chipBounds = (await chip.boundingBox())!;
    const clockBounds = (await page.getByRole('group', { name: 'Match time', exact: true }).boundingBox())!;
    expect(chipBounds.x + chipBounds.width).toBeLessThanOrEqual(clockBounds.x);
    await page.screenshot({ path: testInfo.outputPath(`race-start-${width}.png`) });
    await dropPiece(page);
    await expect(status).toHaveText(/^Passed Nova\. Now #9\.$/);
    await expect(chip).toContainText('#9');
    await page.screenshot({ path: testInfo.outputPath(`race-pass-${width}-a.png`) });
    await page.waitForTimeout(350);
    await page.screenshot({ path: testInfo.outputPath(`race-pass-${width}-b.png`) });
    for (let drop = 0; drop < 6 && (await readMatch(page))!.score < 200; drop++) await dropPiece(page);
    await page.screenshot({ path: testInfo.outputPath(`race-climb-${width}.png`) });
    await expectCanvasPixels(page);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.getByRole('button', { name: 'Quit to menu', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Daily Challenge', exact: true })).toBeVisible();
  }
});

test('both daily modes save verified account results without ordinary uploads or records', { tag: ['@real-countdown', '@serial'] }, async ({ page }, testInfo) => {
  test.setTimeout(90000);
  await installPad(page);
  await page.goto('/?e2e=1');
  const tag = await signIn(page, `daily-ranked-${testInfo.testId}`);
  const uploads: string[] = [];
  page.on('request', (request) => { if (request.method() === 'POST' && new URL(request.url()).pathname.includes('scores')) uploads.push(new URL(request.url()).pathname); });
  const before = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
  await openDaily(page);
  await openDailyStandings(page, 'ultra', 'yesterday');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  for (const mode of ['marathon', 'ultra'] as const) {
    await page.getByRole('group', { name: 'Daily challenge mode' }).getByRole('button', { name: mode === 'marathon' ? /^Marathon/ : /^Ultra/ }).click();
    await expect(page.getByRole('button', { name: /^Play Daily/ })).toHaveAccessibleDescription(/Leaderboard eligible: today's Daily result/);
    await page.getByRole('button', { name: /^Play Daily/ }).click();
    await waitForPiece(page);
    await waitForTick(page);
    await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThanOrEqual(180);
    const submitted = nextSettledScoreUpload(page, { path: '/account/daily/scores' });
    await finishMatch(page);
    expect((await submitted).body).toMatchObject({ accepted: true, rank: 1 });
    await expect(page.getByText('Score saved.', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Game over', exact: true })).toHaveAccessibleDescription('Leaderboard score saved.');
    const terminal = await page.evaluate(() => {
      const snapshot = window.__neonfall!.snapshot!;
      return { tick: snapshot.tick, cells: Array.from(snapshot.boards[0].cells), stats: snapshot.boards[0].stats };
    });
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Daily Challenge', exact: true })).toBeVisible();
    await openSavedDailyStandings(page, mode);
    await expect(page.getByLabel('Your daily standing')).not.toContainText('No ranked result');
    await expect(page.locator('tbody tr').filter({ hasText: tag })).toBeVisible();
    const standings = page.getByRole('table');
    await expect(standings.getByText(tag, { exact: true })).toHaveCount(1);
    await expect(standings.getByRole('button', { name: /^Watch .* replay by/ })).toHaveCount(1);
    const watch = page.getByRole('button', { name: `Watch #1 replay by ${tag}`, exact: true });
    await expect(watch).toBeEnabled();
    const replayResponse = () => page.waitForResponse((response) => new URL(response.url()).pathname === '/daily/replay');
    const fetched = replayResponse();
    await watch.click();
    let replayStatus = (await fetched).status();
    // The standings reads just before can spend the shared store read budget; Retry refetches.
    if (replayStatus === 503) {
      await expect.poll(async () => {
        const retried = replayResponse();
        await page.getByRole('button', { name: 'Retry', exact: true }).click();
        replayStatus = (await retried).status();
        return replayStatus;
      }, { timeout: 15000, intervals: [1000, 2000, 5000] }).not.toBe(503);
    }
    expect(replayStatus).toBe(200);
    await waitForPiece(page);
    await waitForTick(page);
    await expect(page.getByRole('button', { name: '1x speed', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Pause replay', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
    await expect(page.locator('[data-leaderboard]')).toHaveCount(0);
    const frozen = await readMatch(page);
    expect(frozen?.localPlayerId).toBeNull();
    await page.locator('canvas').click({ position: { x: 10, y: 100 } });
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Space');
    await page.keyboard.press('KeyR');
    expect(await readMatch(page)).toEqual(frozen);
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expectCanvasPixels(page);
      const controls = page.getByRole('group', { name: 'Replay controls', exact: true });
      const canvas = (await page.locator('canvas').boundingBox())!;
      expect((await controls.boundingBox())!.y).toBeGreaterThanOrEqual(canvas.y + canvas.height - 1);
      expect(await controls.locator('button').evaluateAll((buttons) => buttons.every((button) => {
        const bounds = button.getBoundingClientRect();
        return bounds.width >= 44 && bounds.height >= 44 && bounds.left >= 0 && bounds.right <= innerWidth &&
          button.scrollWidth <= button.clientWidth + 1;
      }))).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`daily-replay-${mode}-${width}.png`) });
    }
    await page.getByRole('button', { name: '2x speed', exact: true }).click();
    expect(await readMatch(page)).toEqual(frozen);
    await page.getByRole('button', { name: 'Resume replay', exact: true }).click();
    await waitForTick(page);
    await restartLocalMatch(page, () => page.getByRole('button', { name: 'Restart replay', exact: true }).click());
    await expect(page.getByRole('button', { name: '2x speed', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: '4x speed', exact: true }).click();
    await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => {
      const snapshot = window.__neonfall!.snapshot!;
      return { tick: snapshot.tick, cells: Array.from(snapshot.boards[0].cells), stats: snapshot.boards[0].stats };
    })).toEqual(terminal);
    await expect(page.getByRole('button', { name: 'Play again', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(watch).toBeFocused();
    await expect(page.getByRole('combobox', { name: 'Match type', exact: true })).toHaveValue('dailyToday');
    await expect(page.getByRole('group', { name: 'Mode', exact: true }).getByRole('button', { name: mode === 'marathon' ? 'Marathon' : 'Ultra 2:00', exact: true }))
      .toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Leaderboard', exact: true })).toBeFocused();
    await page.getByRole('button', { name: /^Play Daily/ }).click();
    await waitForPiece(page);
    for (let count = 0; count < 40; count++) await press(page, 0);
    const controllerSubmission = nextSettledScoreUpload(page, { path: '/account/daily/scores' });
    await finishMatch(page);
    expect((await controllerSubmission).body).toMatchObject({ accepted: true });
    await expect(page.getByText('Score saved.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await openSavedDailyStandings(page, mode);
    const ownRows = page.locator('tbody tr[class*="mine"]');
    await expect(ownRows).toHaveCount(2);
    await expect(ownRows.getByText('Keyboard', { exact: true })).toHaveCount(1);
    await expect(ownRows.getByText('Controller', { exact: true })).toHaveCount(1);
    for (const input of ['keyboard', 'gamepad'] as const) {
      await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption(input);
      await expect(ownRows).toHaveCount(1);
      const cells = await ownRows.locator('td').allTextContents();
      const personal = page.getByLabel('Your daily standing');
      await expect(personal).toContainText(`#${cells[0].trim()}`);
      await expect(personal).toContainText(cells[3].trim());
    }
    await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption('all');
    await expect(ownRows).toHaveCount(2);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
  }
  expect(uploads).toEqual(Array.from({ length: 4 }, () => '/account/daily/scores'));
  expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(before);
  await climbToMainMenu(page);
  const openProfile = async () => {
    const nextResponse = () => page.waitForResponse((response) => new URL(response.url()).pathname === '/account/profile');
    const initial = nextResponse();
    await page.locator('[data-gamer-tag]').click();
    let status = (await initial).status();
    if (status === 503) {
      await expect.poll(async () => {
        const response = nextResponse();
        await page.getByRole('button', { name: 'Refresh profile', exact: true }).click();
        status = (await response).status();
        return status;
      }, { timeout: 15000, intervals: [1000, 2000, 5000] }).not.toBe(503);
    }
    expect(status).toBe(200);
  };
  await openProfile();
  await expect(page.locator('[data-achievement]')).toHaveCount(ACHIEVEMENT_IDS.length);
  await expect(page.locator('[data-achievement="daily_first"]')).toHaveAttribute('data-unlocked', 'true');
  const allRounder = page.locator('[data-achievement="daily_both_modes"]');
  await expect(allRounder).toHaveAttribute('data-unlocked', 'false');
  await expect(allRounder).toHaveAttribute('data-achievement-state', 'progress');
  await expect(allRounder.locator('progress')).toHaveAttribute('max', '3');
  await expect(allRounder.locator('progress')).toHaveAttribute('value', '2');
  // Every accepted Daily run counts toward Daily Runs, including a second run of the same mode and day.
  const dailyRuns = page.locator('[data-achievement="daily_runs_10"]');
  await expect(dailyRuns).toHaveAttribute('data-achievement-state', 'progress');
  await expect(dailyRuns.locator('progress')).toHaveAttribute('value', '4');
  await expect(page.locator('[data-achievement^="daily_pps_"][data-unlocked="false"], [data-achievement^="daily_lps_"][data-unlocked="false"]')).toHaveCount(6);
  await expect(page.locator('[data-profile-streak]')).toHaveText('Daily streak: 1');
  await page.reload();
  await openProfile();
  await expect(page.locator('[data-achievement][data-unlocked="true"]')).toHaveCount(1);
  expect(uploads).toEqual(Array.from({ length: 4 }, () => '/account/daily/scores'));
  expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(before);
});

test('Daily Blitz ranks a quick account run and replays it from Today standings at 320px', { tag: ['@real-countdown', '@serial'] }, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/?e2e=1');
  const tag = await signIn(page, `daily-blitz-${testInfo.testId}`);
  await openDaily(page);
  const modes = page.getByRole('group', { name: 'Daily challenge mode' }).getByRole('button');
  await expect(modes).toHaveText([/^Blitz\s*1 min$/, /^Ultra\s*2 min$/, /^Marathon\s*60 min max$/]);
  await expect(modes.nth(1)).toHaveAttribute('aria-pressed', 'true');
  const row = await modes.evaluateAll((buttons) => buttons.map((button) => {
    const bounds = button.getBoundingClientRect();
    return { top: bounds.top, left: bounds.left, right: bounds.right, height: bounds.height,
      fits: [button, ...button.querySelectorAll('span, small')].every((part) => part.scrollWidth <= part.clientWidth + 1) };
  }));
  for (const [index, button] of row.entries()) {
    expect(button.height).toBeGreaterThanOrEqual(44);
    expect(button.fits).toBe(true);
    expect(button.top).toBeCloseTo(row[0]!.top, 0);
    expect(button.left).toBeGreaterThanOrEqual(index === 0 ? 0 : row[index - 1]!.right);
    expect(button.right).toBeLessThanOrEqual(320);
  }
  await modes.first().click();
  await expect(modes.first()).toHaveAttribute('aria-pressed', 'true');
  const play = page.getByRole('button', { name: 'Play Daily Blitz 1:00', exact: true });
  await expect(play).toHaveAccessibleDescription(/Leaderboard eligible: today's Daily result/);
  const date = await page.getByRole('region', { name: 'Play daily challenge', exact: true }).locator('time').getAttribute('datetime');
  await page.screenshot({ path: testInfo.outputPath('daily-blitz-hub-320.png'), fullPage: true });
  await play.click();
  await waitForPiece(page);
  await waitForTick(page);
  await expect(page.getByText(`Daily Blitz | ${date}`, { exact: true })).toBeVisible();
  await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThanOrEqual(180);
  const submitted = nextSettledScoreUpload(page, { path: '/account/daily/scores' });
  await finishMatch(page);
  expect((await submitted).body).toMatchObject({ accepted: true, rank: 1 });
  await expect(page.getByText('Score saved.', { exact: true })).toBeVisible();
  const terminal = await page.evaluate(() => {
    const snapshot = window.__neonfall!.snapshot!;
    return { tick: snapshot.tick, cells: Array.from(snapshot.boards[0].cells), stats: snapshot.boards[0].stats };
  });
  expect(terminal.stats.score).toBeGreaterThan(0);
  expect(terminal.tick).toBeLessThan(3600);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Daily Challenge', exact: true })).toBeVisible();
  await openSavedDailyStandings(page, 'blitz');
  await expect(page.getByLabel('Your daily standing')).not.toContainText('No ranked result');
  const watch = page.getByRole('button', { name: `Watch #1 replay by ${tag}`, exact: true });
  await expect(watch).toBeEnabled();
  const fetched = page.waitForResponse((response) => new URL(response.url()).pathname === '/daily/replay' &&
    new URL(response.url()).searchParams.get('mode') === 'blitz');
  await watch.click();
  expect((await fetched).status()).toBe(200);
  await waitForPiece(page);
  await page.getByRole('button', { name: '4x speed', exact: true }).click();
  await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => {
    const snapshot = window.__neonfall!.snapshot!;
    return { tick: snapshot.tick, cells: Array.from(snapshot.boards[0].cells), stats: snapshot.boards[0].stats };
  })).toEqual(terminal);
  await expectCanvasPixels(page);
  await page.screenshot({ path: testInfo.outputPath('daily-blitz-replay-320.png') });
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(watch).toBeFocused();
  await expect(page.getByRole('group', { name: 'Mode', exact: true }).getByRole('button', { name: 'Blitz 1:00', exact: true }))
    .toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Leaderboard', exact: true })).toBeFocused();
  await expect(modes.first()).toHaveAttribute('aria-pressed', 'true');
});

for (const width of [320, 1440]) for (const controls of ['D-pad', 'joystick'] as const) {
  test(`daily controller day switching and return focus with ${controls} at ${width}px`, { tag: ['@real-countdown', '@serial'] }, async ({ page }) => {
    const navigate = async (buttonIndex: 12 | 13 | 14 | 15) => {
      if (controls === 'D-pad') return press(page, buttonIndex);
      await stickSequence(page, [
        { horizontal: buttonIndex === 14 ? -0.9 : buttonIndex === 15 ? 0.9 : 0,
          vertical: buttonIndex === 12 ? -0.9 : buttonIndex === 13 ? 0.9 : 0 },
        { horizontal: 0, vertical: 0 },
      ]);
    };
    await page.setViewportSize({ width, height: 900 });
    await installPad(page);
    await page.goto('/?e2e=1');
    await navigate(12);
    await expect(page.getByRole('button', { name: 'Daily Challenge', exact: true })).toBeFocused();
    await press(page, 0);
    await expect(page.getByRole('group', { name: 'Daily challenge mode' }).getByRole('button', { name: /^Ultra/ })).toBeFocused();
    await expect(page.getByRole('button', { name: /^Play Daily/ })).toBeEnabled();
    await navigate(13);
    await expect(page.getByRole('button', { name: /^Play Daily/ })).toBeFocused();
    await navigate(13);
    await expect(page.getByRole('button', { name: 'Leaderboard', exact: true })).toBeFocused();
    await press(page, 0);
    await expect(page.getByRole('button', { name: 'Ultra 2:00', exact: true })).toBeFocused();
    if (controls === 'joystick') {
      await stickSequence(page, [{ horizontal: 0.15, vertical: 0.1 }, { horizontal: 0, vertical: 0 }]);
      await expect(page.getByRole('button', { name: 'Ultra 2:00', exact: true })).toBeFocused();
    }
    const matchType = page.getByRole('combobox', { name: 'Match type', exact: true });
    await navigate(13);
    await expect(matchType).toBeFocused();
    await expect(matchType).toHaveValue('dailyToday');
    await navigate(15);
    await expect(matchType).toHaveValue('dailyYesterday');
    await navigate(13);
    const input = page.getByRole('combobox', { name: 'Input', exact: true });
    await expect(input).toBeFocused();
    await navigate(15);
    await expect(input).toHaveValue('keyboard');
    await navigate(15);
    await expect(input).toHaveValue('touch');
    await navigate(12);
    await expect(matchType).toBeFocused();
    await navigate(12);
    await expect(page.getByRole('button', { name: 'Ultra 2:00', exact: true })).toBeFocused();
    await navigate(14);
    await expect(page.getByRole('button', { name: 'Marathon', exact: true })).toBeFocused();
    await press(page, 0);
    await expect(page.getByRole('button', { name: 'Marathon', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-pad-focus]')).toHaveCount(1);
    await press(page, 1);
    await expect(page.getByRole('button', { name: 'Leaderboard', exact: true })).toBeFocused();
    await expect(page.getByRole('button', { name: 'Play Daily Marathon', exact: true })).toBeVisible();
    await press(page, 1);
    await expect(page.getByRole('button', { name: 'Daily Challenge', exact: true })).toBeFocused();
    await expect(page.getByRole('button', { name: /^Single Player/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Back', exact: true })).toHaveCount(0);
    await press(page, 0);
    await expect(page.getByRole('heading', { name: 'Daily Challenge', exact: true })).toBeVisible();
  });
}

test('daily standings keep personal best and rank above one table in both modes and days', async ({ page }, testInfo) => {
  await page.goto('/?e2e=1');
  const tag = await signIn(page, `daily-history-${testInfo.testId}`);
  await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  let reads = 0;
  await page.route((url) => url.pathname.endsWith('/daily/leaderboard'), async (route) => {
    reads++;
    const url = new URL(route.request().url());
    const date = url.searchParams.get('day')!;
    const row = {
      rank: 1, isMine: false, name: 'ABCDEFGHIJKLMNOPQRST', country: 'CA', playerCount: 1,
      controlType: 'gamepad', score: 999999999, lines: 9999, level: 10, elapsedTicks: 7200, piecesPlaced: 100, createdAt: 1,
    };
    await route.fulfill({ json: {
      date, mode: url.searchParams.get('mode'), serverNow: Date.now(), endsAt: Date.parse(`${date}T05:00:00Z`) + 86400000,
      entries: [row], own: [
        { ...row, rank: 1251, isMine: true, name: tag, score: 500 },
        { ...row, rank: 1500, isMine: true, name: tag, score: 400, controlType: 'touch' },
        { ...row, rank: 2000, isMine: true, name: tag, score: 300, controlType: 'keyboard' },
      ],
    } });
  });
  await openDaily(page);
  await expect(page.getByRole('banner').getByText(tag, { exact: true })).toBeVisible();
  await openDailyStandings(page);
  for (const mode of ['ultra', 'marathon'] as const) {
    await page.getByRole('group', { name: 'Mode', exact: true }).getByRole('button', { name: mode === 'ultra' ? 'Ultra 2:00' : 'Marathon', exact: true }).click();
    for (const day of ['Today', 'Yesterday'] as const) {
      await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption(`daily${day}`);
      await expect(page.getByText(day === 'Today' ? 'Live' : 'Closed', { exact: true })).toBeVisible();
      await expect(page.getByText('ABCDEFGHIJKLMNOPQRST', { exact: true })).toHaveCount(1);
      await expect(page.getByRole('table').locator('tbody tr')).toHaveCount(1);
      await expect(page.getByText(/^(Leader|Winner)$/, { exact: true })).toHaveCount(0);
      const personal = page.getByLabel('Your daily standing');
      await expect(personal).toContainText('#1,251');
      await expect(personal).toContainText('500');
      const beforeFilter = reads;
      await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption('touch');
      await expect(page.getByText('No results match these filters.', { exact: true })).toBeVisible();
      await expect(personal).toContainText('#1,500');
      await expect(personal).toContainText('400');
      await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption('keyboard');
      await expect(personal).toContainText('#2,000');
      await expect(personal).toContainText('300');
      await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption('unknown');
      await expect(personal).toContainText('No ranked result');
      await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption('all');
      await expect(personal).toContainText('#1,251');
      await expect(personal).toContainText('500');
      await expect(page.getByRole('table')).toBeVisible();
      expect(reads).toBe(beforeFilter);
      await expect(page.getByRole('button', { name: /^Play Daily/ })).toHaveCount(0);
      for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        const personalBounds = (await personal.boundingBox())!;
        expect(personalBounds.y + personalBounds.height).toBeLessThanOrEqual((await page.getByRole('table').boundingBox())!.y);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        expect(await page.getByRole('table').locator('th, td').evaluateAll((cells) => cells.every((cell) => cell.scrollWidth <= cell.clientWidth + 1))).toBe(true);
        await expectMenuBack(page);
        const spacing = await page.locator('[data-attribution]').evaluate((link) => {
          const credit = link.getBoundingClientRect();
          const table = document.querySelector('table')!.getBoundingClientRect();
          const back = document.querySelector('nav[aria-label="Page navigation"] button')!.getBoundingClientRect();
          return { tableGap: credit.top - table.bottom, backGap: back.top - credit.bottom, creditHeight: credit.height };
        });
        expect(spacing.tableGap).toBeGreaterThanOrEqual(0);
        expect(spacing.tableGap).toBeLessThanOrEqual(8);
        expect(spacing.backGap).toBeGreaterThanOrEqual(0);
        expect(spacing.backGap).toBeLessThanOrEqual(8);
        expect(spacing.creditHeight).toBeGreaterThanOrEqual(44);
        await page.screenshot({ path: testInfo.outputPath(`daily-standings-${mode}-${day.toLowerCase()}-${width}.png`), fullPage: true });
      }
    }
  }
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Leaderboard', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign in with Google', exact: true })).toBeVisible();
});

test('daily errors retry without leaving the page and switching days discards stale responses', async ({ page }) => {
  let unavailable = true;
  const serverNow = Date.now();
  const window = dailyWindow(serverNow);
  const catalog: DailyCatalog = {
    serverNow, today: window.date, yesterday: dailyWindow(serverNow - 86400000).date,
    challenges: DAILY_MODES.map((mode) => ({ ...window, id: dailyChallengeId(window.date, mode), mode, seed: 42, rulesVersion: DAILY_RULES_VERSION })),
  };
  await page.route((url) => url.pathname === '/daily', async (route) => {
    if (unavailable) await route.fulfill({ status: 503, json: { error: 'unavailable' } });
    else await route.fulfill({ json: catalog });
  });
  await page.goto('/?e2e=1');
  await page.getByRole('button', { name: 'Daily Challenge', exact: true }).click();
  await expect(page.getByText('Daily challenges are unavailable.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Play Daily/ })).toBeDisabled();
  unavailable = false;
  await page.getByRole('button', { name: 'Refresh daily challenge', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Play Daily/ })).toBeEnabled();
  await openDailyStandings(page);
  const today = catalog.today;
  let release: () => void = () => {};
  let delivered: () => void = () => {};
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const obsoleteResponse = new Promise<void>((resolve) => { delivered = resolve; });
  await page.route((url) => url.pathname.endsWith('/daily/leaderboard'), async (route) => {
    const url = new URL(route.request().url());
    const date = url.searchParams.get('day')!;
    if (date !== today) await pending;
    await route.fulfill({ json: {
      date, mode: url.searchParams.get('mode'), serverNow: Date.now(), endsAt: Date.parse(`${date}T05:00:00Z`) + 86400000,
      entries: [{ rank: 1, isMine: false, name: date === today ? 'Current result' : 'Stale result', country: 'CA', playerCount: 1,
        controlType: 'touch', score: 100, lines: 1, level: 1, elapsedTicks: 7200, piecesPlaced: 100, createdAt: 1 }], own: [],
    } }).catch(() => {});
    if (date !== today) delivered();
  });
  try {
    const requested = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname.endsWith('/daily/leaderboard') && url.searchParams.get('day') !== today;
    });
    await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption('dailyYesterday');
    await requested;
    await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption('dailyToday');
    await expect(page.getByRole('cell', { name: 'Current result Touch', exact: true })).toBeVisible();
    release();
    await obsoleteResponse;
    await expect(page.getByRole('combobox', { name: 'Match type', exact: true })).toHaveValue('dailyToday');
    await expect(page.getByText('Stale result', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Closed', { exact: true })).toHaveCount(0);
  } finally { release(); }
});

test('daily closure resyncs server time after a suspended browser clock resumes', async ({ page }, testInfo) => {
  let serverNow = Date.parse('2026-09-16T04:59:30Z');
  let catalogReads = 0;
  await page.route((url) => url.pathname === '/daily', async (route) => {
    catalogReads++;
    const window = dailyWindow(serverNow);
    await route.fulfill({ json: {
      serverNow, today: window.date, yesterday: dailyWindow(serverNow - 86400000).date,
      challenges: DAILY_MODES.map((mode) => ({ ...window, id: dailyChallengeId(window.date, mode), mode, seed: 42, rulesVersion: DAILY_RULES_VERSION })),
    } satisfies DailyCatalog });
  });
  // The backend cannot start a ranked run on this simulated day, and this run is never submitted.
  await page.route((url) => url.pathname === '/account/run-tickets', (route) => route.fulfill({ status: 201, json: {
    ticket: `v1.${'A'.repeat(16)}.${'B'.repeat(43)}`, issuedAt: serverNow, expiresAt: serverNow + 3_600_000,
  } satisfies RunTicketGrant }));
  await page.goto('/?e2e=1');
  await signIn(page, testInfo.testId);
  await openDaily(page);
  await page.getByRole('button', { name: /^Play Daily/ }).click();
  await waitForPiece(page);
  await waitForTick(page);
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await expect(page.getByText(/Closes at 00:00 EST/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription(/Leaderboard eligible: today's Daily result/);
  const original = (await readMatch(page))!;
  const readsBeforeHiding = catalogReads;
  await page.evaluate(() => {
    const frozenAt = performance.now();
    Object.defineProperty(performance, 'now', { configurable: true, value: () => frozenAt });
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  serverNow += 60000;
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.getByText(/Closed\. Unranked run\./)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription('Unranked: this Daily challenge has closed.');
  expect(catalogReads).toBe(readsBeforeHiding + 1);
  expect((await readMatch(page))!.matchId).toBe(original.matchId);
  expect((await readMatch(page))!.tick).toBe(original.tick);
  for (const width of [320, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByText(/Closed\. Unranked run\./)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`daily-resynced-${width}.png`) });
  }
});

test('daily rollover switches the hub and restarts without replacing a running board', async ({ page }) => {
  let catalog: DailyCatalog;
  let rollover = false;
  await page.route((url) => url.pathname === '/daily', async (route) => {
    catalog ??= await (await route.fetch()).json() as DailyCatalog;
    const offset = rollover ? 86400000 : 0;
    const challenges = catalog.challenges.map((challenge) => {
      const startsAt = challenge.startsAt + offset;
      const date = new Date(startsAt).toISOString().slice(0, 10);
      return { ...challenge, startsAt, endsAt: challenge.endsAt + offset, date, id: `daily:${date}:${challenge.mode}`, seed: challenge.seed + (rollover ? 1 : 0) };
    });
    await route.fulfill({ json: {
      today: challenges[0].date, yesterday: new Date(challenges[0].startsAt - 86400000).toISOString().slice(0, 10),
      serverNow: rollover ? challenges[0].startsAt + 1000 : challenges[0].endsAt - 6000, challenges,
    } });
  });
  await page.route((url) => url.pathname.endsWith('/daily/leaderboard'), async (route) => {
    const url = new URL(route.request().url());
    const date = url.searchParams.get('day')!;
    await route.fulfill({ json: {
      date, mode: url.searchParams.get('mode'), serverNow: Date.now(), endsAt: Date.parse(`${date}T05:00:00Z`) + 86400000,
      entries: [], own: [],
    } satisfies Omit<DailyLeaderboardPage, 'mode'> & { mode: string | null } });
  });
  await page.goto('/?e2e=1');
  await openDaily(page);
  await page.getByRole('button', { name: /^Play Daily/ }).click();
  await waitForPiece(page);
  await waitForTick(page);
  const original = (await readMatch(page))!.matchId;
  rollover = true;
  await expect(page.getByText('Daily challenge closed. Unranked run.', { exact: true })).toBeVisible({ timeout: 10000 });
  expect((await readMatch(page))!.matchId).toBe(original);
  await restartLocalMatch(page, () => page.keyboard.press('KeyR'));
  expect((await readMatch(page))!.matchId).not.toBe(original);
  await expect(page.getByText('Daily challenge closed. Unranked run.', { exact: true })).toHaveCount(0);
});

for (const mode of ['ultra', 'marathon'] as const) {
  test(`yesterday ${mode} replay is public, pauses while hidden and survives Offline after download`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const replay = await mockDailyWinnerReplay(page, mode);
    const reads: string[] = [];
    const uploads: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/daily/replay') reads.push(request.url());
      if (request.method() === 'POST' && new URL(request.url()).pathname.includes('scores')) uploads.push(request.url());
    });
    await page.goto('/?e2e=1');
    await openDaily(page);
    await page.getByRole('group', { name: 'Daily challenge mode' }).getByRole('button', { name: mode === 'marathon' ? /^Marathon/ : /^Ultra/ }).click();
    await openDailyStandings(page, mode, 'yesterday');
    const winner = page.getByRole('button', { name: `Watch #1 replay by ${replay.entry.name}`, exact: true });
    await expect(page.getByRole('button', { name: /^Watch .* replay by/ })).toHaveCount(1);
    await winner.click();
    await waitForTick(page);
    await expect(page.getByLabel('Replay player', { exact: true })).toHaveText(replay.entry.name);
    await expect(page.getByRole('button', { name: '1x speed', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
    const frozen = await readMatch(page);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      document.dispatchEvent(new Event('visibilitychange'));
      const saved = JSON.parse(localStorage.getItem('neonfall.v1')!);
      localStorage.setItem('neonfall.v1', JSON.stringify({ ...saved, networkMode: 'offline' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'neonfall.v1' }));
    });
    expect(await readMatch(page)).toEqual(frozen);
    await expectCanvasPixels(page);
    expect(await page.getByLabel('Replay player').evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`daily-yesterday-replay-${mode}-390.png`) });
    await page.getByRole('button', { name: 'Resume replay', exact: true }).click();
    await waitForTick(page);
    await restartLocalMatch(page, () => page.getByRole('button', { name: 'Restart replay', exact: true }).click());
    expect(reads).toHaveLength(1);
    await page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem('neonfall.v1')!);
      localStorage.setItem('neonfall.v1', JSON.stringify({ ...saved, networkMode: 'online' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'neonfall.v1' }));
    });
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(winner).toBeFocused();
    await expect(page.getByRole('combobox', { name: 'Match type', exact: true })).toHaveValue('dailyYesterday');
    await expect(page.locator('time')).toHaveAttribute('datetime', replay.challenge.date);
    expect(uploads).toEqual([]);
  });
}

test('daily replay controller selects #1, pauses, changes speed and restores focus', async ({ page }) => {
  const replay = await mockDailyWinnerReplay(page, 'ultra', 'today');
  await installPad(page);
  await page.goto('/?e2e=1');
  await press(page, 12);
  await press(page, 0);
  await expect(page.getByRole('group', { name: 'Daily challenge mode' }).getByRole('button', { name: /^Ultra/ })).toBeFocused();
  await expect(page.getByRole('button', { name: /^Play Daily/ })).toBeEnabled();
  await press(page, 13);
  await press(page, 13);
  await expect(page.getByRole('button', { name: 'Leaderboard', exact: true })).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('button', { name: 'Ultra 2:00', exact: true })).toBeFocused();
  await press(page, 13);
  await press(page, 13);
  await expect(page.getByRole('combobox', { name: 'Input', exact: true })).toBeFocused();
  const leader = page.getByRole('button', { name: /^Watch #1 replay/ });
  await expect(leader).toBeEnabled();
  await press(page, 13);
  await expect(leader).toBeFocused();
  await press(page, 0);
  await waitForTick(page);
  await expect(page.getByRole('button', { name: 'Pause replay', exact: true })).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeFocused();
  const frozen = await readMatch(page);
  await press(page, 15);
  await expect(page.getByRole('button', { name: 'Restart replay', exact: true })).toBeFocused();
  await press(page, 15);
  await expect(page.getByRole('button', { name: '0.25x speed', exact: true })).toBeFocused();
  await press(page, 15);
  await press(page, 15);
  await expect(page.getByRole('button', { name: '1x speed', exact: true })).toBeFocused();
  await press(page, 15);
  await press(page, 0);
  await expect(page.getByRole('button', { name: '2x speed', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(await readMatch(page)).toEqual(frozen);
  await press(page, 12);
  const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
  await expect(slider).toBeFocused();
  await press(page, 15);
  const target = Math.min(frozen!.tick + 300, replay.totalTicks);
  await expect(slider).toHaveValue(String(target));
  await expect.poll(async () => (await readMatch(page))?.tick).toBe(target);
  await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
  await press(page, 14);
  await expect.poll(() => readMatch(page)).toEqual(frozen);
  await expect(page.getByRole('button', { name: '2x speed', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await press(page, 1);
  await expect(leader).toBeFocused();
});

for (const width of [320, 1440]) {
  test(`daily replay joystick seeks, ignores drift and restores its control at ${width}px`, { tag: '@real-countdown' }, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 900 });
    const replay = await mockDailyWinnerReplay(page, 'ultra', 'today');
    await installPad(page);
    await page.goto('/?e2e=1');
    await openDaily(page);
    await openDailyStandings(page);
    const entry = page.getByRole('button', { name: /^Watch #1 replay/ });
    await entry.click();
    await waitForTick(page);
    await press(page, 9);
    const resume = page.getByRole('button', { name: 'Resume replay', exact: true });
    await expect(resume).toBeFocused();
    const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
    await stickSequence(page, [{ horizontal: 0, vertical: -0.8 }, { horizontal: 0, vertical: 0 }]);
    await expect(slider).toBeFocused();
    const before = await readMatch(page);
    await stickSequence(page, [{ horizontal: 0.3, vertical: 0.25 }, { horizontal: 0, vertical: 0 }]);
    expect(await readMatch(page)).toEqual(before);
    await stick(page, 0.8, 0);
    await expect(slider).toHaveValue(String(replay.totalTicks));
    await stick(page, 0, 0);
    await expect.poll(async () => (await readMatch(page))?.tick).toBe(replay.totalTicks);
    await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
    await expect(slider).toBeFocused();
    await stickSequence(page, [{ horizontal: -0.8, vertical: 0 }, { horizontal: 0, vertical: 0 }]);
    const target = replay.totalTicks - 300;
    await expect.poll(async () => (await readMatch(page))?.tick).toBe(target);
    await expect(resume).toBeEnabled();
    await stickSequence(page, [{ horizontal: 0, vertical: 0.8 }, { horizontal: 0, vertical: 0 }]);
    await expect(resume).toBeFocused();
    await stickSequence(page, [{ horizontal: 0.8, vertical: 0 }, { horizontal: 0, vertical: 0 }]);
    const restart = page.getByRole('button', { name: 'Restart replay', exact: true });
    await expect(restart).toBeFocused();
    await stickSequence(page, [{ horizontal: 0, vertical: -0.8 }, { horizontal: 0, vertical: 0 }]);
    await expect(slider).toBeFocused();
    await stickSequence(page, [{ horizontal: 0, vertical: 0.8 }, { horizontal: 0, vertical: 0 }]);
    await expect(restart).toBeFocused();
    await press(page, 9);
    await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(target);
    await press(page, 9);
    await expect(resume).toBeEnabled();
    expect((await readMatch(page))!.localPlayerId).toBeNull();
    await press(page, 1);
    await expect(entry).toBeFocused();
  });
}

for (const mode of ['ultra', 'marathon'] as const) {
  test(`daily ${mode} replay timeline refreshes the board while scrubbing and follows playback`, async ({ page }, testInfo) => {
    const replay = await mockDailyWinnerReplay(page, mode, 'today');
    const config = localMatchConfig({ ...dailyMatchRequest(replay.challenge), gameConfig: {
      rotationMode: replay.rotationMode, softDropMultiplier: replay.softDropMultiplier,
    } });
    config.boards[0].players[0].local = false;
    config.boards[0].players[0].name = replay.entry.name;
    const requests: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/daily/replay' || request.method() === 'POST') requests.push(request.url());
    });
    await page.goto('/?e2e=1');
    const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
    await openDaily(page);
    await page.getByRole('group', { name: 'Daily challenge mode' }).getByRole('button', { name: mode === 'ultra' ? /^Ultra/ : /^Marathon/ }).click();
    await openDailyStandings(page, mode);
    await page.getByRole('button', { name: /^Watch #1 replay/ }).click();
    await waitForTick(page);
    await page.getByRole('button', { name: 'Pause replay', exact: true }).click();
    const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
    await expect(slider).toBeEnabled();
    const expectPosition = async (target: number) => {
      await expect.poll(async () => (await readMatch(page))?.tick).toBe(target);
      await expect(slider).toHaveValue(String(target));
      const expected = playMatchReplay({ version: 1, config, frames: replay.frames, totalTicks: target }).snapshot();
      const actual = await page.evaluate(() => {
        const snapshot = window.__neonfall!.snapshot!;
        return { tick: snapshot.tick, finished: snapshot.finished, cells: Array.from(snapshot.boards[0].cells),
          stats: snapshot.boards[0].stats, pilots: snapshot.boards[0].pilots };
      });
      expect(actual).toEqual({ tick: expected.tick, finished: expected.finished, cells: Array.from(expected.boards[0].cells),
        stats: expected.boards[0].stats, pilots: expected.boards[0].pilots });
      await expect(page.getByRole('group', { name: 'Match time', exact: true })).toContainText(formatTime(target));
      await expect(page.getByLabel('Replay progress', { exact: true })).toHaveText(`${formatTime(target)} / ${formatTime(replay.totalTicks)}`);
      const stats = page.getByRole('group', { name: 'Well 1 statistics', exact: true });
      for (const stat of ['score', 'lines', 'level'] as const) {
        await expect.poll(async () => Number((await stats.locator(`[data-stat="${stat}"]`).textContent())!.replace(/[^0-9]/g, '')))
          .toBe(expected.boards[0].stats[stat]);
      }
    };
    await slider.focus();
    await page.keyboard.press('End');
    await expectPosition(replay.totalTicks);
    await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
    await page.keyboard.press('Home');
    await expectPosition(0);
    await expect(page.getByText('Replay finished', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
    await page.keyboard.press('ArrowRight');
    await expectPosition(Math.min(300, replay.totalTicks));
    await page.keyboard.press('Home');
    await expectPosition(0);
    const bounds = (await slider.boundingBox())!;
    await page.mouse.move(bounds.x + bounds.width * 0.25, bounds.y + bounds.height / 2);
    await page.mouse.down();
    await expectPosition(Number(await slider.inputValue()));
    await page.mouse.move(bounds.x + bounds.width * 0.7, bounds.y + bounds.height / 2, { steps: 5 });
    const scrubbed = Number(await slider.inputValue());
    expect(scrubbed).toBeGreaterThan(replay.totalTicks / 2);
    await expectPosition(scrubbed);
    await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
    await page.mouse.up();
    await expectPosition(scrubbed);
    for (const viewport of [{ width: 320, height: 640 }, { width: 390, height: 844 }, { width: 1440, height: 900 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(viewport);
      const track = (await slider.boundingBox())!;
      const controls = (await page.getByRole('group', { name: 'Replay controls', exact: true }).boundingBox())!;
      const canvas = (await page.locator('canvas').boundingBox())!;
      expect(track.height).toBeGreaterThanOrEqual(44);
      expect(track.x).toBeGreaterThanOrEqual(0);
      expect(track.x + track.width).toBeLessThanOrEqual(viewport.width);
      expect(controls.y).toBeGreaterThanOrEqual(canvas.y + canvas.height - 1);
      expect(controls.y + controls.height).toBeLessThanOrEqual(viewport.height);
      const holdLabel = page.getByText('Hold', { exact: true });
      const nextLabel = page.getByText('Next', { exact: true });
      const holdBounds = (await holdLabel.boundingBox())!;
      expect(holdBounds.x + holdBounds.width).toBeLessThanOrEqual((await nextLabel.boundingBox())!.x);
      expect(await holdLabel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      expect(await nextLabel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expectCanvasPixels(page);
      await page.screenshot({ path: testInfo.outputPath(`replay-timeline-${mode}-${viewport.width}.png`) });
    }
    await slider.focus();
    await page.keyboard.press('Home');
    await expectPosition(0);
    await page.getByRole('button', { name: '2x speed', exact: true }).click();
    await page.getByRole('button', { name: 'Resume replay', exact: true }).click();
    await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(0);
    const runningBounds = (await slider.boundingBox())!;
    await page.mouse.move(runningBounds.x + runningBounds.width * 0.2, runningBounds.y + runningBounds.height / 2);
    await page.mouse.down();
    const runningTarget = Number(await slider.inputValue());
    await expectPosition(runningTarget);
    await page.mouse.up();
    await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(runningTarget);
    await expect(page.getByRole('button', { name: '2x speed', exact: true })).toHaveAttribute('aria-pressed', 'true');
    expect(requests).toHaveLength(1);
    expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
  });
}

test('daily replay Back resolves Today to Yesterday after reset and retains Input and focus', async ({ page }) => {
  const recording = await mockDailyWinnerReplay(page, 'ultra', 'today');
  let serverNow = recording.challenge.startsAt + 60_000;
  await page.route((url) => url.pathname === '/daily', (route) => {
    const window = dailyWindow(serverNow);
    return route.fulfill({ json: { serverNow, today: window.date, yesterday: dailyWindow(serverNow - 86400000).date,
      challenges: DAILY_MODES.map((mode) => ({ ...window, id: dailyChallengeId(window.date, mode), mode, seed: 42, rulesVersion: DAILY_RULES_VERSION })),
    } satisfies DailyCatalog });
  });
  await page.goto('/?e2e=1');
  await openDaily(page);
  await openDailyStandings(page);
  await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption('keyboard');
  const watch = page.getByRole('button', { name: /^Watch #1 replay/ });
  await watch.click();
  await waitForTick(page);
  serverNow += 86400000;
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Match type', exact: true })).toHaveValue('dailyYesterday');
  await expect(page.getByRole('combobox', { name: 'Input', exact: true })).toHaveValue('keyboard');
  await expect(page.locator('time')).toHaveAttribute('datetime', recording.challenge.date);
  await expect(watch).toBeFocused();
});

test('daily replay unavailable, changed, retry and cancelled downloads never start another game', async ({ page }) => {
  await mockDailyWinnerReplay(page, 'ultra', 'today');
  let status = 404;
  await page.route((url) => url.pathname === '/daily/replay', async (route) => {
    if (status === 200) await route.fallback();
    else await route.fulfill({ status, json: { error: 'test response' } });
  });
  await page.goto('/?e2e=1');
  await openDaily(page);
  await openDailyStandings(page);
  for (const code of [404, 409, 503]) {
    status = code;
    await page.getByRole('button', { name: /^Watch #1 replay/ }).click();
    await expect(page.getByText(code === 404 ? 'Replay unavailable.' : code === 409 ? 'The leader has changed.' : 'The replay could not be loaded.', { exact: true })).toBeVisible();
    await expect(page.locator('canvas:not([data-backdrop])')).toHaveCount(0);
    if (code === 503) {
      status = 200;
      await page.getByRole('button', { name: 'Retry', exact: true }).click();
      await waitForTick(page);
    }
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('button', { name: /^Watch #1 replay/ })).toBeFocused();
  }
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => url.pathname === '/daily/replay', async (route) => { await gate; await route.fallback().catch(() => {}); });
  const requested = page.waitForRequest((request) => new URL(request.url()).pathname === '/daily/replay');
  await page.getByRole('button', { name: /^Watch #1 replay/ }).click();
  await requested;
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  release();
  await expect(page.getByRole('heading', { name: 'Leaderboard', exact: true })).toBeVisible();
  await expect(page.locator('canvas:not([data-backdrop])')).toHaveCount(0);
});