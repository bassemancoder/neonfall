import { expect, type Page, type Request } from '@playwright/test';
import { NETWORK_PROTOCOL_VERSION } from '@neonfall/core/net';
import { test } from './fixtures';
import { enableOnline, openAbout, openApp, presetOnline, startSolo } from './harness';
import { fakeGoogle, gamerTagFor } from './authHarness';

/** Answers health with a complete body and the selected protocol range. */
async function serveVersion(
  page: Page,
  version: string,
  protocolVersion = NETWORK_PROTOCOL_VERSION,
  minProtocolVersion = protocolVersion,
): Promise<void> {
  await page.route('**/health', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, shard: 0, version, accepting: true, rooms: 0, protocolVersion, minProtocolVersion }),
    }),
  );
}

/** Answers the site's published build stamp, which is what a refresh would load. */
async function serveSiteVersion(page: Page, version: string): Promise<void> {
  await page.route('**/version.json', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ version }) }),
  );
}

/** Counts this page's reloads from now on. */
function countLoads(page: Page): () => number {
  let loads = 0;
  page.on('load', () => { loads++; });
  return () => loads;
}

async function goOnline(page: Page, reloads = false): Promise<void> {
  const loads = countLoads(page);
  await enableOnline(page);
  // The main view updates itself first; only then is it safe to navigate.
  if (reloads) {
    await expect.poll(loads).toBe(1);
    await expect(page.locator('[data-refresh-page]')).toBeVisible();
  }
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Online/ }).click();
}

