import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import { startSolo } from './harness';

test('fullscreen toggle enters and exits browser fullscreen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/?e2e=1');

  const enter = page.getByRole('button', { name: 'Fullscreen', exact: true });
  await expect(enter).toBeVisible();
  const about = (await page.locator('[data-about-entry]').boundingBox())!;
  const link = (await enter.boundingBox())!;
  // A text link beside About, not a row of its own.
  expect(link.height).toBeGreaterThanOrEqual(44);
  expect(link.x).toBeGreaterThanOrEqual(about.x + about.width);
  expect(Math.abs(link.y - about.y)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.fullscreenElement !== null)).toBe(false);

  await enter.click();
  const exit = page.getByRole('button', { name: 'Exit fullscreen', exact: true });
  await expect(exit).toBeVisible();
  expect(await page.evaluate(() => document.fullscreenElement === document.documentElement)).toBe(true);

  await exit.click();
  await expect(enter).toBeVisible();
  expect(await page.evaluate(() => document.fullscreenElement !== null)).toBe(false);

  // The browser's own exit, such as Escape, must update the label too.
  await enter.click();
  await expect(exit).toBeVisible();
  await page.evaluate(() => document.exitFullscreen());
  await expect(enter).toBeVisible();
});

test('fullscreen toggle is absent from submenus', async ({ page }) => {
  await page.goto('/?e2e=1');
  await page.getByRole('button', { name: /^Single Player/ }).click();
  await expect(page.getByRole('button', { name: /fullscreen/i })).toHaveCount(0);
});

/** Records, after the app's own listeners, whether each browser default was suppressed. */
async function observeDefaults(page: Page) {
  await page.addInitScript(() => {
    const seen: { type: string; code?: string; prevented: boolean }[] = [];
    Object.assign(window, { seenDefaults: seen });
    for (const type of ['keydown', 'contextmenu', 'wheel']) {
      window.addEventListener(type, (event) => {
        seen.push({ type, ...(event instanceof KeyboardEvent ? { code: event.code } : {}), prevented: event.defaultPrevented });
      }, { passive: true });
    }
  });
  type Seen = { type: string; code?: string; prevented: boolean };
  return {
    // Modifier keydowns are noise: only the shortcut's own key matters.
    read: () => page.evaluate(() => (Reflect.get(window, 'seenDefaults') as Seen[])
      .filter((seen) => seen.type !== 'keydown' || !/^(Control|Shift|Alt|Meta)/.test(seen.code ?? ''))),
    clear: () => page.evaluate(() => { (Reflect.get(window, 'seenDefaults') as Seen[]).length = 0; }),
  };
}

for (const width of [390, 1280]) {
  test(`EnforceFullScreen keeps the app fullscreen and suppresses browser chrome at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 720 });
    const defaults = await observeDefaults(page);
    await page.goto('/?e2e=1&EnforceFullScreen=1');

    const settings = page.getByRole('button', { name: 'Settings', exact: true });
    await expect(settings).toBeVisible();
    await expect(page.locator('[data-about-entry]')).toBeVisible();
    await expect(page.getByRole('button', { name: /fullscreen/i })).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-enforce-fullscreen', '');
    const isFullscreen = () => page.evaluate(() => document.fullscreenElement === document.documentElement);

    // Escape gives no user activation, so it neither enters fullscreen nor loses its default.
    await page.keyboard.press('Escape');
    expect(await isFullscreen()).toBe(false);

    const heading = (await page.getByRole('heading', { name: 'Neonfall', exact: true }).boundingBox())!;
    await page.mouse.click(heading.x + heading.width / 2, heading.y + heading.height / 2);
    await expect.poll(isFullscreen).toBe(true);
    await expect(settings).toBeVisible();

    await page.evaluate(() => document.exitFullscreen());
    await expect.poll(isFullscreen).toBe(false);
    await page.keyboard.press('KeyA');
    await expect.poll(isFullscreen).toBe(true);

    await defaults.clear();
    for (const shortcut of ['F12', 'Control+Shift+KeyI', 'Control+KeyR', 'F5', 'Control+Equal', 'Control+KeyP']) {
      await page.keyboard.press(shortcut);
    }
    await settings.click({ button: 'right' });
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    await expect.poll(defaults.read)
      .toEqual([
        ...['F12', 'KeyI', 'KeyR', 'F5', 'Equal', 'KeyP'].map((code) => ({ type: 'keydown', code, prevented: true })),
        { type: 'contextmenu', prevented: true },
        { type: 'wheel', prevented: true },
      ]);
    // Nothing above reloaded the page or left fullscreen.
    expect(await isFullscreen()).toBe(true);
    await expect(settings).toBeVisible();

    const selection = await settings.evaluate((button) => {
      const input = document.body.appendChild(document.createElement('input'));
      const styles = { button: getComputedStyle(button).userSelect, input: getComputedStyle(input).userSelect };
      input.remove();
      return styles;
    });
    expect(selection.button).toBe('none');
    expect(selection.input).not.toBe('none');

    // Ordinary navigation still works while enforced.
    await settings.click();
    await expect(page.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
    expect(await isFullscreen()).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`enforced-${width}.png`) });
  });
}

/**
 * Sign-in's popup and Web Share need the same gesture fullscreen would otherwise consume first: the
 * control must see the activation and spend it before enforced mode asks for fullscreen. Whether that
 * later request then succeeds is not asserted: Playwright's handling of the probe's popup can grant the
 * page fresh activation (seen in about 5% of loaded runs, after the control had already spent it).
 */
test('EnforceFullScreen leaves the first gesture to activation-dependent controls', async ({ page }) => {
  await page.goto('/?e2e=1&EnforceFullScreen=1');
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible();
  await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('button'));
    probe.id = 'activation-probe';
    probe.textContent = 'Needs activation';
    const events: string[] = [];
    Object.assign(window, { activationEvents: events });
    probe.addEventListener('click', () => {
      const active = navigator.userActivation.isActive;
      // window.open consumes activation exactly as sign-in does.
      window.open('about:blank', 'activation-probe', 'popup')?.close();
      events.push(`control active=${active} spent=${!navigator.userActivation.isActive}`);
    });
    const request = Element.prototype.requestFullscreen;
    Element.prototype.requestFullscreen = function (this: Element, options?: FullscreenOptions) {
      events.push('fullscreen request');
      return request.call(this, options);
    };
  });
  const probe = page.locator('#activation-probe');
  const isFullscreen = () => page.evaluate(() => document.fullscreenElement === document.documentElement);
  const events = () => page.evaluate(() => [...(Reflect.get(window, 'activationEvents') as string[])]);
  const leaveFullscreen = async () => {
    await page.evaluate(() => (document.fullscreenElement ? document.exitFullscreen() : undefined));
    await expect.poll(isFullscreen).toBe(false);
    await page.evaluate(() => { (Reflect.get(window, 'activationEvents') as string[]).length = 0; });
  };
  const gestureOrder = ['control active=true spent=true', 'fullscreen request'];

  await probe.click();
  await expect.poll(events).toEqual(gestureOrder);
  await leaveFullscreen();
  // A plain gesture with nothing to spend its activation enters fullscreen.
  await page.mouse.click(2, 2);
  await expect.poll(isFullscreen).toBe(true);
  expect(await events()).toEqual(['fullscreen request']);

  await leaveFullscreen();
  await probe.focus();
  await page.keyboard.press('Enter');
  await expect.poll(events).toEqual(gestureOrder);
  await leaveFullscreen();
  // Space clicks on release, after a keydown-time request would already have spent the activation.
  await probe.focus();
  await page.keyboard.press('Space');
  await expect.poll(events).toEqual(gestureOrder);
});

for (const enforced of [false, true]) {
  test(`the gameplay cursor hides only while fullscreen${enforced ? ' (EnforceFullScreen)' : ''}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(enforced ? '/?e2e=1&EnforceFullScreen=1' : '/?e2e=1');
    const cursors = () => page.evaluate(() => {
      const canvas = document.querySelector('canvas[data-play-surface]');
      const menu = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Menu');
      return {
        board: canvas ? getComputedStyle(canvas).cursor : null,
        menu: menu ? getComputedStyle(menu).cursor : null,
        backdrop: getComputedStyle(document.body).cursor,
      };
    });

    await startSolo(page);
    if (!enforced) {
      expect((await cursors()).board).toBe('auto');
      await page.evaluate(() => document.documentElement.requestFullscreen());
    }
    await expect.poll(cursors).toEqual({ board: 'none', menu: 'pointer', backdrop: 'auto' });

    // Menus and overlays keep the cursor.
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    const resume = page.getByRole('button', { name: 'Resume', exact: true });
    await expect(resume).toBeVisible();
    expect(await resume.evaluate((button) => getComputedStyle(button).cursor)).not.toBe('none');
    if (!enforced) {
      await page.evaluate(() => document.exitFullscreen());
      await expect.poll(async () => (await cursors()).board).toBe('auto');
    }
  });
}

