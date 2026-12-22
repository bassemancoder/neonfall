import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import { BACKEND_URL, climbToMainMenu, enableOnline, expectMenuBack, finishMatch as finishRun, openAbout, openApp, pressSystemBack, readMatch, startSolo } from './harness';
import { signIn } from './authHarness';

const backendPaths = new Set(['/health', '/shards.json', '/leaderboard', '/scores', '/account/leaderboard', '/account/scores', '/rooms']);
const scoresApi = (url: URL) => url.pathname === '/account/scores';

function trackBackend(page: Page) {
  const requests: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (backendPaths.has(path) || path.startsWith('/auth/')) requests.push(request.url());
  });
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).host === new URL(BACKEND_URL).host) requests.push(socket.url());
  });
  return requests;
}

test('a new device stays Offline through menus, a finished game, and reload', async ({ page }) => {
  const requests = trackBackend(page);
  await openApp(page);
  await expect(page.getByRole('button', { name: 'Offline', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Leaderboard' })).toBeDisabled();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('button', { name: 'Multiplayer', exact: false }).click();
  await expect(page.getByRole('button', { name: /^Online/ })).toBeDisabled();
  await expect(page.locator('[data-party-entry]')).toBeDisabled();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await startSolo(page);
  await finishRun(page);
  await expect(page.getByRole('status')).toHaveText('Offline game. No score submitted.');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').bests.marathon)).toBeTruthy();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Offline', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(requests).toEqual([]);
  await enableOnline(page);
  await page.getByRole('button', { name: 'Leaderboard' }).click();
  await expect(page.getByText('Loading…')).toBeHidden();
  expect(requests.filter((url) => new URL(url).pathname === '/scores')).toEqual([]);
});

test('Go online deals a read-only Anon tag, cancellation sends nothing, and the mode is remembered', async ({ page }) => {
  const requests = trackBackend(page);
  await openApp(page);
  const online = page.getByRole('button', { name: 'Online', exact: true });
  await online.click();
  const goOnline = page.getByRole('dialog', { name: 'Go online', exact: true });
  await expect(goOnline.getByRole('button', { name: 'Sign in with Google', exact: true })).toBeFocused();
  await expect(goOnline.getByText('Or play as a guest', { exact: true })).toBeVisible();
  await expect(goOnline.getByRole('textbox')).toHaveCount(0);
  const dealt = goOnline.locator('[data-guest-preview]');
  await expect(dealt).toHaveText(/^~Anon-\d{5}$/);
  expect(requests).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(online).toHaveAttribute('aria-pressed', 'false');
  expect(requests).toEqual([]);
  await online.click();
  const tag = (await dealt.textContent())!.slice(1);
  await goOnline.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(online).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-guest-name]')).toHaveText(`~${tag}`);
  await expect(page.locator('[data-guest-name]')).not.toHaveAttribute('role', 'button');
  await expect(page.getByRole('button', { name: /^Edit gamer tag/ })).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).nickname)).toBe(tag);
  await expect(page.getByRole('button', { name: 'Leaderboard' })).toBeEnabled();
  await page.reload();
  await expect(online).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('[data-guest-name]')).toHaveText(`~${tag}`);
  await page.getByRole('button', { name: 'Offline', exact: true }).click();
  const before = requests.length;
  await page.reload();
  await expect(page.getByRole('button', { name: 'Offline', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(requests).toHaveLength(before);
  // Back Online the same dealt tag returns without asking again.
  await online.click();
  await expect(online).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-guest-name]')).toHaveText(`~${tag}`);
});