test.describe('an out of date page', () => {
  test('the main menu updates itself once to a newer build, then offers Refresh instead of looping', async ({ page }, testInfo) => {
    await serveVersion(page, 'a-much-newer-build', NETWORK_PROTOCOL_VERSION, NETWORK_PROTOCOL_VERSION - 1);
    await serveSiteVersion(page, 'a-much-newer-build');
    // Hold the first cache sweep long enough to see what the player sees while the update starts.
    await page.addInitScript(() => {
      if (sessionStorage.getItem('slowFirstSweep')) return;
      sessionStorage.setItem('slowFirstSweep', '1');
      const keys = CacheStorage.prototype.keys;
      CacheStorage.prototype.keys = function (...args: Parameters<typeof keys>) {
        return new Promise((resolve) => setTimeout(resolve, 1500)).then(() => keys.apply(this, args));
      };
    });
    await openApp(page);
    const loads = countLoads(page);
    const refresh = page.locator('[data-refresh-page]');
    await expect(refresh).toHaveCount(0);
    await enableOnline(page);

    const updating = page.locator('[data-auto-refresh]');
    await expect(updating).toHaveText('Updating to the latest version…');
    await expect(updating).toHaveAttribute('role', 'status');
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.screenshot({ path: testInfo.outputPath(`main-updating-${width}.png`) });
    }
    await expect.poll(loads).toBe(1);
    // The reloaded page is still the old build here, so it offers Refresh rather than reloading again.
    await expect(page.getByRole('status').filter({ hasText: 'A newer version is available' })).toBeVisible();
    expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('neonfall.autoRefresh')!).target))
      .toBe('update:a-much-newer-build');
    await expect(refresh).toHaveAccessibleName('Refresh');
    expect((await refresh.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(refresh).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath(`main-refresh-${width}.png`) });
    }
    await page.getByRole('button', { name: /^Single Player/ }).click();
    await expect(refresh).toHaveCount(0);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(refresh).toBeVisible();
    expect(loads()).toBe(1);

    await Promise.all([page.waitForEvent('load'), refresh.click()]);
    await expect(page.getByRole('heading', { name: 'Neonfall', level: 1 })).toBeVisible();
  });

  test('the main menu updates itself for a release seen while open and when the app returns', async ({ page }) => {
    // The dev server publishes this page's own build.
    const client = (await (await page.request.get('/version.json')).json() as { version: string }).version;
    await openApp(page);
    const loads = countLoads(page);
    let version = client;
    let checks = 0;
    await page.route('**/version.json', (route) => {
      checks++;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ version }) });
    });
    const notice = page.getByRole('status').filter({ hasText: 'A newer version is available' });
    // A check reads the site and the shard together, and the interval skips while one is in flight.
    const reads = new Set<Request>();
    const isRead = (request: Request) => /\/(health|version\.json)(\?|$)/.test(request.url());
    page.on('request', (request) => { if (isRead(request)) reads.add(request); });
    page.on('requestfinished', (request) => reads.delete(request));
    page.on('requestfailed', (request) => reads.delete(request));
    await enableOnline(page);
    await expect.poll(() => checks).toBeGreaterThan(0);
    await expect(page.getByRole('button', { name: /^Daily Challenge/ })).toBeEnabled();
    await expect(notice).toHaveCount(0);
    await expect.poll(() => reads.size).toBe(0);
    expect(loads()).toBe(0);

    version = 'released-while-open';
    await page.clock.fastForward(5 * 60_000);
    await expect.poll(loads).toBe(1);
    await expect(notice).toBeVisible();

    // Leaving and returning starts a fresh watch, which finds the builds agreeing again.
    version = client;
    await page.getByRole('button', { name: /^Single Player/ }).click();
    const before = checks;
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect.poll(() => checks).toBeGreaterThan(before);
    await expect(notice).toHaveCount(0);
    // An installed app resumed from the background never remounts the menu.
    await expect.poll(() => reads.size).toBe(0);
    version = 'released-while-away';
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    await expect.poll(loads).toBe(2);
    await expect(notice).toBeVisible();
  });

  test('the main menu updates itself once when the server no longer admits this page', async ({ page }) => {
    await serveVersion(page, 'a-much-newer-build', NETWORK_PROTOCOL_VERSION + 1, NETWORK_PROTOCOL_VERSION + 1);
    await openApp(page);
    const loads = countLoads(page);
    await enableOnline(page);

    await expect.poll(loads).toBe(1);
    await expect(page.getByRole('status').filter({ hasText: 'This page is out of date' })).toBeVisible();
    await expect(page.locator('[data-refresh-page]')).toBeVisible();
    await page.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: 'Offline', exact: true }).click();
    await expect(page.locator('[data-refresh-page]')).toHaveCount(0);
    expect(loads()).toBe(1);
  });

  test('offers a non-blocking refresh when the protocol range supports this page', async ({ page }) => {
    await serveVersion(page, 'a-much-newer-build', NETWORK_PROTOCOL_VERSION, NETWORK_PROTOCOL_VERSION - 1);
    await serveSiteVersion(page, 'a-much-newer-build');
    await openApp(page);
    await goOnline(page, true);

    await expect(page.getByText('A newer version is available')).toBeVisible();
    await expect(page.getByText('You can keep playing online. Refresh when convenient to get the latest version.')).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'A newer version is available' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Force refresh' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Host a room', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Host a room', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Create room', exact: true })).toBeEnabled();
  });

  test('blocks online play when the server protocol range excludes this page', async ({ page }) => {
    await serveVersion(page, 'a-much-newer-build', NETWORK_PROTOCOL_VERSION + 1, NETWORK_PROTOCOL_VERSION + 1);
    await openApp(page);
    await goOnline(page, true);

    await expect(page.getByText('This page is out of date')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Force refresh' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Host a room', exact: true })).toBeDisabled();
  });

  test('says nothing when the builds agree', async ({ page }) => {
    await openApp(page);

    // Read the stamp off Server status: the build constant is inlined at build time
    // and so does not exist as a name inside the page.
    await enableOnline(page);
    await openAbout(page);
    await page.getByRole('button', { name: 'Server status', exact: true }).click();
    const client = await page.locator('[data-page-build]').innerText();
    expect(client.length).toBeGreaterThan(0);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: 'Offline', exact: true }).click();

    await serveVersion(page, client);
    await enableOnline(page);
    await expect(page.getByRole('button', { name: /^Daily Challenge/ })).toBeEnabled();
    await expect(page.locator('[data-refresh-page]')).toHaveCount(0);
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Online/ }).click();

    await expect(page.getByText('This page is out of date')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Host a room', exact: true })).toBeEnabled();
  });

  test('stays quiet mid-deployment, while the servers are newer but the site still serves this page', async ({ page }) => {
    // The dev server's own version.json reports this page's build, as the site does before it publishes.
    await serveVersion(page, 'a-much-newer-build', NETWORK_PROTOCOL_VERSION, NETWORK_PROTOCOL_VERSION - 1);
    let reads = 0;
    page.on('request', (request) => { if (new URL(request.url()).pathname === '/version.json') reads++; });
    await openApp(page);
    await enableOnline(page);
    await expect.poll(() => reads).toBeGreaterThan(0);
    await expect(page.getByRole('button', { name: /^Daily Challenge/ })).toBeEnabled();
    await expect(page.locator('[data-refresh-page]')).toHaveCount(0);

    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Online/ }).click();
    await expect.poll(() => reads).toBeGreaterThan(1);
    await expect(page.getByText('A newer version is available')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Host a room', exact: true })).toBeEnabled();
  });

  test('leaves single player alone, which never talks to the server', async ({ page }) => {
    await serveVersion(page, 'a-much-newer-build');
    await openApp(page);
    await startSolo(page);

    await expect(page.getByText('This page is out of date')).toBeHidden();
  });
});

test('the main menu waits for a gamer tag choice to finish before updating itself', { tag: '@serial' }, async ({ page }, testInfo) => {
  const client = (await (await page.request.get('/version.json')).json() as { version: string }).version;
  let version = client;
  let checks = 0;
  await page.route('**/version.json', (route) => {
    checks++;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ version }) });
  });
  await fakeGoogle(page.context(), `update-${testInfo.testId}`);
  await presetOnline(page, 'Updater');
  await openApp(page);
  const loads = countLoads(page);
  const opened = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click();
  await (await opened).getByRole('button', { name: 'Continue', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Choose your gamer tag', exact: true });
  await expect(dialog).toBeVisible();

  version = 'released-during-sign-in';
  const before = checks;
  await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
  await expect.poll(() => checks).toBeGreaterThan(before);
  await expect(page.getByRole('status').filter({ hasText: 'A newer version is available' })).toBeVisible();
  expect(loads()).toBe(0);
  await expect(dialog).toBeVisible();

  await dialog.getByLabel('Gamer tag', { exact: true }).fill(gamerTagFor(`update-${testInfo.testId}`));
  await dialog.getByRole('button', { name: 'Save gamer tag', exact: true }).click();
  await expect.poll(loads).toBe(1);
  await expect(page.getByLabel('Gamer tag', { exact: true })).toHaveText(gamerTagFor(`update-${testInfo.testId}`));
});