test('without EnforceFullScreen the browser keeps its context menu and shortcuts', async ({ page }) => {
  const defaults = await observeDefaults(page);
  await page.goto('/?e2e=1');
  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  await expect(settings).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-enforce-fullscreen');

  await settings.click({ button: 'right' });
  await page.keyboard.press('F12');
  await expect.poll(defaults.read).toEqual([
    { type: 'contextmenu', prevented: false },
    { type: 'keydown', code: 'F12', prevented: false },
  ]);
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
});

/**
 * F11 puts the browser itself in fullscreen without setting `document.fullscreenElement`, and no
 * automation API can press it: Chromium accepts `Emulation.setEmulatedMedia` but does not
 * implement the `display-mode` feature, so the query the menu reads is stubbed here. This checks
 * how the menu handles that state, not Chromium's own F11 reporting.
 */
test('fullscreen toggle reports F11 fullscreen it cannot exit', async ({ page }) => {
  await page.addInitScript(() => {
    const real = window.matchMedia.bind(window);
    window.matchMedia = (query: string) => query === '(display-mode: fullscreen)'
      ? {
        matches: true,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      } satisfies MediaQueryList
      : real(query);
  });
  await page.goto('/?e2e=1');

  const exit = page.getByRole('button', { name: 'Exit fullscreen', exact: true });
  await expect(exit).toBeVisible();
  await expect(exit).toBeDisabled();
  await expect(exit).toHaveAttribute('title', 'Use your browser shortcut to exit fullscreen.');
  // The label admits fullscreen even though this page owns none of it.
  expect(await page.evaluate(() => document.fullscreenElement !== null)).toBe(false);
  await expect(page.getByRole('button', { name: 'Fullscreen', exact: true })).toHaveCount(0);
});

/** Chromium does not implement the `display-mode` feature for emulation, so installed launch is stubbed. */
test('fullscreen toggle is absent from an installed app window', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.addInitScript(() => {
    const real = window.matchMedia.bind(window);
    window.matchMedia = (query: string) => query === '(display-mode: standalone)'
      ? {
        matches: true,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      } satisfies MediaQueryList
      : real(query);
  });
  await page.goto('/?e2e=1');

  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  await expect(settings).toBeVisible();
  // Absence only means something if the API is available and the stub took effect.
  expect(await page.evaluate(() => ({
    enabled: document.fullscreenEnabled,
    standalone: window.matchMedia('(display-mode: standalone)').matches,
  }))).toEqual({ enabled: true, standalone: true });
  await expect(page.locator('#fullscreen-toggle')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /fullscreen/i })).toHaveCount(0);

  const row = await settings.evaluate((element) => [...element.parentElement!.children].map((child) => {
    const bounds = child.getBoundingClientRect();
    return { text: child.textContent ?? '', height: bounds.height, left: bounds.left, right: bounds.right };
  }));
  expect(row.map((entry) => entry.text)).toEqual(['How to play', 'Leaderboard', 'Settings']);
  expect(row.filter((entry) => entry.height < 44)).toEqual([]);
  expect(row.filter((entry) => entry.left < -1 || entry.right > 320 + 1)).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('nav-installed-320.png') });
});

