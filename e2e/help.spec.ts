import { readFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import { test } from './fixtures';
import { GAME_MODE_IDS } from '@neonfall/core/engine/modes';
import { BLUEPRINT_IDS, BLUEPRINTS } from '@neonfall/core/engine/architect';
import { POWER_IDS, POWERS } from '@neonfall/core/engine/powers';
import { BOARD_CAPACITY } from '@neonfall/core/net';
import { LOCAL_MODES, MODE_LABELS } from '../packages/web/src/app/format';
import { expectMenuBack, openAbout, openApp, openHelpTopic, openSettingsSection, pressSystemBack } from './harness';
import { DEFAULT_INPUT_SETTINGS } from '../packages/web/src/input/settings';
import { setLanguage, translate } from '../packages/web/src/i18n';
import { blueprintName, blueprintRequirement, blueprintRule } from '../packages/web/src/app/architectLabels';

for (const locale of [
  { language: 'en', help: 'How to play', back: 'Back', width: 320, height: 640 },
  { language: 'fr', help: 'Comment jouer', back: 'Retour', width: 390, height: 844 },
  { language: 'ja', help: '遊び方', back: '戻る', width: 1440, height: 900 },
  { language: 'ru', help: 'Как играть', back: 'Назад', width: 844, height: 390 },
] as const) {
  test(`Architect guide lists every objective offline in ${locale.language} at ${locale.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: locale.width, height: locale.height });
    await page.addInitScript((language) => localStorage.setItem('neonfall.v1', JSON.stringify({
      language, settingsVersion: 2, settings: { music: false, sound: false },
    })), locale.language);
    await page.goto('/?e2e=1');
    const external: string[] = [];
    const origin = new URL(page.url()).origin;
    page.on('request', (request) => { if (new URL(request.url()).origin !== origin) external.push(request.url()); });
    const entry = page.getByRole('button', { name: locale.help, exact: true });
    await entry.click();
    await openHelpTopic(page, 'architect');
    const guide = page.getByTestId('architect-guide');
    expect(await guide.locator('li').evaluateAll((items) => items.map((item) => item.getAttribute('data-blueprint')))).toEqual(BLUEPRINT_IDS);
    setLanguage(locale.language);
    try {
      for (const id of BLUEPRINT_IDS) {
        const item = guide.locator(`[data-blueprint="${id}"]`);
        await item.scrollIntoViewIfNeeded();
        await expect(item.getByRole('heading', { name: blueprintName(id), exact: true })).toBeVisible();
        await expect(item).toContainText(blueprintRequirement(id));
        await expect(item).toContainText(blueprintRule(id));
        await expect(item).toContainText(translate('Speed bonus window: {{seconds}} active seconds', { seconds: BLUEPRINTS[id].windowTicks / 60 }));
        expect(await item.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= innerWidth && element.scrollWidth <= element.clientWidth + 1;
        })).toBe(true);
      }
      await expect(guide).toContainText(translate('There are no skips. Each blueprint lasts exactly as long as its speed bonus: when that runs out the blueprint expires, costs {{penalty}} points and is replaced by the next one. Advanced objectives, especially full T-spins and perfect clears, are the most likely to expire.', { penalty: '250' }));
      await expect(guide).toContainText(translate('All ten blueprints are shuffled into a set. Complete each once, then receive a freshly shuffled set. Any blueprint can be first. The last blueprint of one set may also be the first of the next.'));
      await expect(guide).toContainText(translate('Each game shuffles its sets separately from the falling pieces, so how quickly you complete objectives never changes their order. There is one active blueprint and one next preview; requirements never increase.'));
      for (const message of [
        'Independent wells receive the same seeded blueprint sequence but advance separately. Co-op and each Team War well share one blueprint: every teammate’s placement can advance or reset its progress. The completing pilot receives the reward once, and it also counts in the shared well total.',
        'Co-op Wide keeps the same targets, height limits and bonus windows across all twenty columns. Only normal placements and line clears count. Purge’s extra rows and incoming garbage or powers never complete a blueprint by themselves; blueprint rewards send no extra attacks.',
        'Local pauses and countdowns freeze the bonus; online menus do not pause it. Line clears resolve immediately without stopping play; visual effects do not delay progress. Progress starts fresh on activation, and one placement can complete only the current blueprint. Moving, rotating and Hold never advance or reset progress.',
        'CPUs attempt the active blueprint within their difficulty’s skills and usual speed; advanced goals are not guaranteed. CPU seats and temporary substitutes remain unranked, even after a human returns. Daily Challenge offers only Blitz, Ultra and Marathon.',
        'Architect saves ordinary solo bests and recent runs. Local solo Replay works for guests and Offline games too. Eligible account runs rank by total score, including blueprint rewards, in all seven ordinary categories, with the usual P1 or original-host ownership. Only an available #1 recording is public; watching never saves records or uploads scores.',
      ] as const) await expect(guide).toContainText(translate(message));
      await page.screenshot({ path: testInfo.outputPath(`architect-guide-${locale.language}-${locale.width}.png`) });
      await guide.getByRole('heading', { level: 2 }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`architect-guide-start-${locale.language}-${locale.width}.png`) });
    } finally { setLanguage('en'); }
    const back = page.getByRole('button', { name: locale.back, exact: true });
    await back.scrollIntoViewIfNeeded();
    expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await back.focus();
    await expect(back).toBeFocused();
    // Back climbs one level: the topic list first, then the title.
    await back.press('Enter');
    await expect(guide).toHaveCount(0);
    const topicEntry = page.locator('[data-help-topic="architect"]');
    await expect(topicEntry).toBeFocused();
    await back.click();
    await expect(entry).toBeVisible();
    await expect(page.locator('[data-help-topic]')).toHaveCount(0);
    expect(external).toEqual([]);
  });
}

test('language preference survives reload without resetting controls or records', async ({ page }, testInfo) => {
  const saved = {
    settingsVersion: 2, settings: { ...DEFAULT_INPUT_SETTINGS, music: false, dasTicks: 19 },
    networkMode: 'offline', nickname: 'Anon-10202', playerId: 'language-test-device',
    bests: { marathon: { score: 1234, lines: 8, elapsedTicks: 600 } },
    history: { marathon: [{ score: 1234, lines: 8, elapsedTicks: 600, piecesPlaced: 20, at: 123 }] },
  };
  await page.addInitScript((value) => {
    if (!localStorage.getItem('neonfall.v1')) localStorage.setItem('neonfall.v1', JSON.stringify(value));
  }, saved);
  await page.setViewportSize({ width: 320, height: 780 });
  await page.goto('/?e2e=1');
  let legalText: string[] | null = null;
  for (const [language, heading, label, back, disclaimer] of [
    ['fr', 'Paramètres', 'Langue', 'Retour', 'Neonfall a été développé avec l’aide de l’IA.'],
    ['ja', '設定', '言語', '戻る', 'NeonfallはAIの支援を受けて開発されました。'],
    ['ru', 'Настройки', 'Язык', 'Назад', 'Neonfall разработан с помощью искусственного интеллекта.'],
    ['en', 'Settings', 'Language', 'Back', 'Neonfall was developed with the assistance of AI.'],
  ]) {
    await page.getByRole('button', { name: /^(Settings|Paramètres|設定|Настройки)$/ }).click();
    await openSettingsSection(page, 'general');
    await page.locator('#language').selectOption(language);
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await expect(page.getByRole('combobox', { name: label, exact: true })).toHaveValue(language);
    await expect(page.locator('html')).toHaveAttribute('lang', language);
    const bounds = await page.locator('#language').boundingBox();
    expect(bounds!.height).toBeGreaterThanOrEqual(44);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', language);
    await expect(page.getByRole('button', { name: heading, exact: true })).toBeVisible();
    await openAbout(page);
    const legal = page.getByRole('button', { name: 'Terms & legal notice', exact: true });
    const privacy = page.getByRole('button', { name: 'Privacy & data', exact: true });
    const note = page.getByText(disclaimer, { exact: true });
    await expect(note).toBeVisible();
    expect(await note.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(element);
      return element.tagName === 'P' && !element.hasAttribute('tabindex')
        && [...range.getClientRects()].every((text) => text.left >= bounds.left && text.right <= bounds.right + 1)
        && bounds.left >= 0 && bounds.right <= innerWidth;
    })).toBe(true);
    const noteBounds = (await note.boundingBox())!;
    const lastBounds = (await page.getByRole('button', { name: /^(Credits & licenses|Crédits et licences|クレジットとライセンス|Авторы и лицензии)$/ }).boundingBox())!;
    const backBounds = (await page.getByRole('button', { name: back, exact: true }).boundingBox())!;
    expect(noteBounds.y).toBeGreaterThanOrEqual(lastBounds.y + lastBounds.height);
    expect(noteBounds.y + noteBounds.height).toBeLessThanOrEqual(backBounds.y);
    await page.screenshot({ path: testInfo.outputPath(`about-ai-${language}-320.png`) });
    await expect(privacy).toHaveAttribute('lang', 'en');
    expect(await privacy.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await expect(legal).toHaveAttribute('lang', 'en');
    await legal.scrollIntoViewIfNeeded();
    expect(await legal.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await legal.click();
    await expect(note).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Terms & conditions', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Legal notice', exact: true })).toBeAttached();
    await expect(page.getByRole('heading', { name: 'Terms & legal notice', exact: true }).locator('..')).toHaveAttribute('lang', 'en');
    const documents = await page.getByRole('article').allInnerTexts();
    expect(documents).toHaveLength(2);
    if (legalText) expect(documents).toEqual(legalText);
    else legalText = documents;
    await page.getByRole('button', { name: back, exact: true }).click();
    await expect(legal).toBeFocused();
    await page.getByRole('button', { name: back, exact: true }).click();
    await expect(page.locator('[data-about-entry]')).toBeFocused();
    await expect(note).toHaveCount(0);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!))).toEqual({ ...saved, language });
  }
});

/**
 * Drawn from the same tables the game runs on, so adding a mode or a power without a word
 * of explanation fails here rather than shipping undocumented.
 */
test.describe('the help page', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?e2e=1');
    await page.getByRole('button', { name: 'How to play' }).click();
    await expect(page.getByRole('heading', { name: 'How to play' })).toBeVisible();
  });

  test('lists every topic and opens one subject at a time', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const entries = page.locator('[data-help-topic]');
    await expect(entries).toHaveCount(8);
    await expect(entries).toHaveText([
      'The basics', 'On your own', 'Architect blueprints', 'Together', 'Tactics',
      'Online rooms and rematches', 'Leaderboards', 'Powers',
    ]);
    for (const bounds of await entries.evaluateAll((items) => items.map((item) => item.getBoundingClientRect()))) {
      expect(bounds.height).toBeGreaterThanOrEqual(44);
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(320);
    }
    // The rules only exist once a subject is chosen, and Back returns to that same entry.
    await expect(page.getByText('Fill a row all the way across and it clears. Let the stack reach the top and the run is over.')).toHaveCount(0);
    await openHelpTopic(page, 'basics');
    await expect(page.getByRole('heading', { name: 'How to play', exact: true })).toBeVisible();
    await expect(page.getByText('Fill a row all the way across and it clears. Let the stack reach the top and the run is over.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Powers', exact: true })).toHaveCount(0);
    await (await expectMenuBack(page)).click();
    await expect(page.locator('[data-help-topic="basics"]')).toBeFocused();
  });

  test('explains every solo mode', async ({ page }) => {
    await openHelpTopic(page, 'solo');
    for (const mode of GAME_MODE_IDS) {
      await expect(page.getByText(mode === 'chill' ? 'Practice' : MODE_LABELS[mode], { exact: true })).toBeVisible();
    }
    await expect(page.getByText('Chill', { exact: true })).toHaveCount(0);
  });

  test('explains Blitz as a sixty-second version of Ultra', async ({ page }) => {
    await openHelpTopic(page, 'solo');
    await expect(page.getByText('Blitz 1:00', { exact: true })).toBeVisible();
    await expect(page.getByText('One minute. Score as high as possible.', { exact: true })).toBeVisible();
    await expect(page.getByText('The same scoring and fixed gravity as Ultra, with just sixty seconds to clear as much as you can.', { exact: true })).toBeVisible();
  });

  test('explains every multiplayer mode', async ({ page }) => {
    await openHelpTopic(page, 'multiplayer');
    for (const mode of LOCAL_MODES) {
      await expect(page.getByText(mode.label, { exact: true })).toBeVisible();
    }
  });

  test('explains Tactics scoring', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await openHelpTopic(page, 'tactics');
    const section = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Tactics', exact: true }) });
    for (const label of ['Finisher bonus', 'Heat', 'Turn clock', 'Danger line', 'Burn', 'Blow', 'Points preview', 'Advanced', 'Winning']) {
      await expect(section.getByText(label, { exact: true }).first()).toBeVisible();
    }
    // The Advanced rule says where to turn it on, what it hides and what still shows once the piece drops.
    const advanced = section.getByText(/^Advanced mode is for players who want to do the math/);
    await advanced.scrollIntoViewIfNeeded();
    await expect(advanced).toContainText('under Previews in the Local Play setup');
    await expect(advanced).toContainText('an arrow on every block as it moves');
    const rule = advanced.locator('..');
    const ruleBox = (await rule.boundingBox())!;
    expect(ruleBox.x + ruleBox.width).toBeLessThanOrEqual(320);
    await rule.screenshot({ path: testInfo.outputPath('tactics-help-advanced-320.png') });
    // The Blow picture shows the cyan side arrows and crosses of the in-game preview.
    const blow = section.locator('figure').filter({ hasText: 'Blowing this O shoves the rows beside it outward.' });
    await blow.scrollIntoViewIfNeeded();
    await expect(blow.locator('path[stroke="#54e6ff"]')).not.toHaveCount(0);
    const box = (await blow.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
    await blow.screenshot({ path: testInfo.outputPath('tactics-help-blow-320.png') });
    await section.getByText(/You score 12 \+ 10 = 22/).scrollIntoViewIfNeeded();
    await expect(section.getByText(/You score 12 \+ 10 = 22/)).toBeVisible();
    expect(await section.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await (await expectMenuBack(page)).click();
    await expect(page.locator('[data-help-topic="tactics"]')).toBeFocused();
  });

  for (const size of [{ width: 320, height: 640 }, { width: 390, height: 844 }, { width: 1280, height: 800 }]) test(`pictures each part of the Tactics screen at ${size.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(size);
    await openHelpTopic(page, 'tactics');
    const section = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Tactics', exact: true }) });
    await expect(section.getByRole('heading', { name: 'Screen and controls', exact: true })).toBeVisible();
    // Every guide well is painted by the real board renderer.
    const wells = section.locator('[data-tactics-guide-well]');
    await expect(wells).toHaveCount(5);
    for (const well of await wells.all()) {
      await well.scrollIntoViewIfNeeded();
      await expect.poll(() => well.evaluate((canvas) => {
        const surface = canvas as HTMLCanvasElement;
        if (surface.width === 0) return 0;
        const pixels = surface.getContext('2d')!.getImageData(0, 0, surface.width, surface.height).data;
        let lit = 0;
        for (let offset = 3; offset < pixels.length; offset += 4) if (pixels[offset]! > 200) lit++;
        return lit;
      })).toBeGreaterThan(100);
    }
    const action = section.locator('[data-tactics-guide="Build, Blow or Burn"]');
    await expect(action.locator('[data-tactics-action]')).toHaveText(['Build', 'Blow', 'Burn']);
    await expect(action.getByText(/Tap or click it, press B, or pull the right trigger to switch/)).toBeVisible();
    expect(await section.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    for (const part of await section.locator('[data-tactics-guide]').all()) {
      const box = (await part.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(size.width);
    }
    await section.locator('[data-tactics-guide-overview]').screenshot({ path: testInfo.outputPath(`tactics-guide-${size.width}-overview.png`) });
    for (const [index, part] of (await section.locator('[data-tactics-guide]').all()).entries()) {
      await part.screenshot({ path: testInfo.outputPath(`tactics-guide-${size.width}-${index + 1}.png`) });
    }
  });

  test('explains lobby closure separately from round reconnects and host changes', async ({ page }) => {
    await openHelpTopic(page, 'online');
    const heading = page.getByRole('heading', { name: 'Online rooms and rematches', exact: true });
    await heading.scrollIntoViewIfNeeded();
    await expect(heading.locator('..')).toContainText(
      'If the host leaves the lobby, the room closes for everyone and no new host takes over. If the host only loses connection, for example while sharing the invite from another app, the room waits 60 seconds for them to come back. During a round or its results, reconnecting and host changes still work.',
    );
  });

  test('explains leaderboard rankings and eligible results', async ({ page }) => {
    await openHelpTopic(page, 'leaderboards');
    const section = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Leaderboards', exact: true }) });
    await expect(section.getByText(`Marathon, Sprint, Ultra, Blitz, Cosmic and Architect each have separate Single player, Co-op, Co-op Wide, Versus, Versus War and Versus War: Powers boards. Team War 2v2 has Marathon, Cosmic and Architect boards. Each keeps the top ${BOARD_CAPACITY} score rows. Highest scores rank first; Sprint ranks by the scoring board's fastest 40-line time.`, { exact: true })).toBeVisible();
    await expect(section.getByText("Local competitive games save P1's result, win or lose; Team War saves P1's team total. Co-op saves the shared team total. Online games credit the original host's player or team, not the winner, a later host, each teammate or a spectator. Guest human teammates and opponents can participate in a ranked match. Practice, Chill and games with CPUs are unranked.", { exact: true })).toBeVisible();
    await expect(section.getByText('Every match type combines local and online results, with one best per account and input type: Keyboard, Touch, Controller or Unknown. Each account can have up to four results per board. Co-op and Co-op Wide remain separate; player counts share a board.', { exact: true })).toBeVisible();
    await expect(section.getByText('Controls shown are the most used by gameplay actions on the scoring board; shared wells count the whole team.', { exact: true })).toBeVisible();
    await expect(section.getByText(`Ordinary leaderboard rows show the saved best's source and most-used input. Local means play on one device, not Offline mode; Online means a room-hosted game. Input and Geometry filters narrow the shared top ${BOARD_CAPACITY} and keep overall ranks. Only the overall #1 can offer a replay.`, { exact: true })).toBeVisible();
    await expect(section.getByText(`Daily also keeps one best per input type. Input selects Your best and Your rank; All shows your best overall. Personal results outside the top ${BOARD_CAPACITY} remain available through Yesterday.`, { exact: true })).toBeVisible();
    await expect(section.getByText('Cyan trophy:', { exact: true })).toBeVisible();
    await expect(section.getByText('Crossed circle:', { exact: true })).toBeVisible();
    await expect(section.locator('[data-leaderboard="eligible"] svg')).toBeVisible();
    await expect(section.locator('[data-leaderboard="unranked"] svg')).toBeVisible();
    await expect(section.getByText(/It does not guarantee a saved score or leaderboard placement/)).toBeVisible();
  });

  test('explains sign-in and Online requirements for score uploads', async ({ page }) => {
    await openHelpTopic(page, 'leaderboards');
    const section = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Leaderboards', exact: true }) });
    await expect(section.getByText('Score uploads require Google sign-in and Online mode.', { exact: true })).toBeVisible();
    await expect(section.getByText('Sign in before playing or joining a room. Eligible results upload automatically at match end. Guest and Offline runs cannot be uploaded later.')).toBeVisible();
  });

  test('explains every power', async ({ page }) => {
    await openHelpTopic(page, 'powers');
    for (const id of POWER_IDS) {
      await expect(page.getByText(POWERS[id].name, { exact: true })).toBeVisible();
      await expect(page.getByText(POWERS[id].blurb, { exact: true })).toBeVisible();
    }
  });

  test('goes back to the title', async ({ page }) => {
    await openHelpTopic(page, 'powers');
    await page.getByRole('heading', { name: 'Powers', exact: true }).scrollIntoViewIfNeeded();
    await (await expectMenuBack(page)).click();
    await expect(page.locator('[data-help-topic="powers"]')).toBeFocused();
    const back = await expectMenuBack(page);
    await back.click();
    await expect(page.getByRole('button', { name: 'Single Player' })).toBeVisible();
  });
});

test('credits group names by license with local notices offline', async ({ page }) => {
  await page.goto('/?e2e=1');
  await expect(page.getByRole('button', { name: 'Offline', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const origin = new URL(page.url()).origin;
  const externalRequests: string[] = [];
  const audioRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).origin !== origin) externalRequests.push(request.url());
    if (/\/(music|sfx)\//.test(new URL(request.url()).pathname)) audioRequests.push(request.url());
  });

  await openAbout(page);
  await page.getByRole('button', { name: 'Credits & licenses', exact: true }).click({ timeout: 5000 });
  await expect(page.getByRole('heading', { name: 'Credits & licenses', exact: true })).toBeVisible();
  const groups: Record<string, string[]> = {
    'Apache 2.0': ['Google Auth Library', 'Playwright', 'TypeScript'],
    'ISC + MIT': ['Lucide'],
    'CC BY 3.0 US': ['FluidR3 GM instrument samples'],
    'CC BY 4.0': ['DB-IP IP-to-Country Lite'],
    'Pixabay Content License': ['Original theme - Gregor Quendel', 'Four-line clear - floraphonic'],
    'Public domain': ['Korobeiniki melody'],
  };
  await expect(page.getByRole('heading', { level: 2 })).toHaveText(Object.keys(groups));
  await expect(page.getByRole('heading', { name: 'License unverified', exact: true })).toHaveCount(0);
  for (const [license, names] of Object.entries(groups)) {
    const section = page.locator('section').filter({ has: page.getByRole('heading', { name: license, exact: true }) });
    await expect(section.getByRole('listitem')).toHaveText(names);
  }
  await expect(page.locator('li > *, section a, p')).toHaveCount(0);
  await expect(page.getByText('React', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'License notices', exact: true })).toBeVisible();
  const notices = await page.request.get('/third-party-notices.txt');
  expect(notices.ok()).toBe(true);
  const noticeText = await notices.text();
  expect(noticeText).toContain('Lucide Icons and Contributors');
  expect(noticeText).toContain('Cole Bemis');
  expect(noticeText).toContain('Apache License');
  expect(noticeText).toMatch(/^react\r?$/m);
  expect(noticeText).not.toMatch(/@\d+\.\d+/);
  expect(noticeText).not.toMatch(/\/(?:tree|blob)\/v?\d+\.\d+/);
  const workboxLicense = await readFile(new URL('../node_modules/workbox-core/LICENSE', import.meta.url), 'utf8');
  expect(noticeText).toContain('workbox-core and bundled Workbox modules');
  expect(noticeText.replaceAll('\r\n', '\n')).toContain(workboxLicense.replaceAll('\r\n', '\n').trim());
  expect(noticeText).toContain('IP Geolocation by DB-IP');
  expect(noticeText).toContain('https://db-ip.com/');
  expect(noticeText).toContain('https://creativecommons.org/licenses/by/4.0/');
  expect(noticeText).toContain('Bundled file: music/theme-original.mp3');
  expect(noticeText).toContain('Creator: Gregor Quendel (GregorQuendel)');
  expect(noticeText).toContain('https://pixabay.com/music/classical-string-quartet-tetris-theme-korobeiniki-rearranged-arr-for-strings-185592/');
  expect(noticeText).toContain('License: Pixabay Content License');
  expect(noticeText).toContain('https://pixabay.com/service/terms/');
  expect(noticeText).toContain('Bundled file: sfx/four-line-clear.mp3');
  expect(noticeText).toContain('Title: Man Says Awesome');
  expect(noticeText).toContain('Creator: floraphonic');
  expect(noticeText).toContain('https://pixabay.com/sound-effects/people-man-says-awesome-184037/');
  expect(noticeText).toContain('Project-synthesized sound effects');
  expect(noticeText).toContain('sfx/drop.mp3 - piece drop');
  expect(noticeText).toContain('sfx/hold.mp3 - hold');
  expect(noticeText).toContain('sfx/line-clear.mp3 - ordinary line clear');
  const countryStart = noticeText.indexOf('Country music arrangement and instrument samples');
  const countryEnd = noticeText.indexOf('Four-line-clear recording');
  expect(countryStart).toBeGreaterThan(0);
  expect(countryEnd).toBeGreaterThan(countryStart);
  const countryNotice = noticeText.slice(countryStart, countryEnd).replace(/\s+/g, ' ');
  expect(countryNotice).toContain('Bundled file: music/theme-country-western.mp3');
  expect(countryNotice).toContain('Title: Korobeiniki - Country Banjo Instrumental');
  expect(countryNotice).toContain('Benjamin Gleitzman');
  expect(countryNotice).toContain('https://github.com/gleitz/midi-js-soundfonts/');
  expect(countryNotice).toContain('044fab8e1456bfafc5776e86dfd6bb8697149aef');
  expect(countryNotice).toContain('https://creativecommons.org/licenses/by/3.0/us/');
  expect(countryNotice).toContain('Changes to the samples:');
  expect(countryNotice).toContain('Copyright 2000-2002, 2008 Frank Wen');
  expect(countryNotice).toContain('Copyright 2008 Toby Smithe');
  expect(countryNotice).toContain('Fluid R3 source soundfont - MIT notice');
  expect(countryNotice).toContain('Permission is hereby granted, free of charge, to any person');
  expect(countryNotice).toContain('The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.');
  expect(countryNotice).toContain('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND');
  expect(countryNotice).toContain('FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.');
  expect(externalRequests).toEqual([]);
  expect(audioRequests).toEqual([]);

  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Credits & licenses', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Single Player' })).toBeVisible();
  await expect(page.locator('[data-about-entry]')).toBeFocused();
});

test('license notices stay in game and return to credits', async ({ page }) => {
  await page.goto('/?e2e=1');
  const initialUrl = page.url();
  const initialPages = page.context().pages().length;
  await openAbout(page);
  const credits = page.getByRole('button', { name: 'Credits & licenses', exact: true });
  await credits.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Credits & licenses', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(credits).toBeFocused();
  await page.keyboard.press('Enter');
  const notices = page.getByRole('button', { name: 'License notices', exact: true });
  await notices.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'License notices', exact: true })).toBeFocused();
  const document = page.getByRole('article', { name: 'Third-party license notices', exact: true });
  await expect(document).toBeVisible();
  const source = await readFile(new URL('../packages/web/public/third-party-notices.txt', import.meta.url), 'utf8');
  expect((await document.innerText()).replace(/\s+/g, ' ').trim()).toBe(source.replace(/^={72}\r?$/gm, '').replace(/\s+/g, ' ').trim());
  await expect(document.getByRole('heading', { name: '@playwright/test Declared license: Apache-2.0', exact: true })).toBeVisible();
  expect(await document.innerText()).not.toMatch(/@\d+\.\d+/);
  expect(page.context().pages()).toHaveLength(initialPages);
  await expect(page).toHaveURL(initialUrl);
  await expect(page.getByRole('link')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: 'Credits & licenses', exact: true })).toBeVisible();
  await expect(notices).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(document).toBeVisible();
  const back = await expectMenuBack(page, 'Back', 'top');
  await document.getByRole('heading').last().scrollIntoViewIfNeeded();
  await expect(back).toBeInViewport();
  await expectMenuBack(page, 'Back', 'top');
  await back.click();
  await expect(notices).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(credits).toBeFocused();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Single Player' })).toBeVisible();
  await expect(page.locator('[data-about-entry]')).toBeFocused();
});

test('the browser Back button steps back one menu level and never leaves the game', async ({ page }) => {
  await openApp(page);
  const url = page.url();
  const singlePlayer = page.getByRole('button', { name: /Single Player/ });
  const practice = page.locator('[data-solo-mode="chill"]');
  await singlePlayer.click();
  await expect(practice).toBeVisible();
  await pressSystemBack(page);
  await expect(practice).toHaveCount(0);
  await expect(singlePlayer).toBeVisible();

  await page.getByRole('button', { name: 'How to play', exact: true }).click();
  await openHelpTopic(page, 'basics');
  await pressSystemBack(page);
  await expect(page.locator('[data-help-topic]')).toHaveCount(8);
  await expect(page.locator('[data-help-topic="basics"]')).toBeFocused();
  await pressSystemBack(page);
  await expect(singlePlayer).toBeVisible();

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await openSettingsSection(page, 'graphics');
  await pressSystemBack(page);
  await expect(page.locator('[data-settings-section]')).toHaveCount(6);
  await expect(page.locator('[data-settings-section="graphics"]')).toBeFocused();
  await pressSystemBack(page);
  await expect(page.locator('[data-settings-section]')).toHaveCount(0);
  await expect(singlePlayer).toBeVisible();

  await openAbout(page);
  await page.getByRole('button', { name: 'Credits & licenses', exact: true }).click();
  await page.getByRole('button', { name: 'License notices', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'License notices', exact: true })).toBeVisible();
  await pressSystemBack(page);
  await expect(page.getByRole('heading', { name: 'Credits & licenses', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'License notices', exact: true })).toBeFocused();
  await pressSystemBack(page);
  await expect(page.getByRole('button', { name: 'Credits & licenses', exact: true })).toBeFocused();
  await pressSystemBack(page);
  await expect(page.locator('[data-about-entry]')).toBeFocused();

  // The main menu has nothing behind it, so Back stays put, including after a reload.
  await pressSystemBack(page);
  await page.reload();
  await expect(singlePlayer).toBeVisible();
  await pressSystemBack(page);
  await expect(singlePlayer).toBeVisible();
  expect(page.url()).toBe(url);
  await expect(page.locator('body')).not.toHaveAttribute('data-gamepad', 'true');
});

test('license notices can retry a failed load without leaving the game', async ({ page }) => {
  await page.route('**/third-party-notices.txt', (route) => route.fulfill({ status: 503, body: 'Unavailable' }));
  await page.goto('/?e2e=1');
  await openAbout(page);
  await page.getByRole('button', { name: 'Credits & licenses', exact: true }).click();
  await page.getByRole('button', { name: 'License notices', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Could not load license notices.');
  await expect(page.getByRole('article')).toHaveCount(0);
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  await retry.focus();
  await page.unroute('**/third-party-notices.txt');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('article', { name: 'Third-party license notices', exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'License notices', exact: true })).toBeFocused();
});

test('main-menu nav labels fit their columns at every width', async ({ page }) => {
  await page.goto('/?e2e=1');
  for (const width of [320, 390, 440, 488, 560, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    const { backgrounds, tight } = await page.getByRole('button', { name: 'Settings', exact: true }).evaluate((settings) => {
      const buttons = [...settings.parentElement!.children];
      return { backgrounds: buttons.map((button) => getComputedStyle(button).backgroundColor), tight: buttons.flatMap((button) => {
        const style = getComputedStyle(button);
        const room = button.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const range = document.createRange();
        range.selectNodeContents(button);
        const text = Math.max(...[...range.getClientRects()].map((line) => line.width));
        // Spare room, because players' monospace fallbacks can be wider than the test browser's.
        return text * 1.05 > room ? [`${button.textContent}: ${Math.round(text)} of ${Math.round(room)}`] : [];
      }) };
    });
    expect(backgrounds, `${width}px backgrounds`).toEqual(Array(3).fill('rgba(18, 8, 48, 0.3)'));
    expect(tight, `${width}px`).toEqual([]);
  }
});

for (const viewport of [{ width: 320, height: 640 }, { width: 390, height: 844 }, { width: 1440, height: 900 }]) {
  test(`title Beta stamp fits beneath the logo at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/?e2e=1');
    const title = page.getByRole('heading', { name: 'Neonfall', exact: true });
    const beta = page.getByText('Beta', { exact: true });
    const connection = page.getByRole('group', { name: 'Connection mode' });
    const mainPageDetails = [page.locator('[data-about-entry]')];
    await expect(title).toBeInViewport();
    await expect(beta).toBeInViewport();
    for (const detail of mainPageDetails) await expect(detail).toBeVisible();
    for (const moved of [page.getByText('drag to move'), page.getByText('arrows to move'), page.getByText(/^build /),
      page.getByRole('button', { name: 'Terms & legal notice', exact: true }),
      page.getByRole('button', { name: 'Privacy & data', exact: true })]) await expect(moved).toHaveCount(0);
    const titleBounds = (await title.boundingBox())!;
    const betaBounds = (await beta.boundingBox())!;
    const connectionBounds = (await connection.boundingBox())!;
    expect(titleBounds.y).toBe(24);
    expect(betaBounds.y).toBeGreaterThanOrEqual(titleBounds.y + titleBounds.height);
    expect(betaBounds.x).toBeGreaterThan(titleBounds.x + titleBounds.width / 2);
    expect(betaBounds.x + betaBounds.width).toBeLessThanOrEqual(titleBounds.x + titleBounds.width);
    expect(betaBounds.y + betaBounds.height).toBeLessThan(connectionBounds.y);
    expect(await beta.evaluate((element) => (element as HTMLElement).tabIndex)).toBe(-1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    const daily = page.getByRole('button', { name: 'Daily Challenge', exact: true });
    const singlePlayer = page.getByRole('button', { name: /^Single Player/ });
    await expect(daily).toHaveCount(1);
    await expect(daily).toBeInViewport();
    await expect(daily).toBeDisabled();
    const dailyBounds = (await daily.boundingBox())!;
    expect(dailyBounds.y + dailyBounds.height).toBeLessThanOrEqual((await singlePlayer.boundingBox())!.y);
    await page.screenshot({ path: testInfo.outputPath(`title-beta-${viewport.width}.png`) });
    for (const [entry, submenu] of [[/^Single Player/, 'solo'], [/^Multiplayer/, 'multiplayer']] as const) {
      await page.getByRole('button', { name: entry }).click();
      expect((await title.boundingBox())!.y).toBe(24);
      await expect(daily).toHaveCount(0);
      await expect(beta).toBeInViewport();
      await expect(page.getByRole('banner').getByText('Beta', { exact: true })).toHaveCount(1);
      const heading = page.getByRole('heading', { name: submenu === 'solo' ? 'Single Player' : 'Multiplayer', exact: true, level: 2 });
      await expect(heading).toBeInViewport();
      const submenuBeta = (await beta.boundingBox())!;
      expect(submenuBeta).toEqual(betaBounds);
      expect(submenuBeta.y + submenuBeta.height).toBeLessThan((await heading.boundingBox())!.y);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
      for (const detail of mainPageDetails) await expect(detail).toHaveCount(0);
      if (submenu === 'solo') {
        expect(await page.locator('button[data-solo-mode]').evaluateAll((buttons) =>
          buttons.map((button) => button.getAttribute('data-solo-mode')),
        )).toEqual(['marathon', 'sprint', 'ultra', 'blitz', 'cosmic', 'architect', 'chill']);
        await expect(page.locator('[data-leaderboard="unranked"]')).toHaveCount(7);
        const marathon = page.locator('button[aria-describedby="solo-marathon-eligibility"]');
        await expect(marathon).toHaveAccessibleDescription('Unranked: Online mode is required before starting.');
        const icons = await page.locator('[data-leaderboard]').evaluateAll((elements) => elements.map((element) => {
          const bounds = element.getBoundingClientRect();
          return { width: bounds.width, height: bounds.height, focusable: (element as HTMLElement).tabIndex };
        }));
        expect(icons).toEqual(Array.from({ length: 7 }, () => ({ width: 18, height: 18, focusable: -1 })));
        await marathon.hover();
        const tooltip = page.locator('#solo-marathon-eligibility');
        await expect(tooltip).toBeVisible();
        const tooltipBounds = (await tooltip.boundingBox())!;
        expect(tooltipBounds.x).toBeGreaterThanOrEqual(0);
        expect(tooltipBounds.x + tooltipBounds.width).toBeLessThanOrEqual(viewport.width);
        await page.mouse.move(0, 0);
      }
      await page.screenshot({ path: testInfo.outputPath(`title-${submenu}-${viewport.width}.png`) });
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(beta).toBeInViewport();
      for (const detail of mainPageDetails) await expect(detail).toBeVisible();
    }
  });

  test(`the separate legal page fits and returns to its About entry at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.goto('/?e2e=1');
    const initialUrl = page.url();
    const initialPages = page.context().pages().length;
    const about = page.locator('[data-about-entry]');
    const entry = page.getByRole('button', { name: 'Terms & legal notice', exact: true });
    const title = page.getByRole('heading', { name: 'Terms & legal notice', exact: true });
    const disclaimer = page.getByText('Neonfall was developed with the assistance of AI.', { exact: true });
    await expect(entry).toHaveCount(0);
    await expect(disclaimer).toHaveCount(0);
    await openAbout(page);
    await expect(entry).toBeVisible();
    await expect(disclaimer).toBeVisible();
    const noteBounds = (await disclaimer.boundingBox())!;
    const entryBounds = (await page.getByRole('button', { name: 'Credits & licenses', exact: true }).boundingBox())!;
    const backBounds = (await page.getByRole('button', { name: 'Back', exact: true }).boundingBox())!;
    expect(noteBounds.y).toBeGreaterThanOrEqual(entryBounds.y + entryBounds.height);
    expect(noteBounds.y + noteBounds.height).toBeLessThanOrEqual(backBounds.y);
    expect(noteBounds.x).toBeGreaterThanOrEqual(0);
    expect(noteBounds.x + noteBounds.width).toBeLessThanOrEqual(viewport.width);
    const storage = await page.evaluate(() => Object.keys(localStorage).sort().map((key) => [key, localStorage.getItem(key)]));
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await expect(page.getByRole('article')).toHaveCount(0);
    await expect(page.getByText('A free hobby project, provided "as is" where permitted by law.', { exact: true })).toHaveCount(0);
    const credits = page.getByRole('button', { name: 'Credits & licenses', exact: true });
    const serverStatus = page.getByRole('button', { name: 'Server status', exact: true });
    const privacy = page.getByRole('button', { name: 'Privacy & data', exact: true });
    await expect(page.getByText(/^build /)).toHaveCount(0);
    let previousBottom = -Infinity;
    for (const control of [serverStatus, entry, privacy, credits]) {
      const bounds = (await control.boundingBox())!;
      expect(bounds.y).toBeGreaterThanOrEqual(previousBottom);
      previousBottom = bounds.y + bounds.height;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
      expect(bounds.height).toBeGreaterThanOrEqual(44);
      expect(await control.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getClientRects().length;
      })).toBe(1);
    }
    await expect(entry).toHaveAttribute('lang', 'en');
    await expect(privacy).toHaveAttribute('lang', 'en');
    await page.screenshot({ path: testInfo.outputPath(`legal-about-${viewport.width}.png`) });
    await entry.focus();
    await page.keyboard.press('Enter');
    await expect(title).toBeFocused();
    await expect(disclaimer).toHaveCount(0);
    await expect(title).toBeInViewport();
    await expect(page.getByRole('button', { name: /^Single Player/ })).toHaveCount(0);
    await expect(credits).toHaveCount(0);
    await expect(page.getByRole('article')).toHaveCount(2);
    await expect(page.locator('time')).toHaveAttribute('datetime', '2026-10-05');
    await page.screenshot({ path: testInfo.outputPath(`legal-page-${viewport.width}.png`) });
    for (const [documentTitle, headings, requiredText] of [
      ['Terms & conditions', ['Using Neonfall', 'Fair and lawful use', 'Availability and records', 'No warranties', 'Limits of liability', 'Your legal rights'], 'Nothing in these terms excludes or limits rights'],
      ['Legal notice', ['Independent hobby project', 'Third-party material', 'Third-party services', 'Play responsibly'], 'What Neonfall itself stores is described in Privacy & data.'],
    ] as const) {
      const article = page.getByRole('article', { name: documentTitle, exact: true });
      await expect(article).toBeVisible();
      await expect(article.getByRole('heading', { level: 3 })).toHaveText([...headings]);
      await expect(article).toContainText(requiredText);
      const layout = await article.evaluate((element) => ({
        fontSize: Number.parseFloat(getComputedStyle(element).fontSize),
        lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
        selectable: getComputedStyle(element).userSelect,
        overflow: [...element.querySelectorAll('h3, p')].filter((child) => {
          const bounds = child.getBoundingClientRect();
          return bounds.left < 0 || bounds.right > innerWidth || child.scrollWidth > child.clientWidth;
        }).map((child) => child.textContent),
      }));
      expect(layout.fontSize).toBeGreaterThanOrEqual(15);
      expect(layout.lineHeight).toBeGreaterThanOrEqual(layout.fontSize * 1.6);
      expect(layout.selectable).toBe('text');
      expect(layout.overflow).toEqual([]);
      await article.getByRole('heading', { level: 2 }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`legal-${documentTitle.startsWith('Terms') ? 'terms' : 'notice'}-${viewport.width}.png`) });
      await article.getByRole('heading').last().scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`legal-end-${documentTitle.startsWith('Terms') ? 'terms' : 'notice'}-${viewport.width}.png`) });
    }
    expect(page.context().pages()).toHaveLength(initialPages);
    await expect(page).toHaveURL(initialUrl);
    expect(await page.evaluate(() => Object.keys(localStorage).sort().map((key) => [key, localStorage.getItem(key)]))).toEqual(storage);
    await page.keyboard.press('Escape');
    await expect(entry).toBeFocused();
    await expect(entry).toBeInViewport();
    await expect(page.getByRole('article')).toHaveCount(0);
    await page.keyboard.press('Enter');
    await expect(title).toBeFocused();
    const back = await expectMenuBack(page);
    await back.scrollIntoViewIfNeeded();
    await expect(back).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`legal-back-${viewport.width}.png`) });
    await back.click();
    await expect(entry).toBeFocused();
    await expect(entry).toBeInViewport();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(about).toBeFocused();
    await expect(entry).toHaveCount(0);
    await page.getByRole('button', { name: /^Single Player/ }).click();
    await expect(about).toHaveCount(0);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(about).toBeVisible();
    await expect(page.getByRole('article')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
  });

  test(`the privacy page fits and returns to its About entry at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.goto('/?e2e=1');
    const initialUrl = page.url();
    const entry = page.getByRole('button', { name: 'Privacy & data', exact: true });
    const title = page.getByRole('heading', { name: 'Privacy & data', exact: true });
    await openAbout(page);
    await expect(entry).toBeVisible();
    await expect(entry).toHaveAttribute('lang', 'en');
    const storage = await page.evaluate(() => Object.keys(localStorage).sort().map((key) => [key, localStorage.getItem(key)]));
    await entry.focus();
    await page.keyboard.press('Enter');
    await expect(title).toBeFocused();
    await expect(title).toBeInViewport();
    await expect(title.locator('..')).toHaveAttribute('lang', 'en');
    await expect(page.getByText('What Neonfall keeps, where, and for how long.', { exact: true })).toBeVisible();
    await expect(page.locator('time')).toHaveAttribute('datetime', '2026-10-16');
    await expect(page.getByRole('article')).toHaveCount(2);
    for (const [documentTitle, headings, requiredText] of [
      ['On your device', ['What is stored', 'Offline and guest play', 'Clearing it'], 'Settings > Data > Reset local stats clears your local records.'],
      ['Online', ['Signing in', 'Online rooms', 'Scores, replays and achievements', 'Public online activity', 'Server logs', 'Service providers', 'Deleting your account'], 'copies downloaded by others cannot be recalled.'],
    ] as const) {
      const article = page.getByRole('article', { name: documentTitle, exact: true });
      await expect(article.getByRole('heading', { level: 3 })).toHaveText([...headings]);
      await expect(article).toContainText(requiredText);
      const overflow = await article.locator('h2, h3, p').evaluateAll((elements) => elements.filter((element) => {
        const bounds = element.getBoundingClientRect();
        return bounds.left < 0 || bounds.right > innerWidth || element.scrollWidth > element.clientWidth;
      }).map((element) => element.textContent));
      expect(overflow).toEqual([]);
      await article.getByRole('heading').last().scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`privacy-${documentTitle === 'Online' ? 'online' : 'device'}-${viewport.width}.png`) });
    }
    await expect(page.getByRole('article', { name: 'Online', exact: true })).toContainText('the address itself is not stored');
    const back = await expectMenuBack(page);
    await back.click();
    await expect(entry).toBeFocused();
    await expect(page.getByRole('article')).toHaveCount(0);
    await entry.click();
    await expect(title).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(entry).toBeFocused();
    await expect(page).toHaveURL(initialUrl);
    expect(await page.evaluate(() => Object.keys(localStorage).sort().map((key) => [key, localStorage.getItem(key)]))).toEqual(storage);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
  });

  test(`graphics shows what automatic tuning learned until reset at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('neonfall.v1', JSON.stringify({ learnedEffects: { quality: 0.5, clean: 1 } }));
    });
    await page.goto('/?e2e=1');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await openSettingsSection(page, 'graphics');
    const tuning = page.locator('[data-auto-tuning]');
    await tuning.scrollIntoViewIfNeeded();
    await expect(tuning.locator('dd')).toHaveText(['50%', '75%', '1 / 2']);
    await expect(tuning.getByRole('button')).toHaveCount(0);
    const box = (await tuning.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    for (const row of await tuning.locator('dt').all()) {
      expect(await row.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    }
    await tuning.screenshot({ path: testInfo.outputPath(`auto-tuning-${viewport.width}.png`) });
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.getByRole('button', { name: 'Reset to defaults', exact: true }).click();
    await openSettingsSection(page, 'graphics');
    await expect(tuning.locator('dd')).toHaveText(['100%', '100%', '-']);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}'))).not.toHaveProperty('learnedEffects');
  });

  test(`settings open on concept sections that return to their entry at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.goto('/?e2e=1');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const entries = page.locator('[data-settings-section]');
    await expect(entries).toHaveText(['General', 'Gameplay', 'Controls', 'Audio', 'Graphics', 'Data']);
    for (const entry of await entries.all()) {
      const box = (await entry.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(await entry.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    }
    await expect(page.getByRole('button', { name: 'Reset to defaults', exact: true })).toBeVisible();
    await expectMenuBack(page, 'Done');
    await page.screenshot({ path: testInfo.outputPath(`settings-index-${viewport.width}.png`) });
    const sections = [
      ['general', 'General', page.getByRole('combobox', { name: 'Language', exact: true })],
      ['gameplay', 'Gameplay', page.getByRole('group', { name: 'Rotation mode', exact: true })],
      ['controls', 'Controls', page.getByRole('button', { name: 'Reset all layouts', exact: true })],
      ['audio', 'Audio', page.getByRole('group', { name: 'Music version', exact: true })],
      ['graphics', 'Graphics', page.getByText('Well effects', { exact: true })],
      ['data', 'Data', page.getByRole('button', { name: 'Reset local stats', exact: true })],
    ] as const;
    for (const [section, heading, control] of sections) {
      await openSettingsSection(page, section);
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
      await expect(control).toBeVisible();
      await expect(page.getByRole('button', { name: 'Reset to defaults', exact: true })).toHaveCount(0);
      await expectMenuBack(page, 'Back');
      if (section === 'graphics') {
        for (const label of ['Background animation', 'Background collisions', 'Well effects', 'Streak effects', 'Leaderboard race', 'Reduce motion']) {
          const group = page.locator('section').filter({ has: page.getByText(label, { exact: true }) });
          for (const option of await group.getByRole('button').all()) {
            const box = (await option.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(0);
            expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
          }
          const initial = label === 'Reduce motion' ? 'System' : 'On';
          await expect(group.getByRole('button', { name: initial, exact: true })).toHaveAttribute('aria-pressed', 'true');
        }
        await page.screenshot({ path: testInfo.outputPath(`settings-graphics-${viewport.width}.png`) });
      }
      if (section === 'controls') {
        // Tactics' extra controls are shown read-only beside the rebindable moves.
        const fixed = page.locator('[data-tactics-controls]');
        await fixed.scrollIntoViewIfNeeded();
        await expect(fixed.getByText('Tactics controls', { exact: true })).toBeVisible();
        await expect(fixed.locator('[data-tactics-control="action"]')).toContainText('Build, Blow or Burn');
        await expect(fixed.locator('[data-tactics-control="action"] [data-fixed-key]')).toHaveText('B');
        await expect(fixed.locator('[data-tactics-control="action"] [data-fixed-pad]')).toHaveText('RT');
        await expect(fixed.locator('[data-tactics-control="market"] [data-fixed-key]')).toHaveText('1 / 2');
        await expect(fixed.locator('[data-tactics-control="market"] [data-fixed-pad]')).toHaveText('LT');
        await expect(fixed.getByRole('button')).toHaveCount(0);
        for (const slot of await fixed.locator('[data-fixed-key], [data-fixed-pad]').all()) {
          const box = (await slot.boundingBox())!;
          expect(box.height).toBeGreaterThanOrEqual(44);
          expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
        }
        await page.screenshot({ path: testInfo.outputPath(`settings-tactics-controls-${viewport.width}.png`) });
      }
      if (section === 'gameplay') {
        const rotation = page.locator('section').filter({ has: page.getByText('Screen rotation', { exact: true }) });
        for (const option of await rotation.getByRole('button').all()) {
          const box = (await option.boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
        }
        await expect(rotation.getByRole('button', { name: 'On', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await rotation.getByRole('button', { name: 'Off', exact: true }).click();
        await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').settings?.allowRotation))
          .toBe(false);
        await rotation.getByRole('button', { name: 'On', exact: true }).click();
        await expect(rotation.getByRole('button', { name: 'On', exact: true })).toHaveAttribute('aria-pressed', 'true');
      }
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(page.locator(`[data-settings-section="${section}"]`)).toBeFocused();
    }
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(page.getByRole('group', { name: 'Connection mode' })).toBeVisible();
    await expect(page.locator('[data-settings-section]')).toHaveCount(0);
  });

  test(`menu Back uses a consistent wide footer at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.goto('/?e2e=1');
    const back = page.getByRole('button', { name: 'Back', exact: true });
    let appearance: string[] | undefined;
    const checkBack = async (label = 'Back') => {
      await page.mouse.move(0, 0);
      const control = await expectMenuBack(page, label);
      const current = await control.evaluate((element) => {
        const style = getComputedStyle(element);
        return [style.color, style.backgroundColor, style.border, style.borderRadius, element.querySelector('svg')!.outerHTML];
      });
      if (appearance) expect(current).toEqual(appearance);
      else appearance = current;
      return control;
    };
    await expect(back).toHaveCount(0);
    for (const entry of [/^Single Player/, /^Multiplayer/]) {
      await page.getByRole('button', { name: entry }).click();
      await checkBack();
      await back.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('button', { name: /^Single Player/ })).toBeVisible();
      await expect(back).toHaveCount(0);
    }
    await page.getByRole('button', { name: /^Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Local/ }).click();
    await expect(page.getByRole('heading', { name: 'Local Play', exact: true })).toBeInViewport();
    await checkBack();
    await page.getByRole('button', { name: 'Start', exact: true }).scrollIntoViewIfNeeded();
    await checkBack();
    await page.screenshot({ path: testInfo.outputPath(`local-back-${viewport.width}.png`) });
    await back.click();
    // Back climbs one level: Local Play returns to the Multiplayer menu first.
    await expect(page.getByRole('button', { name: /^Local/ })).toBeVisible();
    await back.click();
    await expect(page.getByRole('button', { name: /^Single Player/ })).toBeVisible();
    for (const [entry, label] of [['Settings', 'Done'], ['How to play', 'Back'], ['About', 'Back']]) {
      await page.getByRole('button', { name: entry, exact: true }).click();
      const control = await checkBack(label);
      // How to play and Settings open on entry lists rather than sections.
      await page.locator('section, [data-help-topic], [data-settings-section], [data-server-status-entry]').last().scrollIntoViewIfNeeded();
      await checkBack(label);
      await page.screenshot({ path: testInfo.outputPath(`${entry.split(' ')[0].toLowerCase()}-back-${viewport.width}.png`) });
      await control.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('button', { name: /^Single Player/ })).toBeVisible();
    }
    await openAbout(page);
    for (const entry of ['Credits & licenses', 'Terms & legal notice', 'Privacy & data']) {
      await page.getByRole('button', { name: entry, exact: true }).click();
      await page.locator('section, article').last().scrollIntoViewIfNeeded();
      const control = await checkBack();
      await page.screenshot({ path: testInfo.outputPath(`${entry.split(' ')[0].toLowerCase()}-back-${viewport.width}.png`) });
      await control.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('button', { name: entry, exact: true })).toBeFocused();
    }
  });

  test(`credits fit the ${viewport.width}px viewport`, async ({ page }, testInfo) => {
    const expectContained = async () => {
      const overflow = await page.locator('h1, h2, li, a, button').evaluateAll((elements) => elements
        .filter((element) => {
          const bounds = element.getBoundingClientRect();
          return bounds.left < -1 || bounds.right > innerWidth + 1;
        }).map((element) => element.textContent));
      expect(overflow).toEqual([]);
    };
    await page.setViewportSize(viewport);
    await page.goto('/?e2e=1');
    const about = page.locator('[data-about-entry]');
    await about.scrollIntoViewIfNeeded();
    await expect(about).toBeInViewport();
    const placement = await about.evaluate((element) => ({
      last: element.parentElement === element.parentElement?.parentElement?.lastElementChild,
      top: element.getBoundingClientRect().top,
      navBottom: [...window.document.querySelectorAll('button')].find((button) => button.textContent === 'Settings')
        ?.parentElement?.getBoundingClientRect().bottom ?? Infinity,
    }));
    expect(placement.last).toBe(true);
    expect(placement.top).toBeGreaterThanOrEqual(placement.navBottom);
    await page.screenshot({ path: testInfo.outputPath(`main-${viewport.width}.png`) });
    await expectContained();
    const smallButtons = async () => page.getByRole('button').evaluateAll((elements) => elements
      .filter((element) => element.getBoundingClientRect().height < 44)
      .map((element) => element.textContent));
    expect(await smallButtons()).toEqual([]);
    await openAbout(page);
    const entry = page.getByRole('button', { name: 'Credits & licenses', exact: true });
    await expect(entry).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`about-${viewport.width}.png`) });
    await expectContained();
    expect(await smallButtons()).toEqual([]);
    await entry.click();
    await expect(page.getByRole('heading', { name: 'Credits & licenses', exact: true })).toBeInViewport();
    const back = page.getByRole('button', { name: 'Back', exact: true });
    await expect(back).toHaveCount(1);
    await expect(back).toHaveAttribute('title', 'Back');
    await page.screenshot({ path: testInfo.outputPath(`credits-${viewport.width}.png`) });
    await expectContained();
    const multilineNames = await page.getByRole('listitem').evaluateAll((elements) => elements
      .filter((element) => {
        const range = window.document.createRange();
        range.selectNodeContents(element);
        return range.getClientRects().length !== 1;
      }).map((element) => element.textContent));
    expect(multilineNames).toEqual([]);
    const recordings = page.getByRole('heading', { name: 'Pixabay Content License', exact: true });
    await recordings.scrollIntoViewIfNeeded();
    await expectMenuBack(page);
    await page.screenshot({ path: testInfo.outputPath(`recordings-${viewport.width}.png`) });
    await page.getByRole('button', { name: 'License notices', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'License notices', exact: true })).toBeInViewport();
    const document = page.getByRole('article', { name: 'Third-party license notices', exact: true });
    await expect(document).toBeVisible();
    await expectContained();
    const text = document.locator(':scope > div').first();
    const typography = await text.evaluate((element) => ({
      fontSize: Number.parseFloat(getComputedStyle(element).fontSize),
      lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
      selectable: getComputedStyle(element).userSelect,
    }));
    expect(typography.fontSize).toBeGreaterThanOrEqual(15);
    expect(typography.lineHeight).toBeGreaterThanOrEqual(typography.fontSize * 1.6);
    expect(typography.selectable).toBe('text');
    expect(await document.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await page.evaluate(() => window.document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`notices-${viewport.width}.png`) });
    await page.getByRole('heading', { name: 'Country music arrangement and instrument samples', exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`country-notices-${viewport.width}.png`) });
    await expectMenuBack(page, 'Back', 'top');
    await back.click();
    await expect(page.getByRole('button', { name: 'License notices', exact: true })).toBeFocused();
    await back.click();
    await expect(entry).toBeFocused();
    await expect(entry).toBeInViewport();
    await back.click();
    await expect(about).toBeFocused();
    await expect(about).toBeInViewport();
  });
}
