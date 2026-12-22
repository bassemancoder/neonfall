import { expect, type Page, type Response } from '@playwright/test';
import { test } from './fixtures';
import { isAccountScoreSubmission, SCORE_MAX_ATTEMPTS, type ControlType, type LeaderboardPage } from '@neonfall/core/net';
import { accountHeaders, signIn } from './authHarness';
import { installPad, press } from './gamepadHarness';
import {
  BACKEND_URL, finishLocalPlayer, finishMatch, hostRoom, joinRoom, nextSettledScoreUpload, openApp, playCentre, presetOnline,
  readMatch, restartLocalMatch, resumeMatch, startLocalVersus, startRoom, startSolo, Touch, waitForPiece,
} from './harness';

test.use({ hasTouch: true });

async function savedBoard(page: Page, scope = 'solo'): Promise<LeaderboardPage> {
  const response = await page.request.get(`${BACKEND_URL}/account/leaderboard?mode=marathon&scope=${scope}`, {
    headers: await accountHeaders(page),
  });
  expect(response.status()).toBe(200);
  return await response.json() as LeaderboardPage;
}

async function savedEntry(page: Page, controlType: ControlType, scope = 'solo') {
  const board = await savedBoard(page, scope);
  const own = board.entries.filter((entry) => entry.isMine && entry.controlType === controlType);
  expect(own).toHaveLength(1);
  return own[0];
}

function submittedControl(response: Response) {
  const body = response.request().postData();
  if (body === null) throw new Error('Expected an uncompressed score request body');
  const payload: unknown = JSON.parse(body);
  if (!isAccountScoreSubmission(payload)) throw new Error('Expected a valid account score submission');
  return payload.controlType;
}

const labels: Record<ControlType, string> = {
  keyboard: 'Keyboard', touch: 'Touch', gamepad: 'Controller', unknown: 'Unknown',
};

async function finishWithControl(page: Page, controlType: 'keyboard' | 'touch' | 'gamepad') {
  const touch = controlType === 'touch' ? await Touch.open(page) : null;
  const centre = await playCentre(page);
  for (let attempt = 0; attempt < 60; attempt++) {
    const before = (await readMatch(page))!;
    if (before.finished) break;
    await waitForPiece(page);
    if (controlType === 'keyboard') {
      // Spread the opening stack to earn a higher score than later centre-only runs.
      if (attempt < 12) {
        for (let step = 0; step < 10; step++) await page.keyboard.press(attempt % 2 ? 'ArrowRight' : 'ArrowLeft');
      }
      await page.keyboard.press('Space');
    } else if (controlType === 'gamepad') await press(page, 12);
    else {
      await touch!.down(centre);
      await touch!.stroke(centre, { x: centre.x, y: centre.y - 150 }, 5, 2);
      await touch!.up();
    }
    await expect.poll(async () => {
      const next = (await readMatch(page))!;
      return next.finished || next.piecesPlaced > before.piecesPlaced;
    }).toBe(true);
  }
  expect((await readMatch(page))?.finished).toBe(true);
}

test('retains one account\'s keyboard, native-touch and controller scores on the same board', { tag: '@real-countdown' }, async ({ page }) => {
  // Three authenticated games, including native startup/resume counts and bounded score retries.
  test.setTimeout(90_000);
  await installPad(page);
  await presetOnline(page, 'MultiInput');
  await openApp(page);
  const tag = await signIn(page, test.info().testId);
  const account = await accountHeaders(page);
  const expected: { controlType: ControlType; score: number }[] = [];
  const responses: Response[] = [];
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === '/account/scores') responses.push(response);
  });
  let board: LeaderboardPage | undefined;
  for (const controlType of ['keyboard', 'touch', 'gamepad'] as const) {
    if (expected.length === 0) await startSolo(page);
    else await restartLocalMatch(page, () => page.getByRole('button', { name: 'Play again', exact: true }).click());
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
    await resumeMatch(page);
    const previousResponses = responses.length;
    const submitted = nextSettledScoreUpload(page, { accept: (status) => status >= 200 && status < 300 });
    await finishWithControl(page, controlType);
    const settled = await submitted;
    expect(settled.status).toBe(201);
    expect(settled.body).toMatchObject({ accepted: true });
    await expect(page.getByRole('status')).toHaveText('Score saved.');
    const attempts = responses.slice(previousResponses);
    expect(attempts.length).toBeLessThanOrEqual(SCORE_MAX_ATTEMPTS);
    expect(attempts.filter((attempt) => attempt.ok())).toHaveLength(1);
    for (const attempt of attempts.filter((attempt) => !attempt.ok())) {
      expect(attempt.status()).toBe(503);
      expect(await attempt.json()).toMatchObject({ code: 'SCORE_STORE_UNAVAILABLE' });
    }
    const score = (await readMatch(page))!.score;
    expect(score).toBeGreaterThan(0);
    if (controlType !== 'keyboard') expect(score).toBeLessThan(expected[0].score);
    expected.push({ controlType, score });
    board = await savedBoard(page);
    const own = board.entries.filter((entry) => entry.isMine);
    expect(own).toHaveLength(expected.length);
    expect(own.map(({ controlType, score }) => ({ controlType, score })))
      .toEqual(expect.arrayContaining(expected));
    for (const entry of own) expect(entry).toMatchObject({ name: tag, source: 'local', playerCount: 1 });
    expect(await accountHeaders(page)).toEqual(account);
  }
  if (board === undefined) throw new Error('Expected saved input-specific scores');

  let reads = 0;
  page.on('request', (request) => {
    if (['/leaderboard', '/account/leaderboard'].includes(new URL(request.url()).pathname)) reads++;
  });
  const uploadCount = responses.length;
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Single Player', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
  const ownRows = page.locator('tbody tr[class*="mine"]');
  const input = page.getByRole('combobox', { name: 'Input', exact: true });
  await expect(input).toHaveValue('all');
  await expect(ownRows).toHaveCount(3);
  const own = board.entries.filter((entry) => entry.isMine);
  await expect(page.locator('tbody tr td:first-child')).toHaveText(board.entries.map((entry) => String(entry.rank)));
  await expect(ownRows.locator('td:first-child')).toHaveText(own.map((entry) => String(entry.rank)));
  expect(reads).toBe(1);
  for (const entry of own) {
    await input.selectOption(entry.controlType);
    await expect(ownRows).toHaveCount(1);
    await expect(ownRows.locator('td:first-child')).toHaveText(String(entry.rank));
    await expect(ownRows.getByText(tag, { exact: true })).toBeVisible();
    await expect(ownRows.getByText(labels[entry.controlType], { exact: true })).toBeVisible();
    await expect(ownRows.locator('[data-score-input]')).toHaveAttribute('data-score-input', entry.controlType);
    await expect(page.locator('tbody tr td:first-child')).toHaveText(
      board.entries.filter((row) => row.controlType === entry.controlType).map((row) => String(row.rank)),
    );
    await expect(page.getByRole('button', { name: /^Watch #1/ })).toHaveCount(
      board.entries[0].controlType === entry.controlType && board.entries[0].replayId ? 1 : 0,
    );
    expect(reads).toBe(1);
  }
  await input.selectOption('all');
  await expect(ownRows.locator('td:first-child')).toHaveText(own.map((entry) => String(entry.rank)));
  expect(reads).toBe(1);
  expect(responses).toHaveLength(uploadCount);
});

test('uses action totals after switching controls and resets attribution on Play again', async ({ page }) => {
  // Chromium does not expose uploaded Blob bodies; exercise the supported JSON fallback.
  await page.addInitScript(() => { Object.defineProperty(window, 'CompressionStream', { value: undefined }); });
  await installPad(page);
  await presetOnline(page, 'Switcher');
  await openApp(page);
  await signIn(page, test.info().testId);
  await startSolo(page);
  for (let i = 0; i < 40; i++) await press(page, 0);
  const first = page.waitForResponse((response) => new URL(response.url()).pathname === '/account/scores');
  await finishMatch(page);
  expect(submittedControl(await first)).toBe('gamepad');

  await page.getByRole('button', { name: 'Play again', exact: true }).click();
  await waitForPiece(page);
  const second = page.waitForResponse((response) => new URL(response.url()).pathname === '/account/scores');
  await finishMatch(page);
  expect(submittedControl(await second)).toBe('keyboard');
});

test('local versus labels P1 controls independently of opponents and resets on Play again', { tag: '@serial' }, async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(window, 'CompressionStream', { value: undefined }); });
  await installPad(page, 2);
  await presetOnline(page, 'VsControl');
  await openApp(page);
  await signIn(page, test.info().testId);
  await startLocalVersus(page, { reordered: true });
  for (let count = 0; count < 40; count++) await press(page, 0, 1);
  const first = nextSettledScoreUpload(page);
  await finishLocalPlayer(page, { playerId: 'p1', key: 'Space' });
  const settled = await first;
  expect(submittedControl(settled.upload)).toBe('keyboard');
  expect(settled.body).toMatchObject({ accepted: true });
  expect(await savedEntry(page, 'keyboard', 'versus')).toMatchObject({ controlType: 'keyboard', playerCount: 2 });
  await restartLocalMatch(page, () => page.getByRole('button', { name: 'Play again', exact: true }).click());
  for (let count = 0; count < 40; count++) await press(page, 0, 0);
  const second = page.waitForResponse((result) => new URL(result.url()).pathname === '/account/scores');
  await finishLocalPlayer(page, { playerId: 'p1', key: 'Space' });
  expect(submittedControl(await second)).toBe('gamepad');
});

test('combines actual co-op inputs across the team instead of labeling only the host', { tag: '@serial' }, async ({ page, browser }) => {
  const guest = await browser.newPage();
  try {
    await installPad(guest);
    await presetOnline(page, 'KeysHost');
    await openApp(page);
    const tag = await signIn(page, test.info().testId);
    const code = await hostRoom(page, 'KeysHost');
    await joinRoom(guest, 'PadGuest', code);
    await page.getByRole('button', { name: 'Co-op', exact: true }).click();
    await startRoom(page, [guest]);
    await waitForPiece(guest);
    for (let i = 0; i < 40; i++) await press(guest, 0);
    await page.bringToFront();
    await finishMatch(page);
    await expect(page.getByRole('status')).toHaveText('Score saved.', { timeout: 10_000 });
    expect(await savedEntry(page, 'gamepad', 'coopStandard')).toMatchObject({
      name: tag, playerCount: 2, controlType: 'gamepad',
    });
  } finally {
    await guest.close();
  }
});