/**
 * Gamepad Accept clicks from a requestAnimationFrame poll, which carries no user activation, so
 * the browser refuses the request. That refusal cannot be produced through the gamepad harness,
 * because Playwright's `page.evaluate` grants activation, so the rejection is stubbed here. A
 * separate manual probe confirmed a real rAF click is refused by Chromium.
 */
test('fullscreen toggle explains a refused request instead of doing nothing', async ({ page }) => {
  await page.addInitScript(() => {
    // documentElement does not exist yet when this runs, so the prototypes are the reliable target.
    const blocked = () => Reflect.get(window, 'blockFullscreen') === true;
    const real = Element.prototype.requestFullscreen;
    const realExit = Document.prototype.exitFullscreen;
    Object.assign(window, { blockFullscreen: true });
    Element.prototype.requestFullscreen = function request(this: Element, options?: FullscreenOptions) {
      return blocked() ? Promise.reject(new Error('no user activation')) : real.call(this, options);
    };
    Document.prototype.exitFullscreen = function exit(this: Document) {
      return blocked() ? Promise.reject(new Error('refused')) : realExit.call(this);
    };
  });
  await page.goto('/?e2e=1');

  const enter = page.getByRole('button', { name: 'Fullscreen', exact: true });
  const exit = page.getByRole('button', { name: 'Exit fullscreen', exact: true });
  const refusal = page.getByText('Your browser blocked fullscreen. Use a key, click or tap instead.', { exact: true });

  await enter.click();
  await expect(refusal).toBeVisible();
  // The control stays honest about the state it is actually in.
  await expect(enter).toBeVisible();
  expect(await page.evaluate(() => document.fullscreenElement !== null)).toBe(false);

  // A real transition answers the refusal, so the explanation must not outlive it.
  await page.evaluate(() => Object.assign(window, { blockFullscreen: false }));
  await enter.click();
  await expect(exit).toBeVisible();
  await expect(refusal).toHaveCount(0);

  // A refused exit must be explained too, not silently swallowed.
  await page.evaluate(() => Object.assign(window, { blockFullscreen: true }));
  await exit.click();
  await expect(refusal).toBeVisible();
  await expect(exit).toBeVisible();
  expect(await page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
});

for (const locale of [
  { language: 'fr', fullscreen: 'Plein écran', settings: 'Paramètres', about: 'À propos' },
  { language: 'ru', fullscreen: 'Полный экран', settings: 'Настройки', about: 'Об игре' },
] as const) {
  test(`title nav and footer fit their ${locale.language} labels at 320px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.addInitScript((language) => localStorage.setItem('neonfall.v1', JSON.stringify({
      language, settingsVersion: 2, settings: { music: false, sound: false },
    })), locale.language);
    await page.goto('/?e2e=1');

    const toggle = page.getByRole('button', { name: locale.fullscreen, exact: true });
    const settings = page.getByRole('button', { name: locale.settings, exact: true });
    await expect(toggle).toBeVisible();
    await expect(settings).toBeVisible();

    // Every nav and footer entry keeps a 44px target and stays inside the viewport in the longest locales.
    const rowOf = (element: Element) => [...element.parentElement!.children].map((child) => {
      const bounds = child.getBoundingClientRect();
      return { text: child.textContent ?? '', height: bounds.height, left: bounds.left, right: bounds.right };
    });
    const nav = await settings.evaluate(rowOf);
    const footer = await toggle.evaluate(rowOf);
    expect(nav.length).toBe(3);
    expect(footer.map((entry) => entry.text)).toEqual([locale.about, locale.fullscreen]);
    for (const row of [nav, footer]) {
      expect(row.filter((entry) => entry.height < 44)).toEqual([]);
      expect(row.filter((entry) => entry.left < -1 || entry.right > 320 + 1)).toEqual([]);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await page.screenshot({ path: testInfo.outputPath(`nav-${locale.language}-320.png`) });
  });
}
