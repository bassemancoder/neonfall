import { readFile } from 'node:fs/promises';
import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import { fakeGoogle, signIn } from './authHarness';
import { installPad, press } from './gamepadHarness';
import { dropPiece, enableOnline, expectCanvasPixels, hostRoom, joinRoom, match, mediaElementPlays, mockLeaderboardWinnerReplay,
  observeMusic, openAbout, playingTracks, presetOnline, readMatch, startRoom, startSolo, waitForPiece, waitForTick, finishMatch, chooseLanguage } from './harness';
import { THEME_SAMPLES } from '../packages/web/src/audio/soundThemes';

declare global {
  interface Window {
    __securityViolations?: string[];
    __unexpectedScript?: boolean;
    __securityEffects?: number;
  }
}

test('local completed replay works fully offline under compiled CSP', { tag: '@real-countdown' }, async ({ page, context }) => {
  await page.goto('/?e2e=1&testClock=manual');
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), { timeout: 15000 }).toBe(true);
  await context.setOffline(true);
  try {
    await page.reload();
    expect(await page.evaluate(() => window.__neonfallE2E)).toBeUndefined();
    await startSolo(page, 'Chill', { chillLevel: 5 });
    await finishMatch(page);
    const terminal = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
    const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
    await page.getByRole('button', { name: 'Replay', exact: true }).click();
    const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
    await expect(slider).toBeEnabled();
    await slider.press('End');
    await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
    await expectCanvasPixels(page);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Single Player', exact: true })).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
  } finally { await context.setOffline(false); }
});

async function observePolicy(page: Page) {
  await page.addInitScript(() => {
    window.__securityViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => window.__securityViolations!.push(event.effectiveDirective));
  });
}

for (const labels of [
  { language: 'fr', settings: 'Paramètres', done: 'Terminé', solo: 'Solo', help: 'Comment jouer', back: 'Retour', credits: 'Crédits et licences', notices: 'Mentions de licence' },
  { language: 'ja', settings: '設定', done: '完了', solo: 'シングルプレイ', help: '遊び方', back: '戻る', credits: 'クレジットとライセンス', notices: 'ライセンス表記' },
  { language: 'ru', settings: 'Настройки', done: 'Готово', solo: 'Одиночная игра', help: 'Как играть', back: 'Назад', credits: 'Авторы и лицензии', notices: 'Лицензионные уведомления' },
]) {
  test(`localized ${labels.language} survives compiled offline reload and retains English licenses`, { tag: '@real-countdown' }, async ({ page, context }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await observePolicy(page);
    await page.goto('/?e2e=1');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await chooseLanguage(page, labels.language);
    await page.getByRole('button', { name: labels.done, exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), { timeout: 15000 }).toBe(true);
    await context.setOffline(true);
    try {
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('lang', labels.language);
      await expect(page.getByRole('button', { name: labels.settings, exact: true })).toBeVisible();
      await page.getByRole('button', { name: labels.help, exact: true }).click();
      await expect(page.getByRole('heading', { name: labels.help, exact: true })).toBeVisible();
      // Each bundled topic is reachable offline, and Back climbs one level at a time.
      const basics = page.locator('[data-help-topic="basics"]');
      // The entry is styled uppercase, so the accessible heading name comes from its text content.
      const basicsLabel = (await basics.textContent())!.trim();
      await basics.click();
      await expect(page.getByRole('heading', { name: basicsLabel, exact: true })).toBeVisible();
      await page.getByRole('button', { name: labels.back, exact: true }).click();
      await expect(basics).toBeVisible();
      await page.getByRole('button', { name: labels.back, exact: true }).click();
      await openAbout(page);
      await page.getByRole('button', { name: labels.credits, exact: true }).click();
      await page.getByRole('button', { name: labels.notices, exact: true }).click();
      const notices = page.getByRole('article', { name: 'Third-party license notices', exact: true });
      await expect(notices).toHaveAttribute('lang', 'en');
      const source = await readFile(new URL('../packages/web/public/third-party-notices.txt', import.meta.url), 'utf8');
      expect((await notices.innerText()).replace(/\s+/g, ' ').trim()).toBe(source.replace(/^={72}\r?$/gm, '').replace(/\s+/g, ' ').trim());
      for (const name of ['i18next', 'react-i18next', 'html-parse-stringify', '@babel/runtime', 'use-sync-external-store']) {
        const license = await readFile(new URL(`../node_modules/${name}/LICENSE`, import.meta.url), 'utf8');
        expect(source.replaceAll('\r\n', '\n')).toContain(license.replaceAll('\r\n', '\n').trim());
      }
      await page.getByRole('button', { name: labels.back, exact: true }).click();
      await page.getByRole('button', { name: labels.back, exact: true }).click();
      await page.getByRole('button', { name: labels.back, exact: true }).click();
      await page.getByRole('button', { name: new RegExp(`^${labels.solo}`) }).click();
      await page.locator('button[aria-describedby="solo-marathon-eligibility"]').click();
      await waitForPiece(page);
      await dropPiece(page);
      await expectCanvasPixels(page);
      expect(await page.evaluate(() => window.__securityViolations)).toEqual([]);
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).language)).toBe(labels.language);
      await page.screenshot({ path: testInfo.outputPath(`offline-${labels.language}-320.png`) });
    } finally { await context.setOffline(false); }
  });
}