// Native time: the notice waits one real second before showing.
test('a sleeping shard shows Waking the server until its first answer, then works normally', { tag: '@real-countdown' }, async ({ page }) => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const healthChecks: string[] = [];
  await page.route('**/shards.json', (route) => route.fulfill({
    json: { shards: [{ id: 0, url: BACKEND_URL, accepting: true, sleeps: true }] },
  }));
  // A cold start holds the first request until a replica answers.
  await page.route(`${BACKEND_URL}/health`, async (route) => {
    healthChecks.push(route.request().url());
    if (healthChecks.length === 1) await held;
    await route.continue();
  });
  await openApp(page);
  await enableOnline(page);
  const notice = page.locator('[data-shard-waking]');
  await expect(notice).toHaveText('Waking the server…');
  await expect(notice).toHaveAttribute('role', 'status');
  // It sits in the menu without covering the nav row or the footer.
  const [noticeBox, navBox] = await Promise.all([notice.boundingBox(), page.getByRole('button', { name: 'Settings', exact: true }).boundingBox()]);
  expect(noticeBox!.y).toBeGreaterThanOrEqual(navBox!.y + navBox!.height);
  expect(healthChecks).toHaveLength(1);
  release();
  await expect(notice).toHaveCount(0);
  // Awake: later backend calls reuse the wake instead of starting another.
  const afterWake = healthChecks.length;
  await page.getByRole('button', { name: 'Leaderboard' }).click();
  await expect(page.getByText('Loading…')).toBeHidden();
  await expect(page.locator('[data-shard-waking]')).toHaveCount(0);
  expect(healthChecks.length).toBeLessThanOrEqual(afterWake + 1);
});

for (const saved of ['xx_porn_xx', 'Cassidy']) {
  test(`a saved chosen tag ${saved} is replaced by a dealt Anon tag before backend permission is restored`, async ({ page }) => {
    const requests = trackBackend(page);
    await page.addInitScript((nickname) => {
      localStorage.setItem('neonfall.v1', JSON.stringify({ networkMode: 'online', nickname }));
    }, saved);
    await openApp(page);
    const goOnline = page.getByRole('dialog', { name: 'Go online', exact: true });
    await expect(goOnline).toBeVisible();
    await expect(goOnline.locator('[data-guest-preview]')).toHaveText(/^~Anon-\d{5}$/);
    expect(requests).toEqual([]);
    await goOnline.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Online', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-guest-name]')).toHaveText(/^~Anon-\d{5}$/);
  });
}
for (const width of [320, 390, 1440]) {
  test(`mode control and name dialog fit at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await openApp(page);
    const modes = page.getByRole('group', { name: 'Connection mode' });
    const offline = await modes.getByRole('button', { name: 'Offline', exact: true }).boundingBox();
    const online = await modes.getByRole('button', { name: 'Online', exact: true }).boundingBox();
    // One compact pill: the two halves touch on a single row.
    expect(Math.abs(online!.x - (offline!.x + offline!.width))).toBeLessThanOrEqual(1);
    expect(online!.y).toBe(offline!.y);
    for (const bounds of [offline, online]) {
      expect(bounds!.width).toBeGreaterThanOrEqual(44);
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    }
    await page.getByRole('button', { name: 'Online', exact: true }).click();
    const signInButton = page.getByRole('dialog').getByRole('button', { name: 'Sign in with Google', exact: true });
    expect((await signInButton.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    for (const locator of [page.getByRole('dialog'), page.locator('[data-guest-preview]'), signInButton, page.getByRole('button', { name: 'Continue' })]) {
      const bounds = await locator.boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    }
    await page.screenshot({ path: testInfo.outputPath('name-prompt.png'), fullPage: true });
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.screenshot({ path: testInfo.outputPath('offline-title.png'), fullPage: true });
  });
}

for (const language of ['en', 'fr', 'ja', 'ru']) {
  test(`Go online dialog fits its ${language} labels at 320px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.addInitScript((language) => localStorage.setItem('neonfall.v1', JSON.stringify({
      language, settingsVersion: 2, settings: { music: false, sound: false },
    })), language);
    await page.goto('/?e2e=1&renderer=null');
    await page.getByRole('group').first().getByRole('button').nth(1).click();
    const dialog = page.locator('dialog[data-go-online]');
    const signInButton = dialog.locator('[data-online-sign-in]');
    await expect(signInButton).toBeFocused();
    const boxes = await dialog.evaluate((element) => [...element.querySelectorAll('button, input, h2, p')].map((child) => {
      const bounds = child.getBoundingClientRect();
      return { tag: child.tagName, text: child.textContent ?? '', height: bounds.height, left: bounds.left, right: bounds.right };
    }));
    expect(boxes.filter((box) => box.left < -1 || box.right > 320 + 1)).toEqual([]);
    expect(boxes.filter((box) => (box.tag === 'BUTTON' || box.tag === 'INPUT') && box.height < 44)).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`go-online-${language}-320.png`) });
  });
}

test('a rejected Sprint run is submitted once and its outcome survives leaving results', async ({ page }) => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let uploads = 0;
  await page.route(scoresApi, async (route) => {
    uploads++;
    await held;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ accepted: false, rank: null, reason: 'ineligible' }) });
  });
  await openApp(page);
  await enableOnline(page);
  await signIn(page, test.info().testId);
  await startSolo(page, 'Sprint');
  await finishRun(page);
  await expect(page.getByRole('status')).toHaveText('Submitting score...');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Submitting score...');
  release();
  await expect(page.getByRole('status')).toHaveText('Did not qualify for the leaderboard.');
  await climbToMainMenu(page);
  await page.getByRole('button', { name: 'Offline', exact: true }).click();
  await enableOnline(page);
  expect(uploads).toBe(1);
});

test('a long verification shows that the score was submitted, then its saved result', async ({ page }) => {
  let release: () => void = () => {};
  const verified = new Promise<void>((resolve) => { release = resolve; });
  const preferences: Array<string | undefined> = [];
  const polled: string[] = [];
  const pending = { accepted: false, rank: null, verification: { id: 'abcdefghijklmnopqrstuv', pollAfterMs: 250 } };
  await page.route(scoresApi, async (route) => {
    preferences.push(route.request().headers().prefer);
    await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(pending) });
  });
  await page.route((url) => url.pathname === '/account/scores/verification', async (route) => {
    polled.push(new URL(route.request().url()).searchParams.get('id') ?? '');
    const done = await Promise.race([verified.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50))]);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(done ? { accepted: true, rank: 3 } : pending) });
  });
  await openApp(page);
  await enableOnline(page);
  await signIn(page, test.info().testId);
  await startSolo(page);
  await finishRun(page);
  await expect(page.getByRole('status')).toHaveText('Score submitted for verification...');
  await expect.poll(() => polled.length).toBeGreaterThan(1);
  release();
  await expect(page.getByRole('status')).toHaveText('Score saved.');
  expect(preferences).toEqual(['respond-async']);
  expect(new Set(polled)).toEqual(new Set(['abcdefghijklmnopqrstuv']));
});

test('failed submissions stop after four attempts and never restart in another Online session', async ({ page }) => {
  let uploads = 0;
  await page.clock.install();
  await page.route(scoresApi, (route) => { uploads++; return route.abort(); });
  await openApp(page);
  await enableOnline(page);
  await signIn(page, test.info().testId);
  await startSolo(page);
  await finishRun(page);
  for (let attempt = 2; attempt <= 4; attempt++) {
    await expect(page.getByRole('status')).toContainText(`Retrying (${attempt}/4)`);
    await page.clock.fastForward(25_000);
  }
  await expect(page.getByRole('status')).toContainText('Could not confirm score submission after 4 attempts. Code: SCORE_NETWORK');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await climbToMainMenu(page);
  await page.getByRole('button', { name: 'Offline', exact: true }).click();
  await enableOnline(page);
  await page.getByRole('button', { name: 'Leaderboard' }).click();
  await expect(page.getByText('Loading…')).toBeHidden();
  await page.clock.fastForward(120_000);
  expect(uploads).toBe(4);
});

test('temporary score failures recover after leaving results', async ({ page }) => {
  let uploads = 0;
  await page.clock.install();
  await page.route(scoresApi, (route) => {
    uploads++;
    return route.fulfill({ status: uploads < 3 ? 503 : 201, contentType: 'application/json', body: JSON.stringify(
      uploads < 3 ? { accepted: false, rank: null, reason: 'busy', code: 'SCORE_STORE_UNAVAILABLE' } : { accepted: true, rank: 1 },
    ) });
  });
  await openApp(page);
  await enableOnline(page);
  await signIn(page, test.info().testId);
  await startSolo(page);
  await finishRun(page);
  await expect(page.getByRole('status')).toContainText('Retrying (2/4)');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.clock.fastForward(25_000);
  await expect(page.getByRole('status')).toContainText('Retrying (3/4)');
  await page.clock.fastForward(25_000);
  await expect(page.getByRole('status')).toHaveText('Score saved.');
  await page.clock.fastForward(120_000);
  expect(uploads).toBe(3);
});

test('switching Offline during retry backoff cancels its timer permanently', async ({ page }) => {
  let uploads = 0;
  await page.clock.install();
  await page.route(scoresApi, (route) => { uploads++; return route.abort(); });
  await openApp(page);
  await enableOnline(page);
  await signIn(page, test.info().testId);
  await startSolo(page);
  await finishRun(page);
  await expect(page.getByRole('status')).toContainText('Retrying (2/4)');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await climbToMainMenu(page);
  await page.getByRole('button', { name: 'Offline', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Submission cancelled');
  await enableOnline(page);
  await page.clock.fastForward(120_000);
  expect(uploads).toBe(1);
});

test('an older score retry cannot overwrite the status of a new run', async ({ page }) => {
  let uploads = 0;
  await page.clock.install();
  await page.route(scoresApi, (route) => {
    uploads++;
    if (uploads === 1) return route.abort();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(
      uploads === 2 ? { accepted: true, rank: 1 } : { accepted: false, rank: null, reason: 'ineligible' },
    ) });
  });
  await openApp(page);
  await enableOnline(page);
  await signIn(page, test.info().testId);
  await startSolo(page);
  await finishRun(page);
  await expect(page.getByRole('status')).toContainText('Retrying (2/4)');
  await page.getByRole('button', { name: 'Play again' }).click();
  await expect.poll(async () => (await readMatch(page))?.finished).toBe(false);
  await page.clock.fastForward(25_000);
  await expect.poll(() => uploads).toBe(2);
  await expect(page.getByRole('status')).toHaveCount(0);
  await finishRun(page);
  await expect(page.getByRole('status')).toHaveText('Did not qualify for the leaderboard.');
  expect(uploads).toBe(3);
});

test('a permanent verification failure displays its code without retrying', async ({ page }) => {
  let uploads = 0;
  await page.clock.install();
  await page.route(scoresApi, (route) => {
    uploads++;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ accepted: false, rank: null, reason: 'invalid', code: 'SCORE_REPLAY_INVALID' }) });
  });
  await openApp(page);
  await enableOnline(page);
  await signIn(page, test.info().testId);
  await startSolo(page);
  await finishRun(page);
  await expect(page.getByRole('status')).toHaveText('Score could not be verified. Code: SCORE_REPLAY_INVALID');
  await page.clock.fastForward(120_000);
  expect(uploads).toBe(1);
});

