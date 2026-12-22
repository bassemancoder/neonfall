import { expect, type APIResponse, type Page, type Response } from '@playwright/test';
import { test } from './fixtures';
import { isLeaderboardReplay, leaderboardMatchMode, leaderboardMatchReplay, leaderboardSupportsMode, LEADERBOARD_SCOPES, publicReplayVersionFor, RANKED_GAME_MODE_IDS, SCORE_MAX_ATTEMPTS, scoreRulesVersionFor, type ControlType, type LeaderboardPage } from '@neonfall/core/net';
import { Match, playMatchReplay } from '@neonfall/core/game';
import {
  BACKEND_URL, chooseLanguage, climbToMainMenu, dropPiece, enableOnline, expectCanvasPixels, expectMenuBack, finishLocalPlayer, finishMatch,
  leaderboardWinnerReplay, mockDailyWinnerReplay, mockLeaderboardWinnerReplay, nextSettledScoreUpload, openApp, presetOnline, readMatch,
  resumeMatch, startLocalCoop, startLocalVersus, startSolo, waitForPiece, waitForTick,
} from './harness';
import { accountHeaders, signIn } from './authHarness';

test.beforeEach(async ({ page }) => { await presetOnline(page, 'ABCDEFGHIJ'); });

for (const labels of [
  { language: 'fr', done: 'Terminé', board: 'Classement', scope: 'Type de partie', input: 'Commande', watch: 'Voir le replay n°1 de ABCDEFGHIJKLMNOPQRST', seek: 'Position du replay', back: 'Retour', finished: 'Replay terminé', keyboard: 'Clavier', daily: 'Défi du jour' },
  { language: 'ja', done: '完了', board: 'ランキング', scope: '対戦形式', input: '入力', watch: '1位のABCDEFGHIJKLMNOPQRSTのリプレイを見る', seek: 'リプレイ位置', back: '戻る', finished: 'リプレイ終了', keyboard: 'キーボード', daily: 'デイリーチャレンジ' },
  { language: 'ru', done: 'Готово', board: 'Таблица рекордов', scope: 'Тип матча', input: 'Ввод', watch: 'Смотреть повтор №1: ABCDEFGHIJKLMNOPQRST', seek: 'Позиция повтора', back: 'Назад', finished: 'Повтор завершён', keyboard: 'Клавиатура', daily: 'Испытание дня' },
]) {
  for (const viewport of [{ width: 320, height: 740 }, { width: 390, height: 844 }, { width: 1440, height: 900 }, { width: 844, height: 390 }]) {
    test(`localized standings and replay ${labels.language} at ${viewport.width}x${viewport.height}`, { tag: '@real-countdown' }, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      const ordinary = await mockLeaderboardWinnerReplay(page, 'marathon', 'coopStandard');
      const daily = await mockDailyWinnerReplay(page, 'ultra', 'today');
      daily.entry.controlType = 'keyboard';
      const uploads: string[] = [];
      let reads = 0;
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() === 'POST' && path.includes('/scores')) uploads.push(path);
        if (path.endsWith('/leaderboard')) reads++;
      });
      await page.goto('/?e2e=1');
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await chooseLanguage(page, labels.language);
      await page.getByRole('button', { name: labels.done, exact: true }).click();
      await page.getByRole('button', { name: labels.board, exact: true }).click();
      const scope = page.getByRole('combobox', { name: labels.scope, exact: true });
      await scope.selectOption('coopStandard');
      await expect(page.getByRole('table')).toBeVisible();
      const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
      const input = page.getByRole('combobox', { name: labels.input, exact: true });
      const before = reads;
      await input.selectOption('keyboard');
      await expect(page.getByRole('row')).toHaveCount(3);
      expect(reads).toBe(before);
      const fit = async () => {
        expect(await page.locator('table th, table td, button:visible').evaluateAll((elements) => elements.filter((element) => element.scrollWidth > element.clientWidth + 1).map((element) => element.textContent))).toEqual([]);
        expect(await page.locator('[data-pad-scroll]').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        expect(await page.locator('[data-score-input] > span').evaluateAll((labels) => labels.every((label) => label.getBoundingClientRect().height <= Number.parseFloat(getComputedStyle(label).lineHeight) + 1))).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      };
      await fit();
      await expect(page.getByRole('table').getByText(labels.keyboard, { exact: true }).first()).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`standings-${labels.language}-${viewport.width}.png`) });
      await page.getByRole('button', { name: labels.watch, exact: true }).click();
      const timeline = page.getByRole('slider', { name: labels.seek, exact: true });
      await expect(timeline).toBeEnabled();
      await timeline.press('End');
      await expect(page.getByText(labels.finished, { exact: true })).toBeVisible();
      expect((await readMatch(page))?.tick).toBe(ordinary.totalTicks);
      await expectCanvasPixels(page);
      await page.screenshot({ path: testInfo.outputPath(`replay-${labels.language}-${viewport.width}.png`) });
      await page.getByRole('button', { name: labels.back, exact: true }).click();
      await expect(scope).toHaveValue('coopStandard');
      await expect(input).toHaveValue('keyboard');
      await expect(page.getByRole('button', { name: labels.watch, exact: true })).toBeFocused();
      await scope.selectOption('dailyToday');
      await expect(page.getByRole('combobox')).toHaveCount(2);
      await page.getByRole('group').filter({ has: page.getByRole('button', { name: /^Ultra|^ウルトラ|^Ультра/ }) }).getByRole('button', { name: /^Ultra|^ウルトラ|^Ультра/ }).click();
      await expect(page.getByRole('table')).toBeVisible();
      await fit();
      await expect(page.locator('time')).toHaveText(daily.challenge.date);
      await page.getByRole('button', { name: labels.watch, exact: true }).click();
      await expect(timeline).toBeEnabled();
      await timeline.press('End');
      await expect(page.getByText(labels.finished, { exact: true })).toBeVisible();
      expect((await readMatch(page))?.tick).toBe(daily.totalTicks);
      await page.getByRole('button', { name: labels.back, exact: true }).click();
      await expect(scope).toHaveValue('dailyToday');
      await expect(input).toHaveValue('keyboard');
      await page.getByRole('button', { name: labels.back, exact: true }).click();
      await page.getByRole('button', { name: labels.daily, exact: true }).click();
      await expect(page.getByRole('heading', { name: labels.daily, exact: true })).toBeVisible();
      expect(await page.getByRole('button').evaluateAll((buttons) => buttons.filter((button) => button.scrollWidth > button.clientWidth + 1).map((button) => button.textContent))).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath(`daily-${labels.language}-${viewport.width}.png`) });
      expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
      expect(uploads).toEqual([]);
    });
  }
}

const PAGE: LeaderboardPage = {
  gameMode: 'marathon',
  scope: 'solo',
  entries: [
    {
      rank: 1,
      isMine: false,
      name: 'Kasparov',
      controlType: 'keyboard',
      blockGeometry: 'planar',
      source: 'local',
      playerCount: 1,
      country: 'RU',
      score: 128_400,
      lines: 96,
      level: 10,
      elapsedTicks: 42_000,
      piecesPlaced: 240,
      createdAt: 1,
    },
    {
      rank: 2,
      isMine: true,
      name: 'Hedy',
      controlType: 'touch',
      blockGeometry: 'planar',
      source: 'online',
      playerCount: 1,
      country: 'AT',
      score: 64_200,
      lines: 55,
      level: 6,
      elapsedTicks: 30_000,
      piecesPlaced: 150,
      createdAt: 2,
    },
  ],
};

/**
 * Matched on the path alone. A `**\/leaderboard*` glob also catches Vite's request for
 * the client module of the same name, which stops the app booting at all.
 */
const BOARD_API = (url: URL) => ['/leaderboard', '/account/leaderboard'].includes(url.pathname);
const SCORES_API = (url: URL) => url.pathname === '/account/scores';
const MODE_TABS = [
  ['marathon', 'Marathon'], ['sprint', 'Sprint 40'], ['ultra', 'Ultra 2:00'], ['blitz', 'Blitz 1:00'],
  ['cosmic', 'Cosmic'], ['architect', 'Architect'],
] as const;

const SCOPE_TABS = { solo: 'Single player', coopStandard: 'Co-op', coopWide: 'Co-op Wide', versus: 'Versus',
  war: 'Versus War', powers: 'Versus War: Powers', teamWar: 'Team War 2v2' } as const;

async function serveBoard(page: Page, body: unknown = PAGE) {
  await page.route(BOARD_API, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    }),
  );
}

/** Sprint tops out fastest, which is the quickest route to a results card. */
async function playUntilOver(page: Page) {
  await startSolo(page, 'Sprint');
  await finishMatch(page);
}

async function expectBoardFits(page: Page): Promise<void> {
  const table = page.getByRole('table');
  await expect(table).toBeVisible();
  await expect(page.getByRole('button', { name: 'Daily Challenge', exact: true })).toHaveCount(0);
  const panel = page.locator('[data-pad-scroll]');
  expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    'the leaderboard panel must not need horizontal scrolling').toBe(true);
  expect(await table.locator('th, td').evaluateAll((cells) =>
    cells.every((cell) => cell.scrollWidth <= cell.clientWidth + 1),
  ), 'headers and cell contents must fit without clipping').toBe(true);
  const bounds = (await panel.boundingBox())!;
  const lines = (await page.getByRole('columnheader', { name: 'Lines', exact: true }).boundingBox())!;
  expect(lines.x + lines.width).toBeLessThanOrEqual(bounds.x + bounds.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const viewport = page.viewportSize()!;
  await expect(page.getByRole('combobox')).toHaveCount(3);
  const modes = page.getByRole('group', { name: 'Mode', exact: true });
  await expect(modes.getByRole('button'))
    .toHaveText(MODE_TABS.map(([, label]) => label));
  await expect(page.getByRole('combobox', { name: 'Match type', exact: true }).locator('option'))
    .toHaveText([...Object.values(SCOPE_TABS), 'Daily Today', 'Daily Yesterday']);
  await expect(page.getByRole('combobox', { name: 'Geometry', exact: true }).locator('option'))
    .toHaveText(['All', '2D', 'Projected 3D']);
  await expect(page.getByRole('combobox', { name: 'Source', exact: true })).toHaveCount(0);
  await expect(page.locator('optgroup')).toHaveCount(0);
  let previousMode: { x: number; y: number; width: number; height: number } | null = null;
  for (const [index, [, label]] of MODE_TABS.entries()) {
    const button = modes.getByRole('button', { name: label, exact: true });
    await expect(button).toBeVisible();
    expect(await button.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    const box = (await button.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    if (previousMode) {
      if (index % (viewport.width >= 600 ? 6 : 3) === 0) {
        expect(box.y).toBeGreaterThanOrEqual(previousMode.y + previousMode.height);
      } else {
        expect(box.y).toBeCloseTo(previousMode.y, 1);
        expect(box.x).toBeGreaterThanOrEqual(previousMode.x + previousMode.width);
      }
    }
    previousMode = box;
  }
  const tabs: Array<{ x: number; y: number; width: number; height: number }> = [];
  for (const label of ['Match type', 'Input', 'Geometry']) {
    const tab = page.getByRole('combobox', { name: label, exact: true });
    await expect(tab).toBeVisible();
    expect(await tab.evaluate((element) => {
      const select = element as HTMLSelectElement;
      const style = getComputedStyle(select);
      const context = document.createElement('canvas').getContext('2d')!;
      context.font = style.font;
      const available = select.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
      return [...select.options].every((option) => context.measureText(option.text).width <= available);
    }), `${label} must fit every option label`).toBe(true);
    const box = (await tab.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
    const previous = tabs.at(-1);
    if (previous && (viewport.width >= 600 || label === 'Geometry')) {
      expect(box.y).toBeCloseTo(previous.y, 1);
      expect(box.x).toBeGreaterThanOrEqual(previous.x + previous.width);
    } else if (previous) {
      expect(box.y).toBeGreaterThanOrEqual(previous.y + previous.height);
    }
    tabs.push(box);
  }
}

test.describe('the leaderboard', () => {
  for (const width of [320, 1440]) {
    test(`Daily choices preserve ordinary filters and discard superseded ordinary reads at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const recording = await mockDailyWinnerReplay(page, 'ultra', 'today');
      let release: () => void = () => {};
      const pending = new Promise<void>((resolve) => { release = resolve; });
      let reads = 0;
      let delivered = 0;
      await page.route(BOARD_API, async (route) => {
        reads++;
        const url = new URL(route.request().url());
        await pending;
        await route.fulfill({ json: { ...PAGE, gameMode: url.searchParams.get('mode'), scope: url.searchParams.get('scope') } }).catch(() => {});
        delivered++;
      });
      try {
        await openApp(page);
        const requested = page.waitForRequest((request) => BOARD_API(new URL(request.url())));
        await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
        await requested;
        const matchType = page.getByRole('combobox', { name: 'Match type', exact: true });
        const input = page.getByRole('combobox', { name: 'Input', exact: true });
        const geometry = page.getByRole('combobox', { name: 'Geometry', exact: true });
        await expect(matchType).toHaveValue('solo');
        await expect(matchType.locator('option')).toHaveText([...Object.values(SCOPE_TABS), 'Daily Today', 'Daily Yesterday']);
        await expect(page.getByRole('button', { name: 'Marathon', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await geometry.selectOption('planar');
        const sprintRequested = page.waitForRequest((request) => BOARD_API(new URL(request.url())) && new URL(request.url()).searchParams.get('mode') === 'sprint');
        await page.getByRole('button', { name: 'Sprint 40', exact: true }).click();
        await sprintRequested;
        const cosmicRequested = page.waitForRequest((request) => BOARD_API(new URL(request.url())) && new URL(request.url()).searchParams.get('mode') === 'cosmic');
        await page.getByRole('button', { name: 'Cosmic', exact: true }).click();
        await cosmicRequested;
        await matchType.selectOption('dailyToday');
        await expect(page.getByRole('button', { name: 'Ultra 2:00', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByRole('button', { name: 'Sprint 40', exact: true })).toBeDisabled();
        await expect(page.getByRole('button', { name: 'Blitz 1:00', exact: true })).toBeEnabled();
        await expect(page.getByRole('button', { name: 'Cosmic', exact: true })).toBeDisabled();
        await expect(page.getByRole('button', { name: 'Architect', exact: true })).toBeDisabled();
        await expect(geometry).toHaveCount(0);
        await expect(page.getByRole('combobox')).toHaveCount(2);
        await expect(page.getByRole('tablist')).toHaveCount(0);
        await expect(page.locator('time')).toHaveAttribute('datetime', recording.challenge.date);
        const watch = page.getByRole('button', { name: /^Watch #1 replay/ });
        await expect(watch).toBeEnabled();
        const obsoleteReads = reads;
        release();
        await expect.poll(() => delivered).toBe(obsoleteReads);
        await expect(matchType).toHaveValue('dailyToday');
        await expect(page.getByRole('cell', { name: `${recording.entry.name} Keyboard`, exact: true })).toBeVisible();
        await expect(page.getByText('Kasparov', { exact: true })).toHaveCount(0);
        await expect(page.locator('[data-score-source]')).toHaveCount(0);
        await matchType.selectOption('dailyYesterday');
        await expect(page.getByText('Closed', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Marathon', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Marathon', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByRole('button', { name: 'Sprint 40', exact: true })).toBeDisabled();
        await matchType.selectOption('solo');
        await expect(geometry).toHaveValue('planar');
        await input.selectOption('all');
        await expect(page.getByRole('cell', { name: 'Hedy Online Touch 2D', exact: true })).toBeVisible();
        await expectBoardFits(page);
        await page.getByRole('button', { name: 'Back', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Leaderboard', exact: true })).toBeFocused();
      } finally { release(); }
    });
  }

  for (const width of [320, 390, 439, 440, 1440]) {
    test(`input and geometry filters preserve shared ranks and fit at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      const entries: LeaderboardPage['entries'] = [
        { ...PAGE.entries[0], name: 'Hedy', isMine: true, replayId: '00000000-0000-4000-8000-000000000001' },
        PAGE.entries[1],
        { ...PAGE.entries[1], rank: 3, controlType: 'gamepad', blockGeometry: 'projected3d', score: 1000 },
        { ...PAGE.entries[0], rank: 4, name: 'Unattributed input', score: 500, controlType: 'unknown' },
      ];
      let reads = 0;
      const uploads: string[] = [];
      page.on('request', (request) => {
        if (BOARD_API(new URL(request.url()))) reads++;
        if (request.method() === 'POST') uploads.push(request.url());
      });
      await serveBoard(page, { ...PAGE, entries });
      await page.goto('/?e2e=1');
      await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
      const geometry = page.getByRole('combobox', { name: 'Geometry', exact: true });
      const input = page.getByRole('combobox', { name: 'Input', exact: true });
      await expect(page.getByRole('combobox', { name: 'Source', exact: true })).toHaveCount(0);
      await expect(page.locator('tbody tr')).toHaveCount(4);
      const ownRows = page.locator('tbody tr[class*="mine"]');
      await expect(ownRows.locator('td:first-child')).toHaveText(['1', '2', '3']);
      await expect(ownRows.getByText('Hedy', { exact: true })).toHaveCount(3);
      await expect(ownRows.locator('[data-score-input]')).toHaveText(['Keyboard', 'Touch', 'Controller']);
      await expect(page.getByRole('button', { name: 'Watch #1 replay by Hedy', exact: true })).toHaveCount(1);
      const initialReads = reads;
      await expectBoardFits(page);
      await expect(page.locator('[data-score-source="local"]')).toHaveCount(2);
      await expect(page.locator('[data-score-source="online"]')).toHaveCount(2);
      await expect(page.locator('[data-score-source="unknown"]')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`input-geometry-${width}.png`) });
      await geometry.selectOption('projected3d');
      await expect(page.locator('tbody tr td:first-child')).toHaveText(['3']);
      await expect(page.getByRole('button', { name: /^Watch #1/ })).toHaveCount(0);
      await input.selectOption('gamepad');
      await expect(page.locator('tbody tr td:first-child')).toHaveText(['3']);
      await expect(page.getByRole('cell', { name: 'Hedy Online Controller Projected 3D', exact: true })).toBeVisible();
      await expect(ownRows).toHaveCount(1);
      await input.selectOption('keyboard');
      await expect(page.getByRole('status')).toHaveText('No results match these filters.');
      await expect(page.getByRole('table')).toHaveCount(0);
      await geometry.selectOption('planar');
      await expect(page.locator('tbody tr td:first-child')).toHaveText(['1']);
      await expect(page.getByRole('button', { name: /^Watch #1/ })).toHaveCount(1);
      await input.selectOption('touch');
      await expect(page.locator('tbody tr td:first-child')).toHaveText(['2']);
      await expect(ownRows).toHaveCount(1);
      await expect(page.getByRole('button', { name: /^Watch #1/ })).toHaveCount(0);
      await input.selectOption('unknown');
      await expect(page.locator('tbody tr td:first-child')).toHaveText(['4']);
      await geometry.focus();
      await page.keyboard.press('Home');
      await expect(geometry).toHaveValue('all');
      await input.selectOption('all');
      await expect(page.locator('tbody tr')).toHaveCount(4);
      await expect(ownRows.locator('td:first-child')).toHaveText(['1', '2', '3']);
      await expect(page.getByRole('button', { name: 'Watch #1 replay by Hedy', exact: true })).toHaveCount(1);
      expect(reads).toBe(initialReads);
      expect(uploads).toEqual([]);
    });
  }

  test('ordinary replay errors, retry and changed-leader return never substitute another game', async ({ page }) => {
    const recording = await mockLeaderboardWinnerReplay(page, 'ultra', 'versus');
    recording.entry.source = 'online';
    let status = 404;
    await page.route((url) => url.pathname === '/leaderboard/replay', (route) => route.fulfill({ status,
      json: status === 200 ? recording : { error: 'unavailable' },
    }));
    await page.goto('/?e2e=1');
    await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
    await page.getByRole('button', { name: 'Ultra 2:00', exact: true }).click();
    const scope = page.getByRole('combobox', { name: 'Match type', exact: true });
    await scope.selectOption('versus');
    await page.getByRole('combobox', { name: 'Geometry', exact: true }).selectOption('planar');
    await page.getByRole('combobox', { name: 'Input', exact: true }).selectOption('keyboard');
    const watch = page.getByRole('button', { name: /^Watch #1 replay/ });
    for (const [code, message] of [[404, 'Replay unavailable.'], [409, 'The leader has changed.'], [503, 'The replay could not be loaded.']] as const) {
      status = code;
      await watch.click();
      await expect(page.getByText(message, { exact: true })).toBeVisible();
      await expect(page.locator('canvas:not([data-backdrop])')).toHaveCount(0);
      if (code === 503) {
        status = 200;
        await page.getByRole('button', { name: 'Retry', exact: true }).click();
        await waitForTick(page);
      }
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(watch).toBeFocused();
      await expect(page.getByRole('combobox', { name: 'Geometry', exact: true })).toHaveValue('planar');
      await expect(page.getByRole('combobox', { name: 'Input', exact: true })).toHaveValue('keyboard');
    }
    await watch.click();
    await waitForTick(page);
    await serveBoard(page, { gameMode: 'ultra', scope: 'versus', entries: [] });
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(scope).toBeFocused();
    await expect(watch).toHaveCount(0);
    await expect(scope).toHaveValue('versus');
  });

  test('a Cosmic #1 recorded under other rules is refused without playing another game', async ({ page }) => {
    const recording = await mockLeaderboardWinnerReplay(page, 'cosmic', 'solo');
    const requests: string[] = [];
    await page.route((url) => url.pathname === '/leaderboard/replay', (route) => {
      requests.push(route.request().url());
      return route.fulfill({ json: { ...recording, version: recording.version + 1 } });
    });
    await page.goto('/?e2e=1');
    await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
    await page.getByRole('button', { name: 'Cosmic', exact: true }).click();
    await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption('solo');
    const watch = page.getByRole('button', { name: /^Watch #1 replay/ });
    await watch.click();
    await expect(page.getByText('The replay could not be loaded.', { exact: true })).toBeVisible();
    await expect(page.locator('canvas:not([data-backdrop])')).toHaveCount(0);
    expect(requests.length).toBeGreaterThan(0);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(watch).toBeFocused();
  });

  for (const width of [320, 390, 1440]) for (const scope of LEADERBOARD_SCOPES) {
    test(`ordinary #1 replay restores ${scope} standings and exact boards at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      const replay = await mockLeaderboardWinnerReplay(page, 'marathon', scope, scope === 'solo' ? 1 : 4);
      replay.entry.createdAt = Date.parse('2026-09-17T01:00:00Z');
      const traffic: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'POST' || new URL(request.url()).pathname === '/leaderboard/replay') traffic.push(request.url());
      });
      await page.goto('/?e2e=1');
      await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
      const scopeLabel = SCOPE_TABS[scope];
      await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption({ label: scopeLabel });
      const watch = page.getByRole('button', { name: /^Watch #1 replay/ });
      await expect(watch).toHaveCount(1);
      await expect(page.getByRole('button', { name: /Watch #2/ })).toHaveCount(0);
      await expectBoardFits(page);
      const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
      await watch.click();
      await waitForTick(page);
      await expect(page.locator('header time')).toHaveText('2026-09-17 UTC');
      await expect(page.locator('header time')).toHaveAttribute('datetime', '2026-09-17');
      expect(await page.locator('header time').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      await page.getByRole('button', { name: 'Pause replay', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
      const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
      await slider.focus();
      await page.keyboard.press('End');
      await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
      const expected = playMatchReplay(leaderboardMatchReplay(replay)).snapshot();
      const actual = await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => ({
        cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots,
      })));
      expect(actual).toEqual(expected.boards.map((board) => ({ cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots })));
      await expectCanvasPixels(page);
      await page.screenshot({ path: testInfo.outputPath(`leader-finished-${scope}-${width}.png`) });
      if (width === 1440) {
        await page.setViewportSize({ width: 844, height: 390 });
        const toolbar = (await page.getByRole('group', { name: 'Replay controls', exact: true }).boundingBox())!;
        const canvas = (await page.locator('canvas').boundingBox())!;
        expect(toolbar.y).toBeGreaterThanOrEqual(canvas.y + canvas.height - 1);
        expect(toolbar.y + toolbar.height).toBeLessThanOrEqual(390);
        expect(await page.getByRole('heading').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        await page.keyboard.press('Home');
        await page.keyboard.press('ArrowRight');
        await expect.poll(async () => (await readMatch(page))?.tick).toBe(300);
        expect((await readMatch(page))?.finished).toBe(false);
        await expectCanvasPixels(page);
        await page.screenshot({ path: testInfo.outputPath(`leader-landscape-${scope}.png`) });
        await page.setViewportSize({ width, height: 900 });
      }
      await page.keyboard.press('Home');
      await expect.poll(async () => (await readMatch(page))?.tick).toBe(0);
      const before = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
      await page.locator('canvas').click();
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('Space');
      await page.keyboard.press('KeyW');
      expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(before);
      expect((await readMatch(page))?.localPlayerId).toBeNull();
      await expectCanvasPixels(page);
      const controls = (await page.getByRole('group', { name: 'Replay controls', exact: true }).boundingBox())!;
      const canvas = (await page.locator('canvas').boundingBox())!;
      expect(controls.y).toBeGreaterThanOrEqual(canvas.y + canvas.height - 1);
      expect(controls.y + controls.height).toBeLessThanOrEqual(900);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`leader-replay-${scope}-${width}.png`) });
      await page.getByRole('button', { name: '4x speed', exact: true }).click();
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(page.getByRole('combobox', { name: 'Match type', exact: true })).toHaveValue(scope);
      await expect(watch).toBeFocused();
      expect(traffic).toHaveLength(1);
      expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
    });
  }

  for (const [mode, label] of MODE_TABS.filter(([mode]) => mode !== 'marathon')) for (const scope of LEADERBOARD_SCOPES.filter((scope) => leaderboardSupportsMode(scope, mode))) {
    test(`ordinary ranked replay preserves ${mode} ${scope} and its exact completion`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const replay = await mockLeaderboardWinnerReplay(page, mode, scope);
      const uploads: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/scores')) uploads.push(request.url());
      });
      await page.goto('/?e2e=1');
      await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
      await page.getByRole('button', { name: label, exact: true }).click();
      const scopeLabel = SCOPE_TABS[scope];
      await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption({ label: scopeLabel });
      const watch = page.getByRole('button', { name: /^Watch #1 replay/ });
      await expect(watch).toHaveCount(1);
      const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
      await watch.click();
      const timeline = page.getByRole('slider', { name: 'Replay position', exact: true });
      await expect(timeline).toBeEnabled();
      await timeline.focus();
      await page.keyboard.press('End');
      await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
      const actual = await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => ({
        cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots, architect: board.architect,
      })));
      const expected = playMatchReplay(leaderboardMatchReplay(replay)).snapshot();
      expect(actual).toEqual(expected.boards.map((board) => ({ cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots, architect: board.architect })));
      if (mode === 'architect') {
        expect(replay.version).toBe(publicReplayVersionFor(mode, scope));
        expect(isLeaderboardReplay({ ...replay, version: replay.version + 1 })).toBe(false);
        expect(expected.boards.some((board) => board.architect!.completed > 0)).toBe(true);
        await expect(page.locator('[data-testid="architect-panel"][data-architect-board-id]')).toHaveCount(expected.boards.length);
        const menu = page.getByTestId('replay-menu-button');
        await menu.click();
        const overlay = page.getByTestId('replay-menu');
        await expect(overlay).toBeVisible();
        await expect(overlay.getByTestId('architect-details')).toHaveCount(expected.boards.length);
        for (const board of expected.boards) {
          const details = overlay.locator(`[data-testid="architect-details"][data-architect-board-id="${board.boardId}"]`);
          await expect(details).toHaveAttribute('data-blueprint', board.architect!.current);
          await expect(details).toHaveAttribute('data-progress', String(board.architect!.progress));
          await expect(details).toHaveAttribute('data-completed', String(board.architect!.completed));
        }
        if (scope === 'solo') {
          await page.keyboard.press('Escape');
          await expect(overlay).toHaveCount(0);
          await expect(menu).toBeFocused();
          await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
          expect((await readMatch(page))!.tick).toBe(replay.totalTicks);
          await menu.click();
        }
        await overlay.locator('[data-replay-menu-close]').click();
        await expect(menu).toBeFocused();
        await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
        expect((await readMatch(page))!.tick).toBe(replay.totalTicks);
        await timeline.press('Home');
        await expect.poll(async () => (await readMatch(page))?.tick).toBe(0);
        const initial = new Match(leaderboardMatchReplay(replay).config).snapshot();
        expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => board.architect)))
          .toEqual(initial.boards.map((board) => board.architect));
        await timeline.press('ArrowRight');
        await expect.poll(async () => (await readMatch(page))?.tick).toBe(Math.min(300, replay.totalTicks));
        const prefix = playMatchReplay({ ...leaderboardMatchReplay(replay), totalTicks: Math.min(300, replay.totalTicks) }).snapshot();
        expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => board.architect)))
          .toEqual(prefix.boards.map((board) => board.architect));
        await menu.click();
        await expect(overlay).toBeVisible();
        await page.keyboard.down('Escape');
        await page.keyboard.down('Escape');
        await page.keyboard.up('Escape');
        await expect(overlay).toHaveCount(0);
        await expect(menu).toBeFocused();
        await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
        expect((await readMatch(page))!.tick).toBe(Math.min(300, replay.totalTicks));
        if (scope === 'solo') {
          await menu.click();
          await overlay.locator('[data-replay-menu-close]').click();
          await expect(menu).toBeFocused();
          await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
          expect((await readMatch(page))!.tick).toBe(300);
        }
        if (scope === 'teamWar') {
          await timeline.press('Home');
          await expect.poll(async () => (await readMatch(page))!.tick).toBe(0);
          await page.getByRole('button', { name: 'Resume replay', exact: true }).click();
          await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(0);
          await menu.click();
          await expect(overlay).toBeVisible();
          const playingEntry = (await readMatch(page))!.tick;
          await page.keyboard.press('Escape');
          await expect(overlay).toHaveCount(0);
          await expect(menu).toBeFocused();
          await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(playingEntry);
          await menu.click();
          await expect(overlay).toBeVisible();
          await page.evaluate(() => {
            const original = Object.getOwnPropertyDescriptor(document, 'hidden');
            try {
              Object.defineProperty(document, 'hidden', { configurable: true, value: true });
              document.dispatchEvent(new Event('visibilitychange'));
              Object.defineProperty(document, 'hidden', { configurable: true, value: false });
              document.dispatchEvent(new Event('visibilitychange'));
            } finally {
              if (original) Object.defineProperty(document, 'hidden', original);
              else Reflect.deleteProperty(document, 'hidden');
            }
          });
          await expect(page.locator('button[aria-label="Resume replay"]')).toHaveCount(1);
          const hiddenTick = (await readMatch(page))!.tick;
          await overlay.locator('[data-replay-menu-close]').click();
          await expect(menu).toBeFocused();
          await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
          expect((await readMatch(page))!.tick).toBe(hiddenTick);
          await timeline.press('Home');
          await expect.poll(async () => (await readMatch(page))!.tick).toBe(0);
          await page.getByRole('button', { name: 'Resume replay', exact: true }).click();
          await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(0);
          const bounds = (await timeline.boundingBox())!;
          await page.mouse.move(bounds.x + bounds.width * 0.25, bounds.y + bounds.height / 2);
          await page.mouse.down();
          let scrubTick = 0;
          try {
            await page.mouse.move(bounds.x + bounds.width * 0.5, bounds.y + bounds.height / 2);
            scrubTick = Number(await timeline.inputValue());
            await expect.poll(async () => (await readMatch(page))!.tick).toBe(scrubTick);
            await page.keyboard.press('Shift+Tab');
            await expect(menu).toBeFocused();
            await page.keyboard.press('Enter');
            await expect(overlay).toBeVisible();
          } finally { await page.mouse.up(); }
          await overlay.locator('[data-replay-menu-close]').click();
          await expect(menu).toBeFocused();
          await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
          expect((await readMatch(page))!.tick).toBe(scrubTick);
        }
        await timeline.press('End');
        await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
        expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => board.architect)))
          .toEqual(expected.boards.map((board) => board.architect));
      }
      await expectCanvasPixels(page);
      await page.keyboard.press('Escape');
      await expect(watch).toBeFocused();
      await expect(page.getByRole('button', { name: label, exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('combobox', { name: 'Match type', exact: true })).toHaveValue(scope);
      expect(uploads).toEqual([]);
      expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
    });
  }

  for (const width of [320, 1440]) {
    test(`credits DB-IP on every leaderboard scope at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      const providerRequests: string[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).hostname === 'db-ip.com') providerRequests.push(request.url());
      });
      await serveBoard(page);
      await openApp(page);
      const daily = page.getByRole('button', { name: 'Daily Challenge', exact: true });
      await expect(daily).toBeVisible();
      await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
      const back = page.getByRole('button', { name: 'Back', exact: true });
      await expect(back).toHaveCount(1);
      // Plain text, never a link: an embedding host must not be able to leave the app.
      const attribution = page.locator('[data-attribution]');
      const scopes = SCOPE_TABS;
      await expect(page.getByRole('combobox', { name: 'Match type', exact: true }).locator('option[value="coop"], option[value="onlineVersus"]')).toHaveCount(0);
      for (const [scope, label] of Object.entries(scopes)) {
        await serveBoard(page, {
          ...PAGE, scope,
          entries: PAGE.entries.map((entry) => ({ ...entry, playerCount: scope === 'solo' ? 1 : scope === 'teamWar' ? 4 : 2 })),
        });
        await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption({ label });
        await expect(page.getByRole('table')).toBeVisible();
        await expect(attribution).toBeInViewport();
        await expect(attribution).toHaveText('IP Geolocation by db-ip.com');
        await expect(page.getByRole('link')).toHaveCount(0);
        await expectBoardFits(page);
        await expectMenuBack(page);
        const creditBounds = (await attribution.boundingBox())!;
        const backBounds = (await back.boundingBox())!;
        expect(backBounds.y - creditBounds.y - creditBounds.height).toBeGreaterThanOrEqual(0);
        expect(backBounds.y - creditBounds.y - creditBounds.height).toBeLessThanOrEqual(8);
      }
      await page.screenshot({ path: testInfo.outputPath(`db-ip-${width}.png`) });
      await attribution.click();
      await expect(page.getByRole('heading', { name: 'Leaderboard', exact: true })).toBeVisible();
      expect(page.context().pages()).toHaveLength(1);
      expect(providerRequests).toEqual([]);
      await back.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('button', { name: /^Single Player/ })).toBeVisible();
      await expect(daily).toBeVisible();
    });
  }

  for (const width of [320, 384, 390, 480, 1440]) {
    for (const scope of ['solo', 'coopStandard', 'coopWide', 'versus'] as const) {
      test(`fits every ${scope} column without horizontal scrolling at ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        const board: LeaderboardPage = {
          ...PAGE,
          scope,
          entries: PAGE.entries.map((entry, index) => ({
            ...entry,
            rank: index === 0 ? 1 : 200,
            name: index === 0 ? 'ABCDEFGHIJKLMNOPQRST' : 'NeonfallMob',
            country: 'CA',
            playerCount: scope === 'solo' ? 1 : 4,
            controlType: index === 0 ? 'gamepad' : 'unknown',
            score: 999_999_999,
            lines: 9999,
          })),
        };
        await serveBoard(page, board);
        await openApp(page);
        await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
        if (scope !== 'solo') await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption(scope);
        for (const [gameMode, label] of MODE_TABS) {
          await serveBoard(page, { ...board, gameMode });
          await page.getByRole('button', { name: label, exact: true }).click();
          await expect(page.locator('tbody tr')).toHaveCount(2);
          await expect(page.getByRole('columnheader', { name: gameMode === 'sprint' ? 'Time' : 'Score', exact: true })).toBeVisible();
          await expectBoardFits(page);
          for (const label of ['Controller', 'Unknown']) {
            expect(await page.getByRole('table').getByText(label, { exact: true }).evaluate((element) =>
              element.scrollHeight <= Number.parseFloat(getComputedStyle(element).lineHeight) + 1,
            ), `${label} should remain readable on one line`).toBe(true);
          }
          await page.screenshot({ path: testInfo.outputPath(`${scope}-${gameMode}-${width}.png`), fullPage: true });
        }
      });
    }
  }

  for (const width of [320, 390, 1440]) {
    test(`shows co-op player counts and twenty-character names at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      const teamPage: LeaderboardPage = {
        ...PAGE, scope: 'coopStandard', entries: [2, 3, 4].map((playerCount, index) => ({
          ...PAGE.entries[0], rank: index + 1, playerCount, name: String.fromCharCode(65 + index).repeat(20),
          score: 999_999_999 - index, isMine: index === 0,
          controlType: (['keyboard', 'touch', 'gamepad'] as const)[index],
        })),
      };
      await serveBoard(page, teamPage);
      await openApp(page);
      await page.getByRole('button', { name: 'Leaderboard' }).click();
      await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption('coopStandard');
      await expect(page.getByRole('columnheader', { name: 'Players', exact: true })).toBeVisible();
      await expect(page.getByRole('columnheader', { name: 'Team owner', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Online', exact: true })).toHaveCount(0);
      for (const [index, count] of [2, 3, 4].entries()) {
        const row = page.locator('tbody tr').nth(index);
        await expect(row.locator('td').nth(2)).toHaveText(String(count));
        const cell = row.locator('td').nth(1);
        const name = String.fromCharCode(65 + index).repeat(20);
        await expect(cell).toHaveAttribute('title', name);
        const playerName = cell.getByText(name, { exact: true });
        const controlLabel = cell.getByText(['Keyboard', 'Touch', 'Controller'][index], { exact: true });
        await expect(playerName).toBeVisible();
        await expect(controlLabel).toBeVisible();
        const nameBounds = (await playerName.boundingBox())!;
        const labelBounds = (await controlLabel.boundingBox())!;
        expect(labelBounds.y).toBeGreaterThanOrEqual(nameBounds.y + nameBounds.height);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      for (const control of [
        page.getByRole('heading', { name: 'Leaderboard' }),
        page.getByRole('button', { name: 'Back', exact: true }),
        page.getByRole('group', { name: 'Mode', exact: true }),
        page.getByRole('combobox', { name: 'Match type', exact: true }),
      ]) {
        const bounds = await control.boundingBox();
        expect(bounds).not.toBeNull();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      }
      expect(await page.locator('tbody tr:first-child td').evaluateAll((cells) =>
        cells.every((cell) => cell.scrollWidth <= cell.clientWidth + 1),
      )).toBe(true);
      await expectBoardFits(page);
      await page.screenshot({ path: testInfo.outputPath('coop-scoreboard.png'), fullPage: true });
    });
  }

  for (const width of [390, 1440]) {
    test(`renders public rows without device IDs at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await serveBoard(page);
      await openApp(page);
      await page.getByRole('button', { name: 'Leaderboard' }).click();

      await expect(page.getByRole('cell', { name: 'Kasparov Local Keyboard 2D', exact: true })).toBeVisible();
      await expect(page.getByRole('cell', { name: 'Hedy Online Touch 2D', exact: true })).toBeVisible();
      await expect(page.locator('tbody tr')).toHaveCount(2);
      await expect(page.getByRole('row').filter({ hasText: 'Hedy' })).toHaveClass(/mine/);
      await expect(page.getByRole('row').filter({ hasText: 'Kasparov' })).not.toHaveClass(/mine/);
    });
  }

  for (const scope of LEADERBOARD_SCOPES) {
    test(`shows accessible ${scope} control labels beneath owner names, including unattributed input`, async ({ page }) => {
      const controls: { controlType: ControlType; label: string }[] = [
        { controlType: 'keyboard', label: 'Keyboard' },
        { controlType: 'touch', label: 'Touch' },
        { controlType: 'gamepad', label: 'Controller' },
        { controlType: 'unknown', label: 'Unknown' },
      ];
      const board: LeaderboardPage = {
        ...PAGE, scope, entries: controls.map(({ controlType }, index) => ({
          ...PAGE.entries[0], rank: index + 1, name: `Player ${index + 1}`,
          playerCount: scope === 'solo' ? 1 : scope === 'teamWar' ? 4 : 3, controlType,
        })),
      };
      await serveBoard(page, board);
      await openApp(page);
      await page.getByRole('button', { name: 'Leaderboard' }).click();
      if (scope !== 'solo') await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption(scope);
      await expect(page.getByRole('columnheader')).toHaveCount(scope === 'solo' ? 5 : 6);
      for (const [index, { label }] of controls.entries()) {
        const cell = page.getByRole('cell', { name: `Player ${index + 1} Local ${label} 2D`, exact: true });
        await expect(cell).toBeVisible();
        await expect(cell).toHaveAttribute('title', `Player ${index + 1}`);
        await expect(cell.getByText(label, { exact: true })).toBeVisible();
        await expect(cell.locator('svg')).toHaveCount(2);
        expect(await cell.locator('svg').evaluateAll((icons) => icons.every((icon) =>
          icon.getAttribute('aria-hidden') === 'true' && icon.getAttribute('focusable') === 'false'))).toBe(true);
        await expect(cell.getByRole('img')).toHaveCount(0);
      }
      await expect(page.getByText('Controls shown are the most used by gameplay actions on the scoring board; shared wells count the whole team.'))
        .toBeVisible();
    });
  }

  for (const field of ['source', 'controlType']) {
    test(`rejects leaderboard rows without ${field} instead of inferring legacy metadata`, async ({ page }) => {
      await serveBoard(page, { ...PAGE, entries: [{ ...PAGE.entries[0], [field]: undefined }] });
      await openApp(page);
      await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
      await expect(page.getByRole('status'))
        .toHaveText('The leaderboard needs a connection. Your runs are still saved on this device.');
      await expect(page.getByRole('table')).toHaveCount(0);
      await expect(page.locator('[data-score-source]')).toHaveCount(0);
    });
  }

  test('selects the shared versus section independently for every mode', async ({ page }) => {
    await page.route(BOARD_API, (route) => {
      const url = new URL(route.request().url());
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        ...PAGE, gameMode: url.searchParams.get('mode'), scope: url.searchParams.get('scope'),
        entries: [{ ...PAGE.entries[0], playerCount: 3 }],
      }) });
    });
    await openApp(page);
    await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
    await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption('versus');
    await expect(page.getByRole('combobox', { name: 'Match type', exact: true })).toHaveValue('versus');
    for (const [gameMode, label] of MODE_TABS) {
      await page.getByRole('button', { name: label, exact: true }).click();
      await expect(page.getByRole('columnheader', { name: gameMode === 'sprint' ? 'Time' : 'Score', exact: true })).toBeVisible();
      await expect(page.getByRole('columnheader', { name: 'Player', exact: true })).toBeVisible();
      await expect(page.getByRole('columnheader', { name: 'Players', exact: true })).toBeVisible();
      await expect(page.locator('tbody tr td').nth(2)).toHaveText('3');
      await expectBoardFits(page);
    }
  });

  test('lists the world and lets a mode be picked', async ({ page }) => {
    await serveBoard(page);
    await openApp(page);

    await page.getByRole('button', { name: 'Leaderboard' }).click();
    await expect(page.getByRole('cell', { name: 'Kasparov Local Keyboard 2D', exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'RU' })).toBeVisible();

    await serveBoard(page, { gameMode: 'sprint', scope: 'solo', entries: [] });
    await page.getByRole('button', { name: 'Sprint 40', exact: true }).click();
    await expect(page.getByText('Nobody has set a time here yet.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Daily Challenge', exact: true })).toHaveCount(0);
  });

  test('Blitz has independent query parameters in both compact leaderboard selectors', async ({ page }) => {
    await page.route(BOARD_API, (route) => {
      const url = new URL(route.request().url());
      const gameMode = url.searchParams.get('mode');
      const scope = url.searchParams.get('scope');
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          ...PAGE, gameMode, scope,
          entries: [{
            ...PAGE.entries[0], name: `${gameMode} ${scope}`,
            playerCount: scope === 'coopStandard' ? 2 : 1,
            score: (gameMode === 'blitz' ? 60_000 : 120_000) + (scope === 'coopStandard' ? 1 : 0),
          }],
        }),
      });
    });
    await openApp(page);
    await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
    await expect(page.getByRole('cell', { name: 'marathon solo Local Keyboard 2D', exact: true })).toBeVisible();
    for (const [control, gameMode, scope] of [
      ['Mode', 'blitz', 'solo'],
      ['Mode', 'ultra', 'solo'],
      ['Match type', 'ultra', 'coopStandard'],
      ['Mode', 'blitz', 'coopStandard'],
      ['Match type', 'blitz', 'solo'],
    ] as const) {
      const requested = page.waitForRequest((request) => BOARD_API(new URL(request.url())));
      if (control === 'Mode') await page.getByRole('button', { name: MODE_TABS.find(([value]) => value === gameMode)![1], exact: true }).click();
      else await page.getByRole('combobox', { name: control, exact: true }).selectOption(scope);
      const request = await requested;
      const query = new URL(request.url()).searchParams;
      expect(request.method()).toBe('GET');
      expect(query.get('mode')).toBe(gameMode);
      expect(query.get('scope')).toBe(scope);
      await expect(page.getByRole('button', { name: MODE_TABS.find(([value]) => value === gameMode)![1], exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('combobox', { name: 'Match type', exact: true })).toHaveValue(scope);
      await expect(page.locator('tbody tr')).toHaveCount(1);
      await expect(page.getByRole('cell', { name: `${gameMode} ${scope} Local Keyboard 2D`, exact: true })).toBeVisible();
      await expect(page.getByRole('columnheader', { name: 'Score', exact: true })).toBeVisible();
      const score = (gameMode === 'blitz' ? 60_000 : 120_000) + (scope === 'coopStandard' ? 1 : 0);
      await expect(page.getByRole('cell', { name: score.toLocaleString('en-US'), exact: true })).toBeVisible();
      await expect(page.getByRole('columnheader', { name: scope === 'coopStandard' ? 'Team owner' : 'Player', exact: true })).toBeVisible();
    }
  });

  test('says so plainly when it cannot be reached', async ({ page }) => {
    await page.route(BOARD_API, (route) => route.abort());
    await openApp(page);

    await page.getByRole('button', { name: 'Leaderboard' }).click();
    await expect(page.getByRole('status')).toContainText('still saved on this device');
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByRole('button', { name: /Single Player/ })).toBeVisible();
  });
});

test.describe('leaderboard eligibility icons', () => {
  for (const width of [320, 390, 844, 1440]) {
    test(`follow account and normalized local setup at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width === 844 ? 390 : 900 });
      await page.goto('/?e2e=1');
      await page.getByRole('button', { name: /^Single Player/ }).click();
      await expect(page.locator('button[aria-describedby="solo-marathon-eligibility"]')).toHaveAccessibleDescription('Unranked: sign in before starting.');
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await signIn(page, testInfo.testId);
      const uploads: string[] = [];
      page.on('request', (request) => { if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/scores')) uploads.push(request.url()); });
      await page.getByRole('button', { name: /^Single Player/ }).click();
      for (const mode of [/^Marathon Endless\./, /^Sprint/, /^Ultra/, /^Blitz/, /^Architect/]) {
        const button = page.getByRole('button', { name: mode });
        await expect(button.locator('[data-leaderboard]')).toHaveAttribute('data-leaderboard', 'eligible');
        await expect(button).toHaveAccessibleDescription(/Leaderboard eligible: your result/);
      }
      for (const mode of [/^Practice/]) {
        await expect(page.getByRole('button', { name: mode }).locator('[data-leaderboard]')).toHaveAttribute('data-leaderboard', 'unranked');
      }
      await page.locator('button[aria-describedby="solo-marathon-eligibility"]').hover();
      await expect(page.locator('#solo-marathon-eligibility')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`eligibility-solo-${width}.png`) });
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await page.getByRole('button', { name: /^Multiplayer/ }).click();
      await page.getByRole('button', { name: /^Local/ }).click();
      await page.getByRole('button', { name: /^Architect/ }).click();
      const start = page.getByRole('button', { name: 'Start', exact: true });
      await expect(start).toHaveAccessibleDescription(/Leaderboard eligible: P1's result/);
      expect(RANKED_GAME_MODE_IDS.flatMap((mode) => LEADERBOARD_SCOPES.filter((scope) => leaderboardSupportsMode(scope, mode)))).toHaveLength(39);
      expect(LEADERBOARD_SCOPES.every((scope) => leaderboardSupportsMode(scope, 'architect'))).toBe(true);
      for (const [mode, eligible] of [
        [/^Co-op One standard/, true], [/^Co-op Wide/, true], [/^Versus War One board/, true],
        [/^Versus War: Powers/, true], [/^Team War 2v2/, true], [/^Versus One board/, true],
      ] as const) {
        await page.getByRole('button', { name: mode }).click();
        await expect(start.locator('[data-leaderboard]')).toHaveAttribute('data-leaderboard', eligible ? 'eligible' : 'unranked');
      }
      await page.getByRole('button', { name: /^Chill/ }).click();
      await expect(start).toHaveAccessibleDescription('Unranked: Chill has device-local records only.');
      await page.getByRole('button', { name: /^Marathon/ }).click();
      await page.getByRole('button', { name: 'P1 CPU Easy', exact: true }).click();
      await expect(start).toHaveAccessibleDescription('Unranked: games with CPUs do not submit scores.');
      await page.getByRole('button', { name: '1', exact: true }).click();
      await expect(start).toHaveAccessibleDescription(/Leaderboard eligible: your result/);
      await start.scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
      await page.screenshot({ path: testInfo.outputPath(`eligibility-local-${width}.png`) });
      await start.click();
      await waitForTick(page);
      await expect(page.locator('[data-leaderboard]')).toHaveCount(0);
      await expectCanvasPixels(page);
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription(/Leaderboard eligible: your result/);
      await page.screenshot({ path: testInfo.outputPath(`eligibility-pause-${width}.png`) });
      await page.getByRole('button', { name: 'Quit to menu', exact: true }).click();
      expect(uploads).toEqual([]);
    });
  }
});

test.describe('playing with no leaderboard to talk to', () => {
  test('a run still finishes and still sets a personal best', async ({ page }) => {
    await page.route(SCORES_API, (route) => route.abort());
    await page.route(BOARD_API, (route) => route.abort());

    await openApp(page);
    await signIn(page, test.info().testId);
    await playUntilOver(page);

    await expect(page.getByRole('button', { name: 'Play again' })).toBeVisible();
    await expect(page.getByText(/in the world/)).toBeHidden();

    // The best is written locally, so the title screen knows about the run regardless.
    const best = await page.evaluate(() => {
      const raw = localStorage.getItem('neonfall.v1');
      return raw ? (JSON.parse(raw) as { bests?: Record<string, unknown> }).bests : null;
    });
    expect(best).toHaveProperty('sprint');
  });

  test('a run finishes with the network pulled out mid-game', async ({ page, context }) => {
    await openApp(page);
    await signIn(page, test.info().testId);
    await startSolo(page, 'Sprint');

    // Only once the match is running: the dev server is still the source of its modules.
    await context.setOffline(true);

    await finishMatch(page);
    await expect(page.getByRole('button', { name: 'Play again' })).toBeVisible();
  });

  test('a ranked start that cannot reach the leaderboard offers Retry, Play unranked and Back', async ({ page }, testInfo) => {
    let reachable = false;
    let tickets = 0;
    await page.route((url) => url.pathname === '/account/run-tickets', async (route) => {
      tickets++;
      if (reachable) await route.fallback();
      else await route.abort('failed');
    });
    const uploads: string[] = [];
    page.on('request', (request) => { if (SCORES_API(new URL(request.url()))) uploads.push(request.url()); });
    await openApp(page);
    await signIn(page, testInfo.testId);
    const sprint = page.locator('button[aria-describedby="solo-sprint-eligibility"]');
    const unavailable = page.getByRole('heading', { name: 'Leaderboard unavailable', exact: true });
    const paused = page.getByRole('heading', { name: 'Paused', exact: true });
    await page.getByRole('button', { name: /^Single Player/ }).click();
    await sprint.click();
    await expect(unavailable).toBeVisible();
    await expect(page.getByRole('alert')).toHaveText("Couldn't reach the leaderboard server. Retry, or play this game unranked.");
    expect(await readMatch(page)).toBeNull();
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 640 });
      for (const name of ['Retry', 'Play unranked', 'Back']) {
        const bounds = (await page.getByRole('button', { name, exact: true }).boundingBox())!;
        expect(bounds.x, name).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width, name).toBeLessThanOrEqual(width);
        expect(bounds.y + bounds.height, name).toBeLessThanOrEqual(640);
      }
      await page.screenshot({ path: testInfo.outputPath(`ranked-start-unavailable-${width}.png`) });
    }
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Single Player', exact: true })).toBeVisible();

    await sprint.click();
    await page.getByRole('button', { name: 'Play unranked', exact: true }).click();
    await waitForPiece(page);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(paused).toHaveAccessibleDescription('Unranked: the leaderboard server could not be reached when this game started.');
    await resumeMatch(page);
    await finishMatch(page);
    await expect(page.getByText('Ranked start unavailable. No score submitted.', { exact: true })).toBeVisible();

    const failed = tickets;
    await page.getByRole('button', { name: 'Play again', exact: true }).click();
    await expect(unavailable).toBeVisible();
    reachable = true;
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await waitForPiece(page);
    expect(tickets).toBeGreaterThan(failed + 1);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(paused).toHaveAccessibleDescription(/^Leaderboard eligible: your result/);
    await page.getByRole('button', { name: 'Quit to menu', exact: true }).click();
    expect(uploads).toEqual([]);
  });
});

test.describe('a run that places', () => {
  test('is told where it landed', async ({ page }) => {
    await page.route(SCORES_API, (route) =>
      route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ accepted: true, rank: 37 }),
      }),
    );

    await openApp(page);
    await signIn(page, test.info().testId);
    await playUntilOver(page);

    await expect(page.getByText('#37 in the world')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Game over', exact: true })).toHaveAccessibleDescription('Leaderboard score saved.');
  });
});

test.describe('local versus exclusions', () => {
  for (const kind of ['guest', 'offline', 'cpu', 'warCpu'] as const) {
    test(`records ${kind === 'offline' ? 'an' : 'a'} ${kind} local versus run only for watching and never uploads it`, async ({ page }, testInfo) => {
      await page.addInitScript(() => {
        const original = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function(message: unknown, options?: StructuredSerializeOptions | Transferable[]) {
          const command = message as { type?: string; recordMaxTicks?: number; recordMaxFrames?: number };
          if (command.type === 'start') {
            const starts = JSON.parse(sessionStorage.getItem('versusRecordings') ?? '[]') as unknown[];
            starts.push([command.recordMaxTicks ?? null, command.recordMaxFrames ?? null]);
            sessionStorage.setItem('versusRecordings', JSON.stringify(starts));
          }
          Reflect.apply(original, this, options === undefined ? [message] : [message, options]);
        };
      });
      await openApp(page);
      if (kind !== 'guest') await signIn(page, testInfo.testId);
      if (kind === 'offline') await page.getByRole('button', { name: 'Offline', exact: true }).click();
      const uploads: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/scores')) uploads.push(request.url());
      });
      await startLocalVersus(page, { cpu: kind === 'cpu' || kind === 'warCpu', war: kind === 'warCpu' });
      await finishLocalPlayer(page, { playerId: 'p1', key: 'Space' });
      await expect(page.getByRole('heading', { name: 'Match over', exact: true })).toBeVisible();
      await expect(page.locator('[data-leaderboard]')).toHaveAttribute('data-leaderboard', 'unranked');
      if (kind === 'guest') await expect(page.getByRole('status')).toHaveText('P1: Guest game. No score submitted.');
      else if (kind === 'offline') await expect(page.getByRole('status')).toHaveText('P1: Offline game. No score submitted.');
      else await expect(page.getByRole('status')).toHaveCount(0);
      const recordings = await page.evaluate(() => JSON.parse(sessionStorage.getItem('versusRecordings') ?? '[]') as unknown[]);
      expect(recordings.length).toBeGreaterThan(0);
      // Only the bounded local viewing recording, never a score recording.
      expect(recordings.every((limits) => JSON.stringify(limits) === JSON.stringify([216000, 120000]))).toBe(true);
      await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeEnabled();
      expect(uploads).toEqual([]);
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await climbToMainMenu(page);
      if (kind === 'offline') await enableOnline(page);
      if (kind === 'guest') await signIn(page, testInfo.testId);
      await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
      await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption('versus');
      await expect(page.getByText('Loading\u2026')).toBeHidden();
      expect(uploads).toEqual([]);
    });
  }
});

test.describe('real score ingestion', { tag: '@serial' }, () => {
  test.use({ realCountdown: true });

  for (const { scope, gameMode, playerCount } of [
    ...LEADERBOARD_SCOPES.map((scope) => ({ scope, gameMode: scope === 'teamWar' ? 'marathon' as const : 'blitz' as const,
      playerCount: scope === 'solo' ? 1 : scope === 'teamWar' ? 4 : 2 })),
    { scope: 'teamWar', gameMode: 'architect', playerCount: 4 } as const,
    { scope: 'war', gameMode: 'marathon', playerCount: 5 } as const,
    { scope: 'war', gameMode: 'marathon', playerCount: 6 } as const,
  ]) {
    test(`ordinary stored ${gameMode} ${scope} leader plays the exact authenticated submission publicly${playerCount === 6 ? ' with six players' : playerCount === 5 ? ' with five players' : ''}`, async ({ page }, testInfo) => {
      const matchMode = leaderboardMatchMode(scope);
      const recording = leaderboardWinnerReplay(gameMode, scope, playerCount, gameMode !== 'architect');
      await page.goto('/?e2e=1');
      const tag = await signIn(page, testInfo.testId);
      const headers = await accountHeaders(page);
      const data = {
        rulesVersion: scoreRulesVersionFor(gameMode, scope),
        gameMode, seed: recording.seed, softDropMultiplier: 40, rotationMode: 'stable',
        frames: recording.frames, totalTicks: recording.totalTicks,
        claim: { score: recording.entry.score, lines: recording.entry.lines, elapsedTicks: recording.entry.elapsedTicks },
        ...(scope === 'solo' ? {} : { matchMode, playerCount: recording.players.length, playerOrder: recording.playerOrder,
          ...(matchMode === 'coop' ? { extended: recording.extended } : {}),
          ...(matchMode === 'versusWar' ? { powers: scope === 'powers' } : {}),
        }),
      };
      let submitted: APIResponse | null = null;
      let attempts = 0;
      await expect.poll(async () => {
        expect(++attempts).toBeLessThanOrEqual(SCORE_MAX_ATTEMPTS);
        await submitted?.dispose();
        submitted = await page.request.post(`${BACKEND_URL}/account/scores`, { headers, data });
        const result = await submitted.json() as { accepted: boolean; rank: number | null; code?: string };
        if (submitted.status() === 503) {
          expect(result.code).toBe('SCORE_STORE_UNAVAILABLE');
          return false;
        }
        expect(submitted.status()).toBe(201);
        expect(result.accepted).toBe(true);
        if (result.rank === null) return false;
        expect(result).toEqual({ accepted: true, rank: 1 });
        return true;
      }, { timeout: 16000, intervals: [5000] }).toBe(true);
      await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
      await page.getByRole('button', { name: MODE_TABS.find(([value]) => value === gameMode)![1], exact: true }).click();
      await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption(scope);
      const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
      const capture = await page.evaluateHandle(() => {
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
      try {
        const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === '/leaderboard/replay');
        const uploads: string[] = [];
        page.on('request', (request) => { if (request.method() === 'POST') uploads.push(request.url()); });
        await page.getByRole('button', { name: `Watch #1 replay by ${tag}`, exact: true }).click();
        let response = await loaded;
        if (response.status() === 503) {
          let retries = 0;
          await expect.poll(async () => {
            expect(++retries).toBeLessThan(SCORE_MAX_ATTEMPTS);
            const retried = page.waitForResponse((response) => new URL(response.url()).pathname === '/leaderboard/replay');
            await page.getByRole('button', { name: 'Retry', exact: true }).click();
            response = await retried;
            return response.status();
          }, { timeout: 12000, intervals: [5000] }).toBe(200);
        }
        expect(response.status()).toBe(200);
        expect(response.request().headers()).not.toHaveProperty('x-neonfall-session');
        expect(response.request().headers()).not.toHaveProperty('cookie');
        const replay = await capture.evaluate((observer) => observer.read());
        expect(isLeaderboardReplay(replay)).toBe(true);
        if (!isLeaderboardReplay(replay)) throw new Error('Expected the downloaded public replay');
        expect(replay.entry.source).toBe('local');
        expect(replay.entry.playerCount).toBe(playerCount);
        expect(replay.players).toHaveLength(playerCount);
        expect(replay.frames).toEqual(recording.frames);
        expect(replay.totalTicks).toBe(recording.totalTicks);
        const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
        await expect(slider).toBeEnabled();
        await slider.focus();
        await page.keyboard.press('End');
        await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
        const expected = playMatchReplay(leaderboardMatchReplay(replay)).snapshot();
        expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => ({
          cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots, architect: board.architect,
        })))).toEqual(expected.boards.map((board) => ({
          cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots, architect: board.architect,
        })));
        if (gameMode === 'architect') {
          expect(replay.version).toBe(publicReplayVersionFor(gameMode, scope));
          const owner = expected.boards.find((board) => board.pilots.some((pilot) => pilot.playerId === 'p1'))!;
          expect(owner).toBe(expected.boards[1]);
          expect(replay.entry.score).toBe(owner.stats.score);
          expect(owner.stats.score).toBe(owner.pilots.reduce((sum, pilot) => sum + pilot.stats.score, 0));
          expect(expected.boards.some((board) => board.architect!.completed > 0)).toBe(true);
        }
        await expectCanvasPixels(page);
        expect(uploads).toEqual([]);
        expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
        await page.screenshot({ path: testInfo.outputPath(`stored-${scope}-replay.png`) });
      } finally {
        await capture.evaluate((observer) => observer.dispose());
        await capture.dispose();
      }
    });
  }

  for (const mode of ['Marathon', 'Architect'] as const) {
  test(`${mode} one local seat records and ranks as Single player, not Versus`, async ({ page }, testInfo) => {
    await openApp(page);
    await signIn(page, testInfo.testId);
    await startLocalVersus(page, { playerCount: 1, mode });
    const submitted = nextSettledScoreUpload(page);
    await finishLocalPlayer(page, { playerId: 'p1', key: 'Space' });
    expect((await submitted).body).toMatchObject({ accepted: true });
    await expect(page.getByRole('status').filter({ hasText: /^Score saved\.$/ })).toHaveText('Score saved.');
    await expect(page.getByText(/#\d+ in the world/)).toBeVisible();
    await expect(page.getByText(/P1 #\d+ in Versus/)).toHaveCount(0);
    const headers = await accountHeaders(page);
    const versus = await page.request.get(`${BACKEND_URL}/account/leaderboard?mode=${mode.toLowerCase()}&scope=versus`, { headers });
    expect((await versus.json() as LeaderboardPage).entries.some((entry) => entry.isMine)).toBe(false);
    const terminal = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
    const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
    const viewingUploads: string[] = [];
    page.on('request', (request) => { if (SCORES_API(new URL(request.url()))) viewingUploads.push(request.url()); });
    await page.getByRole('button', { name: 'Replay', exact: true }).click();
    const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
    await expect(slider).toBeEnabled();
    await slider.press('End');
    await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    // The game was started from Local Play, so Back returns there.
    await expect(page.getByRole('heading', { name: 'Local Play', exact: true })).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
    expect(viewingUploads).toEqual([]);
  });
  }

  for (const { playerCount, survives, width } of [
    { playerCount: 2, survives: false, width: 390 },
    { playerCount: 2, survives: true, width: 1440 },
    { playerCount: 3, survives: false, width: 320 },
  ]) {
    test(`records P1 from a local versus match with ${playerCount} players (survives=${survives})`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/?e2e=1');
      const tag = await signIn(page, testInfo.testId);
      let uploads = 0;
      page.on('request', (request) => { if (SCORES_API(new URL(request.url()))) uploads++; });
      await startLocalVersus(page, { playerCount, reordered: true });
      expect(await page.evaluate(() => window.__neonfall?.snapshot?.boards[0].players[0].id)).toBe('p2');
      expect(await page.locator('canvas').evaluate((canvas) => {
        if (!(canvas instanceof HTMLCanvasElement)) throw new Error('Expected the gameplay canvas');
        const context = canvas.getContext('2d');
        if (!context) return 0;
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let colored = 0;
        for (let offset = 0; offset < pixels.length; offset += 4) {
          const channels = [pixels[offset], pixels[offset + 1], pixels[offset + 2]];
          if (Math.max(...channels) > 120 && Math.max(...channels) - Math.min(...channels) > 60) colored++;
        }
        return colored;
      })).toBeGreaterThan(100);
      await page.screenshot({ path: testInfo.outputPath('local-versus-playing.png') });
      const submitted = nextSettledScoreUpload(page);
      if (survives) {
        await dropPiece(page, { playerId: 'p1', key: 'Space' });
        await finishLocalPlayer(page, { playerId: 'p2', key: 'ShiftLeft' });
      } else {
        await finishLocalPlayer(page, { playerId: 'p1', key: 'Space' });
        if (playerCount === 3) {
          expect((await readMatch(page, 'p1'))?.finished).toBe(false);
          await waitForTick(page);
          expect(uploads).toBe(0);
          await finishLocalPlayer(page, { playerId: 'p2', key: 'ShiftLeft' });
        }
      }
      expect((await submitted).body).toMatchObject({ accepted: true });
      expect(uploads).toBe(1);
      await expect(page.getByRole('status')).toHaveText('P1: Score saved.');
      await expect(page.getByText(/P1 #\d+ in Versus/)).toBeVisible();
      const snapshot = await page.evaluate(() => window.__neonfall!.snapshot!);
      const primary = snapshot.boards.find((board) => board.players[0].id === 'p1')!;
      expect(snapshot.outcome.winnerId === 'p1').toBe(survives);
      if (survives) expect(primary.status).toBe('playing');
      const headers = await accountHeaders(page);
      const response = await page.request.get(`${BACKEND_URL}/account/leaderboard?mode=marathon&scope=versus`, { headers });
      expect(response.status()).toBe(200);
      const result = await response.json() as LeaderboardPage;
      expect(result.entries.filter((entry) => entry.isMine)).toEqual([expect.objectContaining({
        name: tag, playerCount, controlType: 'keyboard', source: 'local', score: primary.stats.score,
        lines: primary.stats.lines, elapsedTicks: primary.stats.elapsedTicks,
      })]);
      for (const privateField of ['playerId', 'replayHash', 'replayTicks']) {
        expect(result.entries[0]).not.toHaveProperty(privateField);
      }
      for (const scope of ['solo', 'coopStandard', 'coopWide']) {
        const other = await page.request.get(`${BACKEND_URL}/account/leaderboard?mode=marathon&scope=${scope}`, { headers });
        expect(other.status()).toBe(200);
        expect((await other.json() as LeaderboardPage).entries.some((entry) => entry.isMine)).toBe(false);
      }
      expect(await page.evaluate(() =>
        (JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}') as { bests?: { marathon?: unknown } }).bests?.marathon,
      )).toBeUndefined();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('local-versus-results.png') });
      await page.getByRole('button', { name: 'See the board', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Results', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Results', exact: true }).click();
      await expect(page.getByRole('status')).toHaveText('P1: Score saved.');
    });
  }

  for (const [mode, gameMode, coop] of [
    ['Marathon', 'marathon', false], ['Marathon', 'marathon', true],
    ['Blitz', 'blitz', false], ['Blitz', 'blitz', true],
    ['Cosmic', 'cosmic', false], ['Cosmic', 'cosmic', true],
  ] as const) {
    test(`records a finished local ${mode === 'Marathon' ? '' : mode + ' '}${coop ? 'co-op' : 'solo'} run through the server`, async ({ page }) => {
      await openApp(page);
      const tag = await signIn(page, test.info().testId);
      await page.evaluate(() => {
        const current = JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}') as Record<string, unknown>;
        localStorage.setItem('neonfall.v1', JSON.stringify({ ...current, nickname: 'ABCDEFGHIJ' }));
      });
      let uploads = 0;
      const responses: Response[] = [];
      page.on('request', (request) => { if (SCORES_API(new URL(request.url()))) uploads++; });
      page.on('response', (response) => { if (SCORES_API(new URL(response.url()))) responses.push(response); });
      const submitted = nextSettledScoreUpload(page, { accept: (status) => status >= 200 && status < 300 });
      // Reads what the app sent and received itself, before its gzip upload and its own reads.
      const observer = await page.evaluateHandle(() => {
        const original = window.fetch;
        const grants: Promise<unknown>[] = [];
        const sent: Promise<unknown>[] = [];
        const observing: typeof window.fetch = async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
          if (path === '/account/scores' && init?.body instanceof Blob) {
            sent.push(new Response(init.body.stream().pipeThrough(new DecompressionStream('gzip'))).json());
          }
          const response = await original(input, init);
          if (path === '/account/run-tickets' && response.ok) grants.push(response.clone().json());
          return response;
        };
        window.fetch = observing;
        return { grants, sent, dispose: () => { window.fetch = original; } };
      });
      try {
        if (coop) await startLocalCoop(page, mode);
        else await startSolo(page, mode);
        await finishMatch(page);
        const settled = await submitted;
        expect(settled.status).toBe(201);
        expect(settled.body).toMatchObject({ accepted: true });
        const run = await observer.evaluate(async ({ grants, sent }) => ({
          grants: await Promise.all(grants) as Array<{ ticket: string; seed: number }>,
          upload: await sent[0] as { ticket?: string; seed: number } | undefined,
        }));
        expect(run.upload, 'the app sends a gzip upload').toBeDefined();
        const grant = run.grants.find((candidate) => candidate.ticket === run.upload!.ticket);
        expect(grant, 'the upload carries the ticket its run started with').toBeDefined();
        expect(run.upload!.seed).toBe(grant!.seed);
      } finally {
        await observer.evaluate((state) => state.dispose());
        await observer.dispose();
      }
      await expect(page.getByText(coop ? /in Co-op/ : /in the world/)).toBeVisible();
      expect(uploads).toBeLessThanOrEqual(SCORE_MAX_ATTEMPTS);
      expect(responses.filter((attempt) => attempt.ok())).toHaveLength(1);
      expect(responses).toHaveLength(uploads);
      for (const attempt of responses.filter((attempt) => !attempt.ok())) {
        expect(attempt.status()).toBe(503);
        expect(await attempt.json()).toMatchObject({ code: 'SCORE_STORE_UNAVAILABLE' });
      }
      const headers = await accountHeaders(page);
      const scope = coop ? 'coopStandard' : 'solo';
      const board = await page.request.get(`${BACKEND_URL}/account/leaderboard?mode=${gameMode}&scope=${scope}`, {
        headers,
      });
      expect(board.status()).toBe(200);
      const result = await board.json() as LeaderboardPage;
      expect(result).toMatchObject({ gameMode, scope });
      expect(result.entries.filter((entry) => entry.isMine)).toEqual([expect.objectContaining({
        name: tag, playerCount: coop ? 2 : 1, source: 'local',
      })]);
      expect(JSON.stringify(result)).not.toContain(headers['X-Neonfall-Session']);
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}') as { bests?: Record<string, unknown> });
      if (coop) expect(stored.bests?.[gameMode]).toBeUndefined();
      else expect(stored.bests?.[gameMode]).toBeDefined();
      if (gameMode === 'blitz') {
        const ultra = await page.request.get(`${BACKEND_URL}/account/leaderboard?mode=ultra&scope=${scope}`, {
          headers,
        });
        expect(ultra.status()).toBe(200);
        expect((await ultra.json() as LeaderboardPage).entries.some((entry) => entry.isMine)).toBe(false);
      }
    });
  }
});