test('ordinary leaderboard replay runs and seeks offline under compiled CSP', async ({ page, context }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await observePolicy(page);
  const recording = await mockLeaderboardWinnerReplay(page, 'marathon', 'coopStandard');
  await presetOnline(page, 'ReplayPol');
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  await page.goto('/?e2e=1&testClock=manual');
  await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
  await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption('coopStandard');
  await page.getByRole('button', { name: /^Watch #1 replay/ }).click();
  await waitForTick(page);
  await page.getByRole('button', { name: 'Pause replay', exact: true }).click();
  const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
  await slider.focus();
  await page.keyboard.press('End');
  await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
  expect((await readMatch(page))?.tick).toBe(recording.totalTicks);
  await expectCanvasPixels(page);
  await context.setOffline(true);
  try {
    await page.keyboard.press('Home');
    await expect.poll(async () => (await readMatch(page))?.tick).toBe(0);
    await page.getByRole('button', { name: 'Resume replay', exact: true }).click();
    await waitForTick(page);
    expect((await readMatch(page))?.localPlayerId).toBeNull();
    expect(await page.evaluate(() => window.__neonfallE2E)).toBeUndefined();
    expect(await page.evaluate(() => window.__securityViolations)).toEqual([]);
    expect(failures).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath('csp-replay-320.png') });
  } finally { await context.setOffline(false); }
});

test('the SWA artifact enforces scripts, connections and framing without wildcard allowances', async ({ page, context }) => {
  await observePolicy(page);
  const response = await page.goto('/?e2e=1');
  const headers = response!.headers();
  expect(headers['content-security-policy']).toContain("script-src 'self';");
  expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(headers['content-security-policy']).not.toMatch(/unsafe-eval|nonce-/);
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['x-frame-options']).toBe('DENY');
  expect(headers['cross-origin-resource-policy']).toBe('same-origin');
  expect(await page.evaluate(async () => (await fetch('/sfx/drop.mp3')).headers.get('cross-origin-resource-policy')))
    .toBe('same-origin');
  await expect(page.getByRole('heading', { name: 'Neonfall' })).toBeVisible();
  expect(await page.evaluate(() => window.__securityViolations)).toEqual([]);
  let escaped = 0;
  await context.route('https://blocked.example.test/**', async (route) => { escaped++; await route.abort(); });
  await page.evaluate(async () => {
    const script = document.createElement('script');
    script.textContent = 'window.__unexpectedScript = true';
    document.head.append(script);
    await fetch('https://blocked.example.test/data').catch(() => undefined);
  });
  await expect.poll(() => page.evaluate(() => window.__securityViolations)).toEqual(expect.arrayContaining(['script-src-elem', 'connect-src']));
  expect(await page.evaluate(() => window.__unexpectedScript)).toBeUndefined();
  expect(escaped).toBe(0);

  const framed = await context.newPage();
  const messages: string[] = [];
  framed.on('console', (message) => messages.push(message.text()));
  await framed.setContent(`<iframe src="${new URL('/', page.url()).href}"></iframe>`);
  await expect.poll(() => messages.some((message) => /frame-ancestors|X-Frame-Options/i.test(message))).toBe(true);
  await expect(framed.frameLocator('iframe').getByRole('heading', { name: 'Neonfall' })).not.toBeVisible();
  // Another site embedding the files directly, as a hotlink would.
  const loads = await framed.evaluate(async (origin) => {
    const audio = await new Promise<string>((resolve) => {
      const element = new Audio();
      element.onerror = () => resolve('blocked');
      element.oncanplay = () => resolve('loaded');
      element.src = `${origin}/sfx/drop.mp3`;
      element.load();
    });
    const image = await new Promise<string>((resolve) => {
      const element = new Image();
      element.onerror = () => resolve('blocked');
      element.onload = () => resolve('loaded');
      element.src = `${origin}/icons/icon-192.png`;
    });
    return { audio, image };
  }, new URL(page.url()).origin);
  expect(loads).toEqual({ audio: 'blocked', image: 'blocked' });
  await framed.close();
});