for (const width of [320, 390, 1440]) {
  test(`score retry and final error messages fit at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.clock.install();
    await page.route(scoresApi, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await openApp(page);
    await enableOnline(page);
    await signIn(page, test.info().testId);
    await startSolo(page);
    await finishRun(page);
    const status = page.getByRole('status');
    await expect(status).toContainText('Retrying (2/4)');
    const checkBounds = async () => {
      for (const locator of [status, page.getByRole('button', { name: 'Play again' }), page.getByRole('button', { name: 'Back', exact: true })]) {
        const bounds = await locator.boundingBox();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
        expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(900);
        expect(await locator.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      }
      const statusBounds = await status.boundingBox();
      const buttonBounds = await page.getByRole('button', { name: 'Play again' }).boundingBox();
      expect(statusBounds!.y + statusBounds!.height).toBeLessThan(buttonBounds!.y);
    };
    await checkBounds();
    await page.screenshot({ path: testInfo.outputPath('score-retrying.png'), fullPage: true });
    for (let attempt = 2; attempt <= 4; attempt++) {
      await expect(status).toContainText(`Retrying (${attempt}/4)`);
      await page.clock.fastForward(25_000);
    }
    await expect(status).toContainText('after 4 attempts. Code: SCORE_RESPONSE_INVALID');
    await checkBounds();
    await page.screenshot({ path: testInfo.outputPath('score-exhausted.png'), fullPage: true });
    await page.getByRole('button', { name: 'See the board' }).click();
    await page.getByRole('button', { name: 'Results', exact: true }).click();
    await expect(status).toContainText('SCORE_RESPONSE_INVALID');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    const bounds = await status.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath('score-menu.png'), fullPage: true });
  });
}

test('switching Offline revokes a pending score without restarting it later', async ({ page }) => {
  let uploads = 0;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(scoresApi, async (route) => {
    uploads++;
    await held;
    await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ accepted: true, rank: 1 }) }).catch(() => undefined);
  });
  await openApp(page);
  await enableOnline(page);
  await signIn(page, test.info().testId);
  await startSolo(page);
  await finishRun(page);
  await expect(page.getByRole('status')).toHaveText('Submitting score...');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await climbToMainMenu(page);
  await page.getByRole('button', { name: 'Offline', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Submission cancelled');
  release();
  await enableOnline(page);
  expect(uploads).toBe(1);
  await expect(page.getByRole('status')).not.toContainText('Score saved');
});

for (const viewport of [{ width: 320, height: 640 }, { width: 1440, height: 900 }]) {
  test(`server status probes every shard on open and on Refresh, and is disabled Offline at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    const health: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/health' && url.host === new URL(BACKEND_URL).host) health.push(request.url());
    });
    await openApp(page);
    const entry = page.getByRole('button', { name: 'Server status', exact: true });
    await expect(entry).toHaveCount(0);
    await openAbout(page);
    await expect(entry).toBeDisabled();
    const legal = page.getByRole('button', { name: 'Terms & legal notice', exact: true });
    await expect(legal).toHaveAttribute('data-pad-initial');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await enableOnline(page);
    await openAbout(page);
    await expect(entry).toBeEnabled();
    await expect(entry).toHaveAttribute('data-pad-initial');
    await expect(legal).not.toHaveAttribute('data-pad-initial');
    const order = await page.locator('button').evaluateAll((buttons) => buttons.map((button) => button.textContent?.trim()));
    const first = order.indexOf('Server status');
    expect(order.slice(first, first + 4)).toEqual(['Server status', 'Terms & legal notice', 'Privacy & data', 'Credits & licenses']);
    await entry.scrollIntoViewIfNeeded();
    const bounds = (await entry.boundingBox())!;
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
    await page.screenshot({ path: testInfo.outputPath(`server-status-entry-${viewport.width}.png`) });

    const before = health.length;
    await entry.click();
    await expect(page.getByRole('heading', { name: 'Server status', exact: true })).toBeVisible();
    const shard = page.locator('[data-shard="0"]');
    await expect(shard.getByRole('heading', { name: 'Shard 0' })).toBeVisible();
    const slot = shard.locator('[data-slot]').first();
    await expect(slot).toHaveAttribute('data-status', 'Active');
    await expect(slot).toContainText(/\d+ ms/);
    await expect(slot.locator('[data-uptime]')).toHaveText(/^up \d+[dhms]( \d+[hms])?$/);
    const detailStyles = await Promise.all(
      [slot.getByText('in map', { exact: true }), slot.getByText(/^build /)].map((locator) => locator.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          border: style.border,
          color: style.color,
          fontFamily: style.fontFamily,
          fontSize: style.fontSize,
          fontWeight: style.fontWeight,
          padding: style.padding,
        };
      })),
    );
    expect(detailStyles[0]).toEqual(detailStyles[1]);
    await expect(page.getByText(/^Last checked /)).toBeVisible();
    // The dev server publishes this page's own build as the site version.
    const pageBuild = await page.locator('[data-page-build]').innerText();
    expect(pageBuild.length).toBeGreaterThan(0);
    await expect(page.locator('[data-site-build]')).toHaveText(pageBuild);
    await expect.poll(() => health.length).toBeGreaterThan(before);
    const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
    expect((await refresh.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    await page.screenshot({ path: testInfo.outputPath(`server-status-${viewport.width}.png`) });

    const afterOpen = health.length;
    await refresh.click();
    await expect.poll(() => health.length).toBeGreaterThan(afterOpen);
    await expect(refresh).toBeVisible();
    await expect(slot).toHaveAttribute('data-status', 'Active');

    await expectMenuBack(page);
    await pressSystemBack(page);
    await expect(entry).toBeFocused();
    await pressSystemBack(page);
    await expect(page.locator('[data-about-entry]')).toBeFocused();
    await page.getByRole('button', { name: 'Offline', exact: true }).click();
    await openAbout(page);
    await expect(entry).toBeDisabled();
  });
}