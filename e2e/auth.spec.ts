import { expect } from '@playwright/test';
import { test } from './fixtures';
import { isLeaderboardReplay, type LeaderboardPage } from '@neonfall/core/net';
import { ACHIEVEMENT_IDS } from '@neonfall/core/net/profile';
import { accountHeaders, fakeGoogle, gamerTagFor, signIn } from './authHarness';
import { anonTagFor,
  BACKEND_URL,
  climbToMainMenu,
  chooseLanguage,
  dropPiece,
  expectCanvasPixels,
  finishLocalPlayer,
  finishMatch,
  guestTag,
  hostRoom,
  joinRoom,
  leaveSettings,
  openApp,
  openOnlineRoomSetup,
  openSettingsSection,
  presetOnline,
  nextSettledScoreUpload,
  pressSystemBack,
  readMatch,
  resumeMatch,
  startLocalVersus,
  startRoom,
  startSolo,
  waitForPiece,
} from './harness';
import { installPad, press } from './gamepadHarness';

for (const status of [401, 503]) {
  test(`automatic session failure ${status} is silent until an explicit sign-in`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 844 });
    await presetOnline(page, 'TestGuest');
    await page.addInitScript(() => {
      localStorage.setItem('neonfall.account.v1', JSON.stringify({
        sessionId: 'remembered-marker-123', expiresAt: Date.now() + 60_000,
      }));
    });
    let release = () => {};
    let checks = 0;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route(`${BACKEND_URL}/auth/session`, async route => {
      checks++;
      await pending;
      await route.fulfill({ status, contentType: 'application/json', body: '{}' }).catch(() => {});
    });
    await page.route(`${BACKEND_URL}/auth/google/start`, route =>
      route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }),
    );
    try {
      await openApp(page);
      await expect.poll(() => checks).toBeGreaterThan(0);
      const button = page.getByRole('button', { name: 'Sign in with Google', exact: true });
      await expect(button).toBeEnabled();
      await expect(button).toHaveText('Sign in');
      await expect(page.getByText('Checking account...', { exact: true })).toHaveCount(0);
      await expect(page.getByRole('status')).toHaveCount(0);
      const restored = page.waitForResponse(response => new URL(response.url()).pathname === '/auth/session');
      release();
      await restored;
      await expect.poll(() => page.evaluate(() => localStorage.getItem('neonfall.account.v1') === null))
        .toBe(status === 401);
      await expect(page.getByRole('status')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`silent-restore-${status}.png`) });
      await button.click();
      await expect(page.getByRole('status')).toHaveText('Google sign-in is unavailable.');
    } finally { release(); }
  });
}

for (const width of [320, 390, 1440]) {
  test(`account link stays compact and clear of gameplay controls at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await fakeGoogle(page.context(), `layout-account-${width}`);
    await presetOnline(page, 'Familiar');
    await openApp(page);
    await expect(page.getByText('Neon stacking', { exact: true })).toHaveCount(0);
    const signInButton = page.getByRole('button', { name: 'Sign in with Google', exact: true });
    await expect(signInButton).toHaveText('Sign in');
    await expect(signInButton).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const link = await signInButton.boundingBox();
    const name = await page.locator('[data-guest-name]').boundingBox();
    const play = await page.getByRole('button', { name: /^Single Player/ }).boundingBox();
    expect(link!.width).toBeLessThan(120);
    expect(Math.abs(link!.y + link!.height / 2 - name!.y - name!.height / 2)).toBeLessThan(1);
    expect(name!.x + name!.width).toBeLessThanOrEqual(link!.x);
    expect(link!.y + link!.height).toBeLessThanOrEqual(play!.y);
    expect(link!.x).toBeGreaterThanOrEqual(0);
    expect(link!.x + link!.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`account-link-${width}.png`) });
    const tag = await signIn(page);
    const publicName = page.getByLabel('Gamer tag', { exact: true });
    await expect(publicName).toHaveText(tag);
    await expect(page.locator('[data-guest-name]')).toHaveCount(0);
    await expect(page.getByText(guestTag('Familiar'), { exact: true })).toHaveCount(0);
    const publicBounds = (await publicName.boundingBox())!;
    const signOutBounds = (await page.getByRole('button', { name: 'Sign out', exact: true }).boundingBox())!;
    expect(publicBounds.x).toBeGreaterThanOrEqual(0);
    expect(publicBounds.x + publicBounds.width).toBeLessThanOrEqual(signOutBounds.x);
    expect(signOutBounds.x + signOutBounds.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`account-name-${width}.png`) });
    expect(publicBounds.height).toBeGreaterThanOrEqual(44);
    await publicName.click();
    await expect(page.locator('[data-profile-name]')).toHaveText(tag);
    await pressSystemBack(page);
    await expect(publicName).toBeFocused();
    await publicName.press('Enter');
    await expect(page.locator('[data-profile-name]')).toHaveText(tag);
    await expect(page.locator('[data-achievement]')).toHaveCount(ACHIEVEMENT_IDS.length);
    await expect(page.locator('[data-achievement][data-unlocked="true"]')).toHaveCount(0);
    const unachieved = page.locator('[data-unachieved-toggle]');
    await expect(unachieved).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('[data-achievement]:visible')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`profile-empty-${width}.png`) });
    await unachieved.press('Enter');
    await expect(page.locator('[data-achievement]:visible')).toHaveCount(ACHIEVEMENT_IDS.length);
    await unachieved.press('Space');
    await expect(page.locator('[data-achievement]:visible')).toHaveCount(0);
    await expect(unachieved).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(publicName).toBeFocused();
    await expect(page.locator('[data-profile-entry]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Profile', exact: true })).toHaveCount(0);
  });
}

for (const language of ['en', 'fr', 'ja', 'ru'] as const) {
  test(`profile achievements fit and preserve navigation in ${language}`, async ({ page }, testInfo) => {
    await installPad(page);
    await presetOnline(page, 'Profile');
    await openApp(page);
    const tag = await signIn(page, `profile-${language}-${testInfo.testId}`);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await chooseLanguage(page, language);
    await pressSystemBack(page);
    let unavailable = false;
    await page.route(`${BACKEND_URL}/account/profile`, (route) => route.fulfill(unavailable
      ? { status: 503, contentType: 'application/json', body: '{}' }
      : { contentType: 'application/json', body: JSON.stringify({ gamerTag: tag, serverNow: Date.now(),
        unlocks: ['daily_first', 'daily_streak_5', 'daily_pps_1', 'daily_lps_0_25', 'tournament_first_match', 'daily_lines_100', 'daily_lines_1000']
          .map((id) => ({ id, definitionVersion: 1, unlockedAt: Date.now() })),
        dailyLines: { date: new Date(Date.now() - 5 * 3600_000).toISOString().slice(0, 10), lines: 12_345 }, dailyRuns: 7,
        totals: { games: 1_234, lines: 56_789, pieces: 123_456, ticks: (125 * 60 + 7) * 3_600 },
        dailyModes: ['ultra'], dailyStreak: { lastCompletedDate: new Date(Date.now() - 5 * 3600_000).toISOString().slice(0, 10), length: 7 } }) }));
    const entry = page.locator('[data-gamer-tag]');
    await entry.focus();
    await press(page, 0);
    await expect(page.locator('[data-profile-name]')).toHaveText(tag);
    await expect(page.locator('[data-pad-initial]')).toBeFocused();
    const unachieved = page.locator('[data-unachieved-toggle]');
    for (const viewport of [{ width: 320, height: 700 }, { width: 390, height: 700 }, { width: 1440, height: 900 }, { width: 568, height: 320 }]) {
      await page.setViewportSize(viewport);
      await expect(page.locator('[data-achievement]')).toHaveCount(ACHIEVEMENT_IDS.length);
      await expect(page.locator('[data-achievement][data-unlocked="true"]')).toHaveCount(7);
      await expect(unachieved).toHaveAttribute('aria-expanded', 'false');
      await expect(page.locator('[data-achievement-state="earned"]:visible')).toHaveCount(7);
      await expect(page.locator('[data-achievement-state="progress"]:visible')).toHaveCount(10);
      await expect(page.locator('[data-achievement-state="unachieved"]:visible')).toHaveCount(0);
      await expect(page.locator('[data-achievement="daily_lines_10000"] progress')).toHaveAttribute('value', '10000');
      await expect(page.locator('[data-achievement="daily_lines_20000"] progress')).toHaveAttribute('value', '12345');
      await expect(page.locator('[data-achievement="daily_lines_20000"] progress')).toHaveAttribute('max', '20000');
      await expect(page.locator('[data-achievement="daily_both_modes"] progress')).toHaveAttribute('value', '1');
      await expect(page.locator('[data-achievement="daily_both_modes"] progress')).toHaveAttribute('max', '3');
      await expect(page.locator('[data-achievement="daily_streak_10"] progress')).toHaveAttribute('value', '7');
      await expect(page.locator('[data-achievement="daily_runs_10000"] progress')).toHaveAttribute('value', '7');
      await expect(page.locator('[data-achievement="daily_runs_10000"] progress')).toHaveAttribute('max', '10000');
      const stats = await page.locator('[data-profile-stat]').evaluateAll((items) => items.map((item) => {
        const bounds = item.getBoundingClientRect();
        return { id: (item as HTMLElement).dataset.profileStat, text: item.querySelector('dd')!.textContent,
          fits: bounds.left >= 0 && bounds.right <= innerWidth && [...item.children].every((part) => part.scrollWidth <= part.clientWidth + 1) };
      }));
      expect(stats.map(({ id }) => id)).toEqual(['games', 'lines', 'pieces', 'time']);
      expect(stats.every(({ fits }) => fits)).toBe(true);
      expect(stats[0]!.text).toBe(new Intl.NumberFormat(language).format(1_234));
      // Hours and minutes each keep their unit on one line.
      expect(await page.locator('[data-play-time-part]').evaluateAll((parts) => parts.map((part) => part.getClientRects().length)))
        .toEqual([1, 1]);
      // No value wraps: every one is as tall as the single-line games count.
      const valueHeights = await page.locator('[data-profile-stat] dd').evaluateAll((values) => values.map((value) => Math.round(value.getBoundingClientRect().height)));
      expect(new Set(valueHeights).size).toBe(1);
      const layout = await page.locator('[data-profile-stats]').evaluate((stats) => {
        const frame = stats.parentElement!.getBoundingClientRect().width;
        const rows = (selector: string) => new Set([...document.querySelectorAll(selector)].map((item) => Math.round(item.getBoundingClientRect().top))).size;
        const columns = (selector: string) => new Set([...document.querySelectorAll(selector)].map((item) => Math.round(item.getBoundingClientRect().left))).size;
        return { frame, statRows: rows('[data-profile-stat]'), cardColumns: columns('[data-achievement-state="earned"]') };
      });
      expect(layout).toEqual({ frame: Math.min(960, viewport.width - 48), ...viewport.width >= 1440 ? { statRows: 1, cardColumns: 5 }
        : { statRows: 2, cardColumns: viewport.width >= 568 ? 2 : 1 } });
      for (const [state, count] of [['earned', 7], ['progress', 10]] as const) {
        const toggle = page.locator(`[data-achievement-group-toggle="${state}"]`);
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await expect(page.locator(`[data-achievement-state="${state}"]:visible`)).toHaveCount(0);
        await toggle.press('Enter');
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await expect(page.locator(`[data-achievement-state="${state}"]:visible`)).toHaveCount(count);
      }
      await page.locator('[data-profile-name]').scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`profile-default-${language}-${viewport.width}.png`) });
      await unachieved.scrollIntoViewIfNeeded();
      const bounds = (await unachieved.boundingBox())!;
      expect(bounds.height).toBeGreaterThanOrEqual(44);
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
      expect(await unachieved.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`profile-collapsed-${language}-${viewport.width}.png`) });
      await unachieved.click();
      await expect(unachieved).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator('[data-achievement]:visible')).toHaveCount(ACHIEVEMENT_IDS.length);
      await expect(page.locator('[data-achievement="daily_pps_1"]')).toHaveAttribute('data-unlocked', 'true');
      await expect(page.locator('[data-achievement="daily_lps_0_25"]')).toHaveAttribute('data-unlocked', 'true');
      await expect(page.locator('[data-achievement="daily_pps_2"]')).toHaveAttribute('data-unlocked', 'false');
      await expect(page.locator('[data-achievement="daily_lps_0_75"]')).toHaveAttribute('data-unlocked', 'false');
      const fit = await page.locator('[data-achievement]').evaluateAll((items) => items.every((item) => {
        const bounds = item.getBoundingClientRect();
        const footer = item.querySelector('[data-achievement-footer]')!.getBoundingClientRect();
        const centre = (rect: DOMRect) => (rect.left + rect.right) / 2;
        // Every footer part (bar, count, status) stays inside the card, and the status stays centred.
        const parts = [...item.querySelectorAll('[data-achievement-footer] > *, [data-achievement-footer] > * > *')].map((part) => part.getBoundingClientRect());
        const status = item.querySelector('[data-achievement-footer] > span')!.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= innerWidth && [...item.querySelectorAll('h4, p')].every((text) => text.scrollWidth <= text.clientWidth + 1)
          && footer.left >= bounds.left && footer.right <= bounds.right
          && parts.every((part) => part.left >= footer.left - 0.5 && part.right <= footer.right + 0.5)
          && Math.abs(centre(status) - centre(bounds)) <= 1;
      }));
      expect(fit).toBe(true);
      await page.locator('[data-profile-name]').scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`profile-${language}-${viewport.width}.png`) });
      await page.locator('[data-achievement="daily_pps_1"]').screenshot({ path: testInfo.outputPath(`profile-pps-${language}-${viewport.width}.png`) });
      await page.locator('[data-achievement="daily_lps_0_75"]').screenshot({ path: testInfo.outputPath(`profile-lps-${language}-${viewport.width}.png`) });
      await unachieved.press('Space');
      await expect(unachieved).toHaveAttribute('aria-expanded', 'false');
      await expect(page.locator('[data-achievement]:visible')).toHaveCount(17);
    }
    await press(page, 13);
    await expect(page.locator('nav button')).toBeFocused();
    await press(page, 12);
    await expect(unachieved).toBeFocused();
    await press(page, 0);
    await expect(unachieved).toHaveAttribute('aria-expanded', 'true');
    await press(page, 13);
    await expect(page.locator('[data-achievement-group="unachieved"]')).toBeFocused();
    await press(page, 1);
    await expect(entry).toBeFocused();
    unavailable = true;
    await entry.click();
    await expect(page.getByRole('status')).toBeVisible();
    await expect(page.locator('[data-achievement]')).toHaveCount(0);
    unavailable = false;
    await page.locator('button').filter({ has: page.locator('svg.lucide-refresh-cw') }).click();
    await expect(page.locator('[data-achievement]')).toHaveCount(ACHIEVEMENT_IDS.length);
    await expect(unachieved).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('[data-achievement]:visible')).toHaveCount(17);
    const earned = page.locator('[data-achievement-group-toggle="earned"]');
    await earned.click();
    await expect(page.locator('[data-achievement]:visible')).toHaveCount(10);
    await unachieved.click();
    await expect(unachieved).toHaveAttribute('aria-expanded', 'true');
    const refresh = page.locator('button').filter({ has: page.locator('svg.lucide-refresh-cw') });
    await refresh.click();
    await expect(refresh).toBeEnabled();
    await expect(unachieved).toHaveAttribute('aria-expanded', 'false');
    await expect(earned).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('[data-achievement]:visible')).toHaveCount(17);
    await page.keyboard.press('Escape');
    await expect(entry).toBeFocused();
  });
}

for (const width of [320, 1440]) {
  test(`online setup uses the read-only gamer tag and preserves the guest nickname at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await fakeGoogle(page.context(), `online-name-${width}`);
    await presetOnline(page, 'TestGuest');
    await openApp(page);
    const tag = await signIn(page);
    await openOnlineRoomSetup(page, 'TestGuest', true);
    const name = page.locator('[data-player-name]');
    await expect(name).toHaveText(tag);
    await expect(page.getByRole('textbox', { name: 'Your name' })).toHaveCount(0);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).nickname)).toBe(anonTagFor('TestGuest'));
    expect(await page.evaluate(() => localStorage.getItem('neonfall.account.v1'))).not.toContain(tag);
    const bounds = (await name.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    expect(await name.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`online-account-name-${width}.png`) });

    await page.getByRole('button', { name: 'Host a room', exact: true }).click();
    await page.getByRole('button', { name: width === 320 ? 'Public' : 'Private', exact: true }).click();
    await page.getByRole('button', { name: 'Create room', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: tag })).toHaveCount(1);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).nickname)).toBe(anonTagFor('TestGuest'));
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Host a room', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Multiplayer', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.locator('[data-guest-name]')).toHaveText(guestTag('TestGuest'));
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Online/ }).click();
    await expect(name).toHaveText(guestTag('TestGuest'));
    await page.getByRole('button', { name: 'Host a room', exact: true }).click();
    await page.getByRole('button', { name: 'Private', exact: true }).click();
    await page.getByRole('button', { name: 'Create room', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: guestTag('TestGuest') })).toHaveCount(1);
  });
}

test('online setup follows cross-tab sign-in and sign-out without replacing the guest nickname', async ({ page }) => {
  await fakeGoogle(page.context(), 'online-cross-tab-name');
  await presetOnline(page, 'GuestNick');
  await openApp(page);
  const other = await page.context().newPage();
  try {
    await openApp(other);
    await page.bringToFront();
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Online/ }).click();
    const name = page.locator('[data-player-name]');
    await expect(name).toHaveText(guestTag('GuestNick'));
    const tag = await signIn(other);
    await expect(name).toHaveText(tag);
    await page.bringToFront();
    await page.getByRole('button', { name: 'Host a room', exact: true }).click();
    await page.getByRole('button', { name: 'Private', exact: true }).click();
    await page.getByRole('button', { name: 'Create room', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: tag })).toHaveCount(1);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).nickname)).toBe(anonTagFor('GuestNick'));
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Host a room', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Multiplayer', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await other.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.bringToFront();
    await expect(page.locator('[data-guest-name]')).toHaveText(guestTag('GuestNick'));
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Online/ }).click();
    await expect(name).toHaveText(guestTag('GuestNick'));
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).nickname)).toBe(anonTagFor('GuestNick'));
  } finally { await other.close(); }
});

test('long nicknames share the account row without clipping on a narrow screen', async ({ page }, testInfo) => {
  const nickname = 'WWWWWWWWWW';
  await page.setViewportSize({ width: 320, height: 740 });
  await presetOnline(page, nickname);
  await openApp(page);
  const name = page.locator('[data-guest-name]');
  const link = page.getByRole('button', { name: 'Sign in with Google', exact: true });
  await expect(name).toHaveText(guestTag(nickname));
  await expect(link).toBeVisible();
  const nameBounds = (await name.boundingBox())!;
  const linkBounds = (await link.boundingBox())!;
  expect(nameBounds.x + nameBounds.width).toBeLessThanOrEqual(linkBounds.x);
  expect(linkBounds.x + linkBounds.width).toBeLessThanOrEqual(320);
  expect(await name.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await link.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('long-nickname-row.png') });
});

test('guests play and keep local records without authentication or score-upload traffic', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(message: unknown, options?: StructuredSerializeOptions | Transferable[]) {
      const command = message as { type?: string; recordMaxTicks?: number; recordMaxFrames?: number };
      if (command.type === 'start') sessionStorage.setItem('localReplayLimits', JSON.stringify([command.recordMaxTicks, command.recordMaxFrames]));
      Reflect.apply(post, this, options === undefined ? [message] : [message, options]);
    };
  });
  await presetOnline(page, 'GstScorer');
  const auth: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.hostname.includes('google') || url.pathname.startsWith('/auth/') ||
      (request.method() === 'POST' && url.pathname.endsWith('/scores')))
      auth.push(url.pathname);
  });
  await openApp(page);
  await startSolo(page, 'Marathon', { fastCountdown: true });
  await finishMatch(page);
  await expect(page.getByText('Guest game. No score submitted.', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('localReplayLimits')!))).toEqual([216000, 120000]);
  expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toContain('marathon');
  const terminal = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
  const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
  await page.getByRole('button', { name: 'Replay', exact: true }).click();
  const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
  await expect(slider).toBeEnabled();
  await slider.press('End');
  await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Single Player', exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
  expect(auth).toEqual([]);
});

test('Google sign-in restores without Google traffic and personalizes the same account across profiles', { tag: '@serial' }, async ({
  page,
  browser,
  baseURL,
}) => {
  await page.clock.install();
  await fakeGoogle(page.context(), 'same-google-account');
  await presetOnline(page, 'AccScorer');
  await openApp(page);
  const tag = await signIn(page);
  const cookies = await page.context().cookies();
  expect(cookies.find((cookie) => cookie.name === 'neonfall-local-session')).toMatchObject({
    httpOnly: true,
    sameSite: 'Lax',
  });
  expect(await page.evaluate(() => document.cookie)).not.toContain('neonfall-local-session');
  const googleRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).hostname.includes('google')) googleRequests.push(request.url());
  });
  await openApp(page);
  await expect(page.getByLabel('Gamer tag', { exact: true })).toHaveText(tag);
  await expect(page.getByText(guestTag('AccScorer'), { exact: true })).toHaveCount(0);
  expect(googleRequests).toEqual([]);
  const saved = nextSettledScoreUpload(page);
  await startSolo(page, 'Marathon', { fastCountdown: true });
  await finishMatch(page);
  expect((await saved).status).toBe(201);
  const otherContext = await browser.newContext({ baseURL: baseURL! });
  try {
    await fakeGoogle(otherContext, 'same-google-account');
    const other = await otherContext.newPage();
    await presetOnline(other, 'OtherNick');
    await openApp(other);
    expect(await signIn(other)).toBe(tag);
    await expect(other.getByRole('dialog')).toHaveCount(0);
    await other.getByRole('button', { name: 'Leaderboard', exact: true }).click();
    await expect(other.getByRole('row').filter({ hasText: tag })
      .and(other.locator('[class*="mine"]'))).toHaveCount(1);
  } finally {
    await otherContext.close();
  }
});

test('a signed-in player deletes their account and gamer tag from Settings, and guests are never offered it', { tag: ['@serial', '@real-countdown'] }, async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await fakeGoogle(page.context(), `delete-account-${testInfo.testId}`);
  await presetOnline(page, 'DelScorer');
  await openApp(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await openSettingsSection(page, 'data');
  await expect(page.getByRole('button', { name: 'Reset local stats', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete my account', exact: true })).toHaveCount(0);
  await leaveSettings(page);

  const tag = await signIn(page);
  const saved = nextSettledScoreUpload(page);
  await startSolo(page, 'Marathon');
  await finishMatch(page);
  expect((await saved).status).toBe(201);
  await climbToMainMenu(page);
  await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
  const mine = page.getByRole('row').filter({ hasText: tag }).and(page.locator('[class*="mine"]'));
  await expect(mine).toHaveCount(1);
  await climbToMainMenu(page);

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await openSettingsSection(page, 'data');
  const remove = page.getByRole('button', { name: 'Delete my account', exact: true });
  await expect(remove).toBeEnabled();
  await expect(page.getByText(new RegExp(`saved for ${tag},`))).toBeVisible();
  await remove.click();
  const dialog = page.getByRole('dialog', { name: 'Delete your account?', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(`Your gamer tag ${tag} is deleted too: anyone can then claim it, and you will be signed out.`);
  await expect(dialog).toContainText('Your achievements and Daily progress are also permanently deleted.');
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(remove).toBeFocused();
  await remove.click();
  await page.screenshot({ path: testInfo.outputPath('delete-account-320.png') });

  const deleted = page.waitForResponse((response) => new URL(response.url()).pathname === '/account/delete');
  await dialog.getByRole('button', { name: 'Delete account', exact: true }).click();
  const response = await deleted;
  expect(response.status()).toBe(200);
  expect(response.request().postData()).toBeNull();
  const body = await response.json() as { deleted: { scores: number; daily: number } };
  expect(body.deleted.scores).toBeGreaterThanOrEqual(1);
  await expect(dialog).toHaveCount(0);
  const done = page.getByRole('status').filter({ hasText: 'Your account has been deleted and you are signed out.' });
  await expect(done).toBeFocused();
  expect(await page.evaluate(() => localStorage.getItem('neonfall.account.v1'))).toBeNull();
  await leaveSettings(page);
  await expect(page.getByRole('button', { name: 'Sign in with Google', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
  // The board may now be empty, so wait for loading to finish rather than for a row.
  await expect(page.locator('[data-pad-scroll][aria-busy="false"]')).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: tag })).toHaveCount(0);
  await climbToMainMenu(page);

  // The same Google account is new again: it is asked for a tag, and Cancel leaves it a guest.
  const opened = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click();
  await (await opened).getByRole('button', { name: 'Continue', exact: true }).click();
  const choose = page.getByRole('dialog', { name: 'Choose your gamer tag', exact: true });
  await expect(choose).toBeVisible();
  await choose.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign in with Google', exact: true })).toBeVisible();

  const otherContext = await browser.newContext({ baseURL: baseURL! });
  try {
    const other = await otherContext.newPage();
    await fakeGoogle(otherContext, `reclaim-${testInfo.testId}`);
    await presetOnline(other, 'Reclaimer');
    await openApp(other);
    const reopened = other.waitForEvent('popup');
    await other.getByRole('button', { name: 'Sign in with Google', exact: true }).click();
    await (await reopened).getByRole('button', { name: 'Continue', exact: true }).click();
    const reclaim = other.getByRole('dialog', { name: 'Choose your gamer tag', exact: true });
    await reclaim.getByLabel('Gamer tag', { exact: true }).fill(tag.toLowerCase());
    await reclaim.getByRole('button', { name: 'Save gamer tag', exact: true }).click();
    await expect(other.getByLabel('Gamer tag', { exact: true })).toHaveText(tag.toLowerCase());
  } finally {
    await otherContext.close();
  }
});

test('a new account must choose a valid, unused gamer tag before it is signed in', { tag: '@serial' }, async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 780 });
  const taken = gamerTagFor(`taken-${testInfo.testId}`);
  const owner = await browser.newContext({ baseURL: baseURL! });
  try {
    const ownerPage = await owner.newPage();
    await presetOnline(ownerPage, 'Owner');
    await openApp(ownerPage);
    await signIn(ownerPage, `taken-${testInfo.testId}`);
  } finally {
    await owner.close();
  }

  await fakeGoogle(page.context(), `choosing-${testInfo.testId}`);
  await presetOnline(page, 'Chooser');
  await openApp(page);
  const opened = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click();
  const popup = await opened;
  await popup.getByRole('button', { name: 'Continue', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Choose your gamer tag', exact: true });
  await expect(dialog).toBeVisible();
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(dialog).toContainText('It must be unique and cannot be changed later.');
  expect(await page.evaluate(() => localStorage.getItem('neonfall.account.v1'))).toBeNull();
  const input = dialog.getByLabel('Gamer tag', { exact: true });
  const save = dialog.getByRole('button', { name: 'Save gamer tag', exact: true });
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute('maxlength', '10');
  for (const [value, message] of [['abcd', 'Use 5 to 10 letters, digits, _ or -.'], ['Neo Fox', 'Use 5 to 10 letters, digits, _ or -.'],
    ['FuckYou', 'Please choose another gamer tag.'], ['f_u_c_k', 'Please choose another gamer tag.']] as const) {
    await input.fill(value);
    await expect(dialog.getByRole('alert')).toHaveText(message);
    await expect(save).toBeDisabled();
  }
  await input.fill(taken.toUpperCase());
  await save.click();
  await expect(dialog.getByRole('alert')).toHaveText('That gamer tag is taken. Try another one.');
  await page.screenshot({ path: testInfo.outputPath('gamer-tag-taken-320.png') });
  const bounds = (await dialog.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(320);
  for (const button of [save, dialog.getByRole('button', { name: 'Cancel', exact: true })]) {
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  const tag = gamerTagFor(`choosing-${testInfo.testId}`);
  await input.fill(tag);
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await save.click();
  await expect(page.getByLabel('Gamer tag', { exact: true })).toHaveText(tag);
  await expect(dialog).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('gamer-tag-signed-in-320.png') });
});

test('a new player signs in straight from Go online and chooses a gamer tag only once', { tag: '@serial' }, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fakeGoogle(page.context(), `direct-${testInfo.testId}`);
  await openApp(page);
  const online = page.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: 'Online', exact: true });
  await online.click();
  const goOnline = page.getByRole('dialog', { name: 'Go online', exact: true });
  await expect(goOnline).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('go-online-390.png') });

  // Closing Google returns to the choice instead of leaving a nameless player online.
  const opened = page.waitForEvent('popup');
  await goOnline.getByRole('button', { name: 'Sign in with Google', exact: true }).click();
  await expect(goOnline).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cancel sign-in', exact: true })).toBeVisible();
  await expect(page.locator('[data-guest-name]')).toHaveCount(0);
  await (await opened).close();
  await expect(goOnline).toBeVisible();
  await expect(online).toHaveAttribute('aria-pressed', 'false');

  const tag = await signIn(page);
  await expect(online).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('[data-guest-name]')).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!) as { networkMode: string; nickname: string }))
    .toMatchObject({ networkMode: 'online', nickname: '' });

  await page.reload();
  await expect(page.getByLabel('Gamer tag', { exact: true })).toHaveText(tag);
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Without a guest tag there is nobody to stay online as.
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(online).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await online.click();
  await expect(goOnline).toBeVisible();
  await goOnline.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(goOnline).toHaveCount(0);
  await expect(online).toHaveAttribute('aria-pressed', 'false');
});

test('Offline cancels the owned Google window and cannot revive its login attempt', async ({
  page,
}) => {
  await fakeGoogle(page.context(), 'cancelled-account');
  await presetOnline(page, 'Cancelling');
  await openApp(page);
  const opened = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click();
  const popup = await opened;
  await popup.getByRole('heading', { name: 'Sign in to Neonfall', exact: true }).waitFor();
  await page.bringToFront();
  await page.getByRole('button', { name: 'Offline', exact: true }).click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  const requests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/auth/')) requests.push(request.url());
  });
  await page.clock.install();
  await page.clock.fastForward(360_000);
  await page.getByRole('button', { name: 'Online', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Sign in with Google', exact: true }),
  ).toBeVisible();
  expect(requests).toEqual([]);
});

for (const matchMode of ['solo', 'versus'] as const) {
  test(`sign-out in another tab cancels an account ${matchMode} run without uploading it as a guest`, async ({ page }) => {
    await page.clock.install();
    await fakeGoogle(page.context(), `logout-account-${matchMode}`);
    await presetOnline(page, 'FrozenOwnr');
    await openApp(page);
    await signIn(page);
    const other = await page.context().newPage();
    try {
      await openApp(other);
      await expect(other.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
      const posts: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/scores')) posts.push(request.url());
      });
      await page.bringToFront();
      if (matchMode === 'versus') await startLocalVersus(page, { reordered: true });
      else await startSolo(page, 'Marathon', { fastCountdown: true });
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription(/^Leaderboard eligible:/);
      await other.getByRole('button', { name: 'Sign out', exact: true }).dispatchEvent('click');
      await expect(other.getByRole('button', { name: 'Sign in with Google', exact: true })).toBeVisible();
      await page.bringToFront();
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription("Unranked: this run's account or Online permission is no longer valid.");
      await resumeMatch(page);
      if (matchMode === 'versus') await finishLocalPlayer(page, { playerId: 'p1', key: 'Space' });
      else await finishMatch(page);
      await expect(page.getByText(/Submission cancelled/)).toBeVisible();
      await expect(page.locator('[data-leaderboard]')).toHaveCount(0);
      expect(posts).toEqual([]);
    } finally {
      await other.close();
    }
  });

  test(`a guest ${matchMode} run stays local when Google sign-in happens in another tab`, async ({ page }) => {
    await page.clock.install();
    await fakeGoogle(page.context(), `later-google-account-${matchMode}`);
    await presetOnline(page, 'GuestFirst');
    await openApp(page);
    const other = await page.context().newPage();
    try {
      await openApp(other);
      const posts: string[] = [];
      page.on('request', request => {
        if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/scores')) posts.push(request.url());
      });
      await page.bringToFront();
      if (matchMode === 'versus') await startLocalVersus(page, { reordered: true });
      else await startSolo(page, 'Marathon', { fastCountdown: true });
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription('Unranked: sign in before starting.');
      await signIn(other);
      await page.bringToFront();
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription('Unranked: sign in before starting.');
      const resume = page.getByRole('button', { name: 'Resume', exact: true });
      if (await resume.isVisible()) {
        await resume.click();
        await page.clock.runFor(3000);
        await page.clock.resume();
      }
      if (matchMode === 'versus') await finishLocalPlayer(page, { playerId: 'p1', key: 'Space' });
      else await finishMatch(page);
      await expect(page.getByRole('status')).toHaveText(`${matchMode === 'versus' ? 'P1: ' : ''}Guest game. No score submitted.`);
      await expect(page.locator('[data-leaderboard]')).toHaveAttribute('data-leaderboard', 'unranked');
      expect(posts).toEqual([]);
    } finally {
      await other.close();
    }
  });
}

for (const gameMode of ['marathon', 'cosmic'] as const) {
test(`account host and guest finish ${gameMode} co-op with server-owned account scoring only`, { tag: '@real-countdown' }, async ({
  page,
  browser,
  baseURL,
}) => {
  if (gameMode === 'cosmic') test.setTimeout(60000);
  await fakeGoogle(page.context(), `cooperative-account-${gameMode}`);
  await presetOnline(page, 'AccHost');
  await openApp(page);
  const tag = await signIn(page);
  const code = await hostRoom(page, 'AccHost');
  const otherContext = await browser.newContext({ baseURL: baseURL! });
  try {
    const guest = await otherContext.newPage();
    await joinRoom(guest, 'GstPartner', code);
    await page.getByRole('button', { name: 'Co-op', exact: true }).click();
    await expect(guest.getByRole('button', { name: 'Co-op', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    if (gameMode === 'cosmic') {
      await page.getByRole('button', { name: 'Cosmic', exact: true }).click();
      await expect(guest.getByRole('button', { name: 'Cosmic', exact: true })).toHaveAttribute('aria-pressed', 'true');
    }
    const posts: string[] = [];
    for (const participant of [page, guest])
      participant.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/scores'))
          posts.push(request.url());
      });
    await startRoom(page, [guest]);
    await waitForPiece(page);
    await waitForPiece(guest);
    expect((await readMatch(page))?.tick).toBeGreaterThan(0);
    if (gameMode === 'cosmic') {
      await dropPiece(page);
      await expect.poll(async () => (await readMatch(page))?.tick ?? 0, { timeout: 20000, intervals: [100, 250] }).toBeGreaterThanOrEqual(945);
    }
    await finishMatch(page);
    await expect(page.getByRole('status')).toHaveText('Score saved.', { timeout: 10_000 });
    const sessionId = await page.evaluate(
      () =>
        (JSON.parse(localStorage.getItem('neonfall.account.v1')!) as { sessionId: string })
          .sessionId,
    );
    const accountBoard = await page.request.get(
      `${BACKEND_URL}/account/leaderboard?mode=${gameMode}&scope=coopStandard`,
      {
        headers: { Origin: new URL(page.url()).origin, 'X-Neonfall-Session': sessionId },
      },
    );
    expect(accountBoard.status()).toBe(200);
    expect(
      ((await accountBoard.json()) as LeaderboardPage).entries.find((entry) => entry.isMine),
    ).toMatchObject({
      name: tag,
      playerCount: 2,
      score: (await readMatch(page))?.score,
    });
    const guestId = await guest.evaluate(
      () => (JSON.parse(localStorage.getItem('neonfall.v1')!) as { playerId: string }).playerId,
    );
    const guestBoard = await guest.request.get(
      `${BACKEND_URL}/leaderboard?mode=${gameMode}&scope=coopStandard`,
      { headers: { 'x-device-id': guestId } },
    );
    expect(guestBoard.status()).toBe(200);
    const standings = await guestBoard.json() as LeaderboardPage;
    expect(standings.entries.some((entry) => entry.isMine)).toBe(false);
    expect(standings.entries[0]).toMatchObject({ name: tag, score: (await readMatch(page))?.score });
    expect(standings.entries[0].replayId).toBeDefined();
    const terminal = await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => ({
      cells: Object.values(board.cells), stats: board.stats, pilots: board.pilots,
    })));
    expect(terminal[0].cells).toHaveLength(400);
    expect(terminal[0].cells.some((cell) => cell !== 0)).toBe(true);
    await guest.setViewportSize({ width: 390, height: 844 });
    await guest.goto('/?e2e=1');
    await guest.getByRole('button', { name: 'Leaderboard', exact: true }).click();
    if (gameMode === 'cosmic') await guest.getByRole('button', { name: 'Cosmic', exact: true }).click();
    await guest.getByRole('combobox', { name: 'Match type', exact: true }).selectOption('coopStandard');
    const saved = await guest.evaluate(() => localStorage.getItem('neonfall.v1'));
    // A streamed 200 can be navigated away from before DevTools reads it, so keep a browser-side clone.
    const capture = await guest.evaluateHandle(() => {
      const original = window.fetch;
      let captureReplay: (value: unknown) => void;
      const replay = new Promise<unknown>((resolve) => { captureReplay = resolve; });
      void replay.catch(() => {});
      const observing: typeof window.fetch = async (...args) => {
        const response = await original(...args);
        if (new URL(response.url).pathname === '/leaderboard/replay' && response.ok) {
          captureReplay(response.clone().json());
        }
        return response;
      };
      window.fetch = observing;
      return { read: () => replay, dispose: () => { window.fetch = original; } };
    });
    let publicReplay: unknown;
    try {
      const downloaded = guest.waitForResponse((response) => new URL(response.url()).pathname === '/leaderboard/replay');
      await guest.getByRole('button', { name: `Watch #1 replay by ${tag}`, exact: true }).click();
      const response = await downloaded;
      expect(response.status()).toBe(200);
      expect(response.request().headers()).not.toHaveProperty('cookie');
      publicReplay = await capture.evaluate((observer) => observer.read());
    } finally {
      await capture.evaluate((observer) => observer.dispose());
      await capture.dispose();
    }
    expect(isLeaderboardReplay(publicReplay)).toBe(true);
    if (!isLeaderboardReplay(publicReplay)) throw new Error('Expected the downloaded public replay');
    expect(publicReplay.entry.source).toBe('online');
    const replayPosition = guest.getByRole('slider', { name: 'Replay position', exact: true });
    for (const phase of ['Inspect downloaded replay', 'Inspect already-finished replay']) {
      await test.step(phase, async () => {
        await expect.poll(async () => (await readMatch(guest))?.tick ?? 0).toBeGreaterThan(0);
        await expect(replayPosition).toBeEnabled();
        await replayPosition.focus();
        await guest.keyboard.press('End');
        await expect(guest.getByText('Replay finished', { exact: true })).toBeVisible();
        expect(await guest.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => ({
          cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots,
        })))).toEqual(terminal);
        await expectCanvasPixels(guest);
      });
    }
    expect(await guest.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(saved);
    expect(posts).toEqual([]);
  } finally {
    await otherContext.close();
  }
});
}

test('the gamer tag replaces the guest nickname everywhere and sign-out restores only the nickname', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await fakeGoogle(page.context(), `gamer-tag-everywhere-${testInfo.testId}`);
  await presetOnline(page, 'TestGuest');
  await openApp(page);
  const tag = await signIn(page);
  const publicName = page.getByLabel('Gamer tag', { exact: true });
  await expect(page.locator('[data-guest-name]')).toHaveCount(0);
  await expect(page.getByText(guestTag('TestGuest'), { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('neonfall.account.v1')!)).sort()))
    .toEqual(['expiresAt', 'sessionId']);
  await page.screenshot({ path: testInfo.outputPath('account-gamer-tag-320.png') });
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.locator('[data-guest-name]')).toHaveText(guestTag('TestGuest'));
  await signIn(page);
  await expect(publicName).toHaveText(tag);
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Online/ }).click();
  await expect(page.locator('[data-player-name]')).toHaveText(tag);
  await page.getByRole('button', { name: 'Host a room', exact: true }).click();
  await page.getByRole('button', { name: 'Private', exact: true }).click();
  await page.getByRole('button', { name: 'Create room', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: tag })).toHaveCount(1);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).nickname)).toBe(anonTagFor('TestGuest'));
  await page.getByRole('button', { name: 'Leave', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Host a room', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Multiplayer', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: /^Single Player/ }).click();
  await expect(page.getByText(guestTag('TestGuest'), { exact: true })).toHaveCount(0);
  await expect(page.getByText(tag, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  const saved = nextSettledScoreUpload(page);
  await startSolo(page);
  await finishMatch(page);
  expect((await saved).status).toBe(201);
  const headers = await accountHeaders(page);
  const board = await page.request.get(`${BACKEND_URL}/account/leaderboard?mode=marathon&scope=solo`, { headers });
  expect(((await board.json()) as LeaderboardPage).entries.find(entry => entry.isMine)?.name).toBe(tag);
});

test('controller can cancel Google sign-in and sign out from the account-only identity row', { tag: '@serial' }, async ({
  page,
}) => {
  await installPad(page);
  await fakeGoogle(page.context(), 'controller-account');
  await presetOnline(page, 'Controller');
  await openApp(page);
  await press(page, 12);
  await expect(page.getByRole('button', { name: 'Daily Challenge', exact: true })).toBeFocused();
  // The guest tag is read-only text, so Up goes straight to the sign-in link.
  await press(page, 12);
  await expect(
    page.getByRole('button', { name: 'Sign in with Google', exact: true }),
  ).toBeFocused();
  const opened = page.waitForEvent('popup');
  await press(page, 0);
  const popup = await opened;
  await popup.getByRole('heading', { name: 'Sign in to Neonfall', exact: true }).waitFor();
  await page.bringToFront();
  await press(page, 1);
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(
    page.getByRole('button', { name: 'Sign in with Google', exact: true }),
  ).toBeFocused();
  await signIn(page);
  await openApp(page);
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
  await expect(signOut).toBeVisible();
  await press(page, 12);
  await expect(page.getByRole('button', { name: 'Daily Challenge', exact: true })).toBeFocused();
  await press(page, 12);
  await expect(signOut).toBeFocused();
  await press(page, 0);
  await expect(page.locator('[data-guest-name]')).toHaveText(guestTag('Controller'));
});