for (const width of [320, 390, 1440]) {
  test(`compiled gameplay, workers and controller input render under CSP at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await observePolicy(page);
    await installPad(page);
    const failures: string[] = [];
    page.on('pageerror', (error) => failures.push(error.message));
    await page.goto('/?e2e=1&testClock=manual');
    expect(await page.evaluate(() => window.__neonfallE2E)).toBeUndefined();
    await expect(page.getByRole('heading', { name: 'Neonfall' })).toBeVisible();
    await press(page, 0);
    await expect(page.locator('button[aria-describedby="solo-marathon-eligibility"]')).toBeVisible();
    await press(page, 0);
    await waitForPiece(page);
    const before = await match(page);
    await expect.poll(async () => (await match(page)).tick).toBeGreaterThan(before.tick);
    expect(await page.evaluate(() => window.__neonfallE2E)).toBeUndefined();
    await dropPiece(page);
    expect((await match(page)).piecesPlaced).toBeGreaterThan(before.piecesPlaced);
    const pixels = await page.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
      const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
      let colorful = 0;
      for (let index = 0; index < data.length; index += 4) {
        const channels = [data[index], data[index + 1], data[index + 2]];
        if (Math.max(...channels) > 100 && Math.max(...channels) - Math.min(...channels) > 50 && data[index + 3] > 0) colorful++;
      }
      return colorful;
    });
    expect(pixels).toBeGreaterThan(100);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await page.evaluate(() => window.__securityViolations)).toEqual([]);
    expect(failures).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`csp-game-${width}.png`) });
  });
}

test('Google popup completion and an online round work with the enforced policy', async ({ page, browser }, testInfo) => {
  await observePolicy(page);
  await fakeGoogle(page.context(), 'csp-account');
  await page.goto('/?e2e=1');
  await enableOnline(page);
  await signIn(page);
  const code = await hostRoom(page, 'CspHost', true);
  const guestContext = await browser.newContext({ baseURL: new URL(page.url()).origin, serviceWorkers: 'block' });
  try {
    const guest = await guestContext.newPage();
    await joinRoom(guest, 'CspGuest', code);
    await startRoom(page, [guest]);
    await waitForPiece(page);
    const tick = (await match(page)).tick;
    await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(tick + 20);
    expect(await page.evaluate(() => window.__securityViolations)).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath('csp-online.png') });
  } finally { await guestContext.close(); }
});

test('Offline cancels the real sign-in popup under CSP', async ({ page }) => {
  await observePolicy(page);
  await fakeGoogle(page.context(), 'csp-cancelled-account');
  await page.goto('/?e2e=1');
  await enableOnline(page);
  const opened = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click();
  const popup = await opened;
  await expect(popup.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
  await page.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: 'Offline', exact: true }).click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  expect(await page.evaluate(() => window.__securityViolations)).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('neonfall.account.v1'))).toBeNull();
});

test('the PWA reloads and plays offline with its cached policy and worker assets', async ({ page, context }) => {
  await observePolicy(page);
  await page.goto('/?e2e=1');
  await expect(page.getByRole('heading', { name: 'Neonfall' })).toBeVisible();
  await expect.poll(() => page.evaluate(async () => {
    const registrations = await navigator.serviceWorker.getRegistrations();
    return registrations.some((registration) => registration.active !== null) && navigator.serviceWorker.controller !== null;
  }), { timeout: 15_000 }).toBe(true);
  await context.setOffline(true);
  try {
    await page.reload();
    await openAbout(page);
    const legal = page.getByRole('button', { name: 'Terms & legal notice', exact: true });
    await legal.click();
    await expect(page.getByRole('heading', { name: 'Terms & legal notice', exact: true })).toBeVisible();
    for (const [title, text] of [
      ['Terms & conditions', 'Nothing in these terms excludes or limits rights'],
      ['Legal notice', 'What Neonfall itself stores is described in Privacy & data.'],
    ]) {
      await expect(page.getByRole('article', { name: title, exact: true })).toContainText(text);
    }
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(legal).toBeFocused();
    await expect(page.getByRole('article')).toHaveCount(0);
    const privacy = page.getByRole('button', { name: 'Privacy & data', exact: true });
    await privacy.click();
    await expect(page.getByRole('heading', { name: 'Privacy & data', exact: true })).toBeVisible();
    await expect(page.getByRole('article', { name: 'Online', exact: true })).toContainText('copies downloaded by others cannot be recalled.');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(privacy).toBeFocused();
    await expect(page.getByRole('article')).toHaveCount(0);
    await page.getByRole('button', { name: 'Credits & licenses', exact: true }).click();
    await expect(legal).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Credits & licenses', exact: true })).toBeVisible();
    const initialUrl = page.url();
    const initialPages = context.pages().length;
    const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === '/third-party-notices.txt');
    await page.getByRole('button', { name: 'License notices', exact: true }).click();
    const response = await loaded;
    expect(response.status()).toBe(200);
    expect(response.fromServiceWorker()).toBe(true);
    expect(response.headers()['content-type']).toContain('text/plain');
    const source = await readFile(new URL('../packages/web/public/third-party-notices.txt', import.meta.url), 'utf8');
    const cachedText = await page.evaluate(async () => {
      const response = await fetch('/third-party-notices.txt', { cache: 'no-store' });
      return response.text();
    });
    expect(cachedText).toBe(source);
    const document = page.getByRole('article', { name: 'Third-party license notices', exact: true });
    await expect(document).toBeVisible();
    expect((await document.innerText()).replace(/\s+/g, ' ').trim()).toBe(source.replace(/^={72}\r?$/gm, '').replace(/\s+/g, ' ').trim());
    expect(context.pages()).toHaveLength(initialPages);
    await expect(page).toHaveURL(initialUrl);
    await expect(page.getByRole('link')).toHaveCount(0);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('button', { name: 'License notices', exact: true })).toBeFocused();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await startSolo(page);
    expect((await match(page)).active).not.toBeNull();
    expect(await page.evaluate(() => window.__securityViolations)).toEqual([]);
  } finally { await context.setOffline(false); }
  await page.evaluate(async () => {
    for (const registration of await navigator.serviceWorker.getRegistrations()) await registration.update();
  });
  expect(await page.evaluate(() => window.__securityViolations)).toEqual([]);
  const response = await page.reload();
  expect(response!.headers()['content-security-policy']).toContain("script-src 'self';");
  await expect(page.getByRole('heading', { name: 'Neonfall' })).toBeVisible();
});

test('an Online-mode player with no network still reaches the menu and plays, with no update notice', async ({ page, context }) => {
  await observePolicy(page);
  await page.goto('/?e2e=1');
  const title = page.getByRole('heading', { name: 'Neonfall' });
  await expect(title).toBeVisible();
  const published = await page.evaluate(async () => (await (await fetch('/version.json', { cache: 'no-store' })).json() as { version: string }).version);
  expect(published).toMatch(/\S/);
  await expect.poll(() => page.evaluate(async () => {
    const registrations = await navigator.serviceWorker.getRegistrations();
    return registrations.some((registration) => registration.active !== null) && navigator.serviceWorker.controller !== null;
  }), { timeout: 15_000 }).toBe(true);
  await enableOnline(page);
  await context.setOffline(true);
  try {
    // The site version is never precached, so with no network its read fails rather than answering stale.
    const versionRead = page.waitForEvent('requestfailed', (request) => new URL(request.url()).pathname === '/version.json');
    await page.reload();
    await expect(title).toBeVisible();
    await versionRead;
    await expect(page.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: 'Online', exact: true }))
      .toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-refresh-page]')).toHaveCount(0);
    await startSolo(page);
    expect((await match(page)).active).not.toBeNull();
    // With no shard map the backend falls back to its default shard, which this test policy does not list.
    expect((await page.evaluate(() => window.__securityViolations!)).filter((directive) => directive !== 'connect-src')).toEqual([]);
  } finally { await context.setOffline(false); }
});

test('music and recorded effects ship with the app and play offline without an earlier play', { tag: '@real-countdown' }, async ({ page, context }) => {
  await observePolicy(page);
  await observeMusic(page);
  await page.addInitScript(() => {
    window.__securityEffects = 0;
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (!this.loop) window.__securityEffects!++;
      return start.apply(this, args);
    };
  });
  // Music stays off on the first visit, so only the install can have stored the tracks.
  await page.goto('/?e2e=1');
  await page.evaluate(() => localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false } })));
  await page.reload();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), { timeout: 15000 }).toBe(true);
  const themed = ['lock', 'hold', 'clear', 'four-line-clear', 'level-up', 'milestone-half', 'milestone-final',
    'cosmic-warning', 'cosmic-impact', 'game-over', 'countdown-tick', 'countdown-go', 'overtake', 'personal-best'];
  const audio = ['/music/theme.mp3', '/music/theme-original.mp3', '/music/theme-country-western.mp3',
    '/sfx/drop.mp3', '/sfx/hold.mp3', '/sfx/line-clear.mp3', '/sfx/four-line-clear.mp3',
    ...['retro', 'zen'].flatMap((theme) => themed.map((name) => `/sfx/${theme}/${name}.mp3`))];
  await expect.poll(() => page.evaluate(async (paths) => {
    const stored = await Promise.all(paths.map((path) => caches.match(path, { ignoreSearch: true })));
    return paths.filter((_, index) => !stored[index]);
  }, audio), { timeout: 15000 }).toEqual([]);
  const served: string[] = [];
  page.on('response', (response) => {
    if (response.url().includes('.mp3')) served.push(`${new URL(response.url()).pathname} ${response.fromServiceWorker()}`);
  });
  await context.setOffline(true);
  try {
    await page.reload();
    await page.evaluate(() => localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: true, sound: true, soundTheme: 'zen' } })));
    await page.reload();
    await startSolo(page);
    await expect.poll(() => playingTracks(page)).toEqual(['/music/theme-country-western.mp3']);
    // A drop before the recording is decoded falls back to a synthesized voice, so keep dropping.
    await expect.poll(async () => {
      await page.keyboard.press('Space');
      return page.evaluate(() => window.__securityEffects);
    }).toBeGreaterThan(0);
    expect(served.every((entry) => entry.endsWith(' true'))).toBe(true);
    expect(served).toContain('/music/theme-country-western.mp3 true');
    expect(served).toContain('/sfx/zen/lock.mp3 true');
    expect(await mediaElementPlays(page)).toBe(0);
    expect(await page.evaluate(() => window.__securityViolations)).toEqual([]);
  } finally { await context.setOffline(false); }
});

test('music and sound effects load and play under the enforced policy', { tag: '@real-countdown' }, async ({ page }) => {
  await observePolicy(page);
  await observeMusic(page);
  await page.addInitScript(() => {
    window.__securityEffects = 0;
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (!this.loop) window.__securityEffects!++;
      return start.apply(this, args);
    };
  });
  const responses = new Map<string, number>();
  page.on('response', (response) => {
    if (response.url().includes('.mp3')) responses.set(new URL(response.url()).pathname, response.status());
  });
  await page.goto('/?e2e=1');
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}');
    saved.settingsVersion = 2;
    saved.settings = { ...saved.settings, music: true, sound: true };
    localStorage.setItem('neonfall.v1', JSON.stringify(saved));
  });
  await page.reload();
  await startSolo(page);
  // The default Country track and every recording of the default Zen theme.
  await expect.poll(() => responses.size).toBe(1 + Object.keys(THEME_SAMPLES.zen).length);
  await expect.poll(() => playingTracks(page)).toEqual(['/music/theme-country-western.mp3']);
  await dropPiece(page);
  await expect.poll(() => page.evaluate(() => window.__securityEffects)).toBeGreaterThan(0);
  expect(await mediaElementPlays(page)).toBe(0);
  expect([...responses.values()].every((status) => status < 400)).toBe(true);
  expect(await page.evaluate(() => window.__securityViolations)).toEqual([]);
});

test('the external gamepad probe works without inline script permission', async ({ page }) => {
  await observePolicy(page);
  await installPad(page);
  const response = await page.goto('/pad.html');
  expect(response!.headers()['content-security-policy']).toContain("script-src 'self';");
  await expect(page.getByRole('heading', { name: 'Gamepad probe' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => '__padInfo' in window)).toBe(true);
  expect(await page.evaluate(() => window.__securityViolations)).toEqual([]);
});