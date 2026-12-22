import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import { enableOnline, expectArchitectPanel, expectArchitectRecording, expectCanvasPixels, expectGameplayHeader, expectLobbyFeedbackChoices, finishMatch, guestTag, hostRoom, joinRoom, LOBBY_FEEDBACK_PHRASES, mockLeaderboardWinnerReplay, observeArchitectRecording, observeClientFrames, openApp, openOnlineRoomSetup, openSettingsSection, presetOnline, readMatch, resumeMatch, startLocalTactics, startRoom, startMarathonWithSeed, startSolo, tacticsStatus, waitForPiece, waitForTick } from './harness';
import { pieceCells, type Rotation } from '../packages/core/src/engine/pieces';
import { ROOM_CODE_ALPHABET } from '../packages/core/src/net/roomCode';
import { leaderboardMatchReplay, type ClientMessage } from '@neonfall/core/net';
import { playMatchReplay } from '@neonfall/core/game';
import { button, installPad, press, stick, stickSequence } from './gamepadHarness';
import { signIn } from './authHarness';

for (const players of [5, 6]) test(`${players}-player local game routes its last controller only to P${players}`, { tag: '@real-countdown' }, async ({ page }, testInfo) => {
  const playerId = `p${players}`;
  await installPad(page, players);
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/?e2e=1');
  await page.getByRole('button', { name: /^Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
  await page.getByRole('button', { name: String(players), exact: true }).click();
  for (let seat = 1; seat < players; seat++) await page.getByRole('button', { name: `P${seat} CPU Easy`, exact: true }).click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await waitForPiece(page);
  const before = (await readMatch(page, playerId))!;
  await press(page, 14, players - 1);
  await expect.poll(async () => (await readMatch(page, playerId))!.active!.x).toBe(before.active!.x - 1);
  await press(page, 4, players - 1);
  await expect.poll(async () => (await readMatch(page, playerId))!.hold).toBe(before.active!.type);
  await press(page, 12, players - 1);
  await expect.poll(async () => (await readMatch(page, playerId))!.piecesPlaced).toBe(1);
  await press(page, 9, players - 1);
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
  const pilots = await page.evaluate(() => window.__neonfall!.snapshot!.boards.flatMap(board => board.pilots));
  expect(pilots.find(pilot => pilot.playerId === playerId)!.stats.piecesPlaced).toBe(1);
  await page.screenshot({ path: testInfo.outputPath(`${players}-controller-${playerId}.png`) });
});

test('Architect Offline-start and revoked-account attempts save solo replays without uploads', { tag: '@real-countdown' }, async ({ page }, testInfo) => {
  await observeArchitectRecording(page);
  await page.addInitScript(() => {
    localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2,
      settings: { music: false, sound: false },
      bests: { marathon: { score: 1234, lines: 10, elapsedTicks: 600 } },
    }));
  });
  await page.goto('/?e2e=1');
  await enableOnline(page, 'ArchTest');
  await signIn(page, testInfo.testId);
  const uploads: string[] = [];
  page.on('request', (request) => { if (request.method() === 'POST' && request.url().includes('/scores')) uploads.push(request.url()); });
  const records = () => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}') as Record<string, unknown>;
    return { bests: saved.bests, history: saved.history, chillStats: saved.chillStats };
  });
  const beforeRecords = await records();
  for (const [index, network] of ['Offline', 'Online'].entries()) {
    await page.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: network, exact: true }).click();
    await page.getByRole('button', { name: /^Single Player/ }).click();
    const choice = page.locator('[data-solo-mode="architect"]');
    await expect(choice).toHaveAccessibleName(/^Architect(?! \(Prototype\))/);
    await choice.click();
    await waitForPiece(page);
    await waitForTick(page);
    if (network === 'Online') {
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      const other = await page.context().newPage();
      try {
        await openApp(other);
        await other.getByRole('button', { name: 'Sign out', exact: true }).click();
        await expect(other.getByRole('button', { name: 'Sign in with Google', exact: true })).toBeVisible();
        await page.bringToFront();
        await expect(page.getByRole('heading', { name: 'Paused', exact: true }))
          .toHaveAccessibleDescription("Unranked: this run's account or Online permission is no longer valid.");
      } finally { await other.close(); }
      await resumeMatch(page);
    }
    await finishMatch(page);
    const terminal = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
    await expect(page.getByRole('button', { name: 'Play again', exact: true })).toBeVisible();
    await expectArchitectRecording(page, index + 1, true);
    const saved = await records();
    expect(saved.bests).toMatchObject({ marathon: { score: 1234 }, architect: { score: expect.any(Number) } });
    expect(saved).not.toEqual(beforeRecords);
    await page.getByRole('button', { name: 'Replay', exact: true }).click();
    const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
    await expect(slider).toBeEnabled();
    await slider.press('End');
    await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.locator('[data-solo-mode="architect"]')).toBeFocused();
    expect(await records()).toEqual(saved);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
  }
  expect(uploads).toEqual([]);
});

for (const input of ['D-pad', 'analog stick'] as const) {
  test(`Architect ${input} enters, plays, reviews and replays at 320px`, { tag: '@real-countdown' }, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await installPad(page);
    await page.addInitScript(() => {
      localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false } }));
    });
    const uploads: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/scores')) uploads.push(request.url());
    });
    await page.goto('/?e2e=1');
    await expect(page.getByRole('button', { name: /^Single Player/ })).toBeVisible();
    await press(page, 0);
    await expect(page.locator('[data-solo-mode="marathon"]')).toBeFocused();
    for (const mode of ['sprint', 'ultra', 'blitz', 'cosmic', 'architect']) {
      if (input === 'D-pad') await press(page, 13);
      else await stickSequence(page, [{ horizontal: 0, vertical: 0.8 }, { horizontal: 0, vertical: 0 }]);
      await expect(page.locator(`[data-solo-mode="${mode}"]`)).toBeFocused();
    }
    const choice = page.locator('[data-solo-mode="architect"]');
    await expect(choice).toHaveAccessibleName(/^Architect(?! \(Prototype\))/);
    await expect(choice).toHaveAccessibleDescription('Unranked: Online mode is required before starting.');
    await expect(choice).toBeInViewport();
    expect((await choice.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await press(page, 0);
    await waitForPiece(page);
    await waitForTick(page);
    const before = (await readMatch(page))!;
    if (input === 'D-pad') await press(page, 14);
    else await stickSequence(page, [{ horizontal: -0.8, vertical: 0 }, { horizontal: 0, vertical: 0 }]);
    await expect.poll(async () => (await readMatch(page))!.active!.x).toBeLessThan(before.active!.x);
    await press(page, 4);
    await expect.poll(async () => (await readMatch(page))!.hold).not.toBeNull();
    await press(page, 12);
    await expect.poll(async () => (await readMatch(page))!.piecesPlaced).toBeGreaterThan(before.piecesPlaced);
    await expectArchitectPanel(page);
    await expectGameplayHeader(page);
    await expectCanvasPixels(page);
    await page.screenshot({ path: testInfo.outputPath(`architect-${input.replace(' ', '-')}-320.png`) });
    await press(page, 9);
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
    const paused = await page.evaluate(() => window.__neonfall!.snapshot!);
    for (let step = 0; step < 3; step++) await press(page, 12);
    await expect(page.getByTestId('architect-details')).toBeFocused();
    await expect(page.getByTestId('architect-details')).toContainText('Base 500');
    await press(page, 14);
    expect(await page.evaluate(() => window.__neonfall!.snapshot!)).toEqual(paused);
    await press(page, 1);
    await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(paused.tick);
    for (let drops = 0; drops < 40 && !(await readMatch(page))!.finished; drops++) {
      const prior = (await readMatch(page))!;
      await press(page, 12);
      await expect.poll(async () => {
        const current = (await readMatch(page))!;
        return current.finished || current.piecesPlaced > prior.piecesPlaced;
      }).toBe(true);
    }
    await expect(page.getByRole('button', { name: 'Play again', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeEnabled();
    const terminal = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
    const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
    await downTo(page, 'See the board');
    await press(page, 0);
    await expect(page.getByRole('button', { name: 'Results', exact: true })).toBeFocused();
    await expectArchitectPanel(page);
    await expectCanvasPixels(page);
    await press(page, 1);
    // Results reopen on the score, so the drop button cannot restart the match.
    const stats = page.getByRole('region', { name: 'Player statistics', exact: true });
    await expect(stats).toBeFocused();
    await downTo(page, 'See the board');
    for (const name of ['Back', 'Replay']) {
      if (input === 'D-pad') await press(page, 12);
      else await stickSequence(page, [{ horizontal: 0, vertical: -0.8 }, { horizontal: 0, vertical: 0 }]);
      await expect(page.getByRole('button', { name, exact: true })).toBeFocused();
    }
    await press(page, 0);
    const timeline = page.getByRole('slider', { name: 'Replay position', exact: true });
    await expect(timeline).toBeEnabled();
    await timeline.focus();
    await press(page, 15);
    await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
    await press(page, 1);
    // Controller B climbs one level: back to the results, on Replay, then out of the game.
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
    await expect.poll(() => page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
    await press(page, 1);
    await expect(page.locator('[data-solo-mode="architect"]')).toBeFocused();
    expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
    expect(uploads).toEqual([]);
  });
}

test('game over opens on the score so a held drop button cannot restart the match', { tag: '@real-countdown' }, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await installPad(page);
  await page.goto('/?e2e=1');
  await expect(page.getByRole('button', { name: /Single Player/ })).toBeVisible();
  await press(page, 0);
  await expect(page.locator('[data-solo-mode="marathon"]')).toBeFocused();
  await press(page, 0);
  await waitForPiece(page);
  await waitForTick(page);
  // The controller drop button, used until the stack tops out.
  for (let drops = 0; drops < 60 && !(await readMatch(page))!.finished; drops++) {
    const prior = (await readMatch(page))!;
    await press(page, 12);
    await expect.poll(async () => {
      const current = (await readMatch(page))!;
      return current.finished || current.piecesPlaced > prior.piecesPlaced;
    }).toBe(true);
  }
  expect((await readMatch(page))!.finished).toBe(true);
  const terminal = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
  const stats = page.getByRole('region', { name: 'Player statistics', exact: true });
  const restart = page.getByRole('button', { name: 'Play again', exact: true });
  await expect(stats).toBeFocused();
  await expect(stats).toContainText('Score');
  await expect(restart).toBeVisible();
  await expect(restart).not.toBeFocused();
  // The same button that dropped the last piece, pressed straight after the game ended.
  await press(page, 12);
  await press(page, 0);
  await expect(stats).toBeFocused();
  await expect(restart).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
  await page.screenshot({ path: testInfo.outputPath('results-score-focus-320.png') });
  // Restarting still takes a deliberate move to the control.
  await downTo(page, 'Play again');
  await press(page, 0);
  await waitForPiece(page);
  await expect.poll(async () => (await readMatch(page))!.finished).toBe(false);
});

test('Tactics controller starts turns, drops and holds, and yields to the pause menu', async ({ page }) => {
  await installPad(page);
  await openApp(page);
  await startLocalTactics(page);
  const dialog = page.getByRole('dialog');
  const status = tacticsStatus(page);
  // Either player may be drawn to open; the rest of the game alternates from there.
  const opener = dialog.getByRole('heading', { name: /^Pass to P[12]$/ });
  await expect(opener).toBeVisible();
  const first = (await opener.textContent())!.slice('Pass to '.length);
  const second = first === 'P1' ? 'P2' : 'P1';
  await expect(dialog.getByRole('button', { name: 'Start turn', exact: true })).toBeFocused();
  await press(page, 0);
  await expect(dialog).toHaveCount(0);
  await expect(status).toHaveText(`${first}'s turn`);
  // The Confirm that closed the hand-over must not reach the board as a drop or turn.
  await expect(page.getByText('Turns left', { exact: true }).locator('xpath=following-sibling::*[1]')).toHaveText('10');

  const hold = page.getByRole('button', { name: /^Hold: / });
  const market = page.getByRole('button', { name: /^Market piece / });
  await expect(hold).toHaveAttribute('aria-pressed', 'false');
  await press(page, 4);
  await expect(hold).toHaveAttribute('aria-pressed', 'true');
  // The left trigger plays the other market piece instead; the right one cycles Build, Blow and Burn.
  await press(page, 6);
  await expect(market.nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(hold).toHaveAttribute('aria-pressed', 'false');
  const action = page.locator('[data-tactics-action]');
  await press(page, 7);
  await expect(action).toHaveAttribute('data-tactics-action', 'blow');
  await press(page, 7);
  await expect(action).toHaveAttribute('data-tactics-action', 'burn');
  await press(page, 7);
  await expect(action).toHaveAttribute('data-tactics-action', 'build');
  await press(page, 4);
  await expect(hold).toHaveAttribute('aria-pressed', 'true');

  // Menu opens the pause overlay, which then owns the controller; Up there is navigation, not a drop.
  await press(page, 9);
  const paused = page.getByRole('heading', { name: 'Paused', exact: true });
  await expect(paused).toBeVisible();
  await press(page, 12);
  await press(page, 1);
  await expect(paused).toHaveCount(0);
  await expect(status).toHaveText(`${first}'s turn`);
  await expect(hold).toHaveAttribute('aria-pressed', 'true');

  await press(page, 12);
  await expect(dialog.getByRole('heading', { name: `Pass to ${second}`, exact: true })).toBeVisible();
  await press(page, 0);
  await expect(status).toContainText(`${second}'s turn`);
  await press(page, 12);
  await expect(dialog.getByRole('heading', { name: `Pass to ${first}`, exact: true })).toBeVisible();
  await expect(page.getByText('Turns left', { exact: true }).locator('xpath=following-sibling::*[1]')).toHaveText('9');
});

test('local completed replay controller watches, seeks and returns to the results, then Single Player', { tag: '@real-countdown' }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await installPad(page);
  await page.goto('/?e2e=1');
  await startSolo(page);
  await finishMatch(page);
  const terminal = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
  const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
  await page.getByRole('button', { name: 'Play again', exact: true }).focus();
  await press(page, 13);
  await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
  await press(page, 0);
  const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
  await expect(slider).toBeEnabled();
  await slider.focus();
  await stickSequence(page, [{ horizontal: 0.8, vertical: 0 }, { horizontal: 0, vertical: 0 }]);
  await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
  await press(page, 14);
  await expect.poll(async () => (await readMatch(page))?.tick).toBe(0);
  expect((await readMatch(page))?.localPlayerId).toBeNull();
  await expectCanvasPixels(page);
  await press(page, 1);
  await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
  await expect.poll(() => page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
  await press(page, 1);
  await expect(page.getByRole('heading', { name: 'Single Player', exact: true })).toBeVisible();
  await expect(page.locator('[data-solo-mode="marathon"]')).toBeFocused();
  expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
});

for (const input of ['D-pad', 'analog stick'] as const) {
  test(`Cosmic solo ${input} selects, drops, pauses and resumes at 320px`, { tag: '@real-countdown' }, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await installPad(page);
    await page.goto('/?e2e=1');
    await expect(page.getByRole('button', { name: /Single Player/ })).toBeVisible();
    await press(page, 0);
    await expect(page.locator('button[aria-describedby="solo-marathon-eligibility"]')).toBeFocused();
    for (const mode of ['sprint', 'ultra', 'blitz', 'cosmic']) {
      if (input === 'D-pad') await press(page, 13);
      else await stickSequence(page, [{ horizontal: 0, vertical: 0.8 }, { horizontal: 0, vertical: 0 }]);
      await expect(page.locator(`[data-solo-mode="${mode}"]`)).toBeFocused();
    }
    const cosmic = page.locator('button[aria-describedby="solo-cosmic-eligibility"]');
    await expect(cosmic).toBeFocused();
    await expect(cosmic).toHaveAccessibleDescription('Unranked: Online mode is required before starting.');
    await expect(cosmic).toBeInViewport();
    expect((await cosmic.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await press(page, 0);
    await waitForPiece(page);
    await waitForTick(page);
    expect(await page.evaluate(() => window.__neonfall!.snapshot!.gameMode)).toBe('cosmic');
    const before = (await readMatch(page))!;
    await press(page, 14);
    await expect.poll(async () => (await readMatch(page))!.active!.x).toBeLessThan(before.active!.x);
    await press(page, 12);
    await expect.poll(async () => (await readMatch(page))!.piecesPlaced).toBeGreaterThan(before.piecesPlaced);
    await press(page, 9);
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription('Unranked: Online mode is required before starting.');
    const paused = (await readMatch(page))!.tick;
    await press(page, 1);
    await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(paused);
    await expectCanvasPixels(page);
    await page.screenshot({ path: testInfo.outputPath(`cosmic-${input.replace(' ', '-')}-320.png`) });
  });
}

for (const width of [320, 1440]) for (const input of ['D-pad', 'analog stick'] as const) {
  test(`localized Settings ${input} keeps focus and adjusts sliders at ${width}px`, { tag: '@real-countdown' }, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await installPad(page);
    await page.goto('/?e2e=1');
    const direction = async (action: 'up' | 'down' | 'left' | 'right') => {
      if (input === 'D-pad') await press(page, { up: 12, down: 13, left: 14, right: 15 }[action]);
      else await stickSequence(page, [
        { horizontal: action === 'left' ? -0.8 : action === 'right' ? 0.8 : 0, vertical: action === 'up' ? -0.8 : action === 'down' ? 0.8 : 0 },
        { horizontal: 0, vertical: 0 },
      ]);
    };
    await page.getByRole('button', { name: 'Settings', exact: true }).focus();
    await press(page, 0);
    const entry = (section: string) => page.locator(`[data-settings-section="${section}"]`);
    await expect(entry('general')).toBeFocused();
    await press(page, 0);
    const language = page.locator('#language');
    await expect(language).toBeFocused();
    for (const labels of [
      { language: 'fr', heading: 'Paramètres', standard: 'Standard (SRS)', clockwise: 'Horaire', drop: 'Vitesse de descente' },
      { language: 'ja', heading: '設定', standard: '標準（SRS）', clockwise: '右回転', drop: 'ソフトドロップ速度' },
      { language: 'ru', heading: 'Настройки', standard: 'Стандарт (SRS)', clockwise: 'По часовой', drop: 'Скорость спуска' },
    ]) {
      await direction('right');
      await expect(language).toHaveValue(labels.language);
      await expect(language).toBeFocused();
      await expect(page.getByRole('heading', { name: labels.heading, exact: true })).toBeVisible();
      await press(page, 1);
      await expect(entry('general')).toBeFocused();
      await direction('down');
      await expect(entry('gameplay')).toBeFocused();
      await press(page, 0);
      await expect(page.getByRole('button', { name: labels.standard, exact: true })).toBeFocused();
      await direction('down');
      const drop = page.getByRole('slider', { name: labels.drop, exact: true });
      await expect(drop).toBeFocused();
      await direction('right');
      await expect(drop).toHaveValue('21');
      await direction('left');
      await expect(drop).toHaveValue('20');
      await press(page, 1);
      await expect(entry('gameplay')).toBeFocused();
      await direction('down');
      await expect(entry('controls')).toBeFocused();
      await press(page, 0);
      await expect(page.getByRole('button', { name: labels.clockwise, exact: true })).toBeFocused();
      await press(page, 1);
      await expect(entry('controls')).toBeFocused();
      await direction('up');
      await direction('up');
      await expect(entry('general')).toBeFocused();
      await expect(page.locator('[data-pad-focus]')).toHaveCount(1);
      await page.screenshot({ path: testInfo.outputPath(`language-${labels.language}-${input.replace(' ', '-')}-${width}.png`) });
      await press(page, 0);
      await expect(language).toBeFocused();
    }
    await direction('left');
    await expect(language).toHaveValue('ja');
    await direction('left');
    await expect(language).toHaveValue('fr');
    await direction('left');
    await expect(language).toHaveValue('en');
    await press(page, 1);
    await expect(entry('general')).toBeFocused();
    await press(page, 1);
    await expect(page.getByRole('button', { name: /Single Player/ })).toBeVisible();
  });
}

test('online recovery controller reaches Rejoin above the directory and reclaims its pilot', { tag: '@real-countdown' }, async ({ page, browser }) => {
  await installPad(page);
  const keeper = await browser.newPage({ serviceWorkers: 'block' });
  try {
    const code = await hostRoom(keeper, 'PadKeeper');
    await joinRoom(page, 'PadPilot', code, true);
    await startRoom(keeper, [page]);
    await waitForPiece(page);
    const matchId = (await readMatch(page))!.matchId;
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.getByRole('button', { name: 'Leave match', exact: true }).click();
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await openOnlineRoomSetup(page, 'PadPilot', true);
    await press(page, 12);
    const rejoin = page.getByRole('button', { name: 'Rejoin room', exact: true });
    await expect(rejoin).toBeFocused();
    expect((await rejoin.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await press(page, 13);
    await expect(page.getByRole('combobox', { name: 'Room type', exact: true })).toBeFocused();
    await press(page, 12);
    await expect(rejoin).toBeFocused();
    await expect(page.locator('[data-pad-focus]')).toHaveCount(1);
    await press(page, 0);
    await waitForPiece(page);
    const before = (await readMatch(page, 'p2'))!;
    expect(before.matchId).toBe(matchId);
    expect(before.localPlayerId).toBe('p2');
    await press(page, 12);
    await expect.poll(async () => (await readMatch(page, 'p2'))!.piecesPlaced).toBeGreaterThan(before.piecesPlaced);
    await expectCanvasPixels(page);
  } finally { await keeper.close(); }
});

for (const width of [320, 1440]) for (const input of ['D-pad', 'analog stick'] as const) {
  test(`lobby feedback ${input} reaches every phrase and safely transfers held Confirm at ${width}px`, { tag: '@real-countdown' }, async ({ page, browser }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await installPad(page);
    const peer = await browser.newPage({ serviceWorkers: 'block' });
    const sent: ClientMessage[] = [];
    observeClientFrames(page, (message) => {
      if (message.type === 'lobbyFeedback') sent.push(message);
    });
    const direction = async (action: 'up' | 'down' | 'left' | 'right') => {
      if (input === 'D-pad') await press(page, { up: 12, down: 13, left: 14, right: 15 }[action]);
      else await stickSequence(page, [
        { horizontal: action === 'left' ? -0.8 : action === 'right' ? 0.8 : 0,
          vertical: action === 'up' ? -0.8 : action === 'down' ? 0.8 : 0 },
        { horizontal: 0, vertical: 0 },
      ]);
    };
    try {
      const code = await hostRoom(page, 'PadHost');
      await joinRoom(peer, 'PadPeer', code);
      await page.bringToFront();
      const say = page.getByRole('button', { name: 'Say', exact: true });
      const inviteRow = /^(Copy invite link|Share)$/;
      const canShare = await page.getByRole('button', { name: 'Share', exact: true }).count() > 0;
      await direction('down');
      await expect(page.locator(':focus')).toHaveText(inviteRow);
      await direction('down');
      await expect(say).toBeFocused();
      if (width === 320 && input === 'D-pad') {
        const codeButton = page.getByRole('button', { name: code, exact: true });
        await direction('up');
        await expect(page.locator(':focus')).toHaveText(inviteRow);
        await direction('up');
        await expect(codeButton).toBeFocused();
        for (let step = 0; step < (canShare ? 3 : 2); step++) await page.keyboard.press('Tab');
        await expect(say).toBeFocused();
        await direction('down');
        await expect(page.getByRole('button', { name: `Kick ${guestTag('PadPeer')}`, exact: true })).toBeFocused();
        await expect(page.locator('[data-pad-focus]')).toHaveCount(1);
        await page.keyboard.press('Shift+Tab');
        await expect(say).toBeFocused();
      }
      await button(page, 0, true);
      const dialog = await expectLobbyFeedbackChoices(page);
      await expect(dialog.getByRole('button', { name: 'Hi!', exact: true })).toBeFocused();
      const route: readonly (readonly ['up' | 'down' | 'left' | 'right', number])[] = width === 320
        ? [['right', 1], ['down', 3], ['left', 2], ['down', 4], ['right', 5], ['down', 7], ['left', 6], ['down', 8]]
        : [['right', 1], ['right', 2], ['down', 5], ['left', 4], ['left', 3], ['down', 6], ['right', 7], ['right', 8]];
      for (const [action, index] of route) {
        await direction(action);
        const choice = dialog.getByRole('button', { name: LOBBY_FEEDBACK_PHRASES[index], exact: true });
        await expect(choice).toBeFocused();
        expect(await choice.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe('none');
      }
      expect(sent).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath(`lobby-feedback-${input.replace(' ', '-')}-${width}.png`) });
      for (let row = 0; row < (width === 320 ? 5 : 3); row++) await direction('up');
      await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
      await press(page, 1);
      await expect(dialog).toHaveCount(0);
      await expect(say).toBeFocused();
      expect(sent).toEqual([]);
      await button(page, 0, false);
      await press(page, 0);
      await expect(dialog.getByRole('button', { name: 'Hi!', exact: true })).toBeFocused();
      await press(page, 0);
      await expect(say).toBeFocused();
      await expect(peer.getByRole('status', { name: `${guestTag('PadHost')} feedback`, exact: true })).toHaveText(`${guestTag('PadHost')}: Hi!`);
      expect(sent).toHaveLength(1);
      await press(page, 0);
      await expect(dialog).toBeVisible();
      await press(page, 9);
      await expect(dialog).toHaveCount(0);
      await expect(say).toBeFocused();
      await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Ready', exact: true })).toBeVisible();
      expect(sent).toHaveLength(1);
    } finally {
      await button(page, 0, false);
      await peer.close();
    }
  });
}

for (const width of [320, 1440]) for (const gameMode of ['marathon', 'cosmic', 'architect'] as const) {
  test(`ordinary ${gameMode} replay controller enters, seeks and restores the selected board at ${width}px`, { tag: '@real-countdown' }, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await installPad(page);
    await presetOnline(page, 'ReplayPad');
    const replay = await mockLeaderboardWinnerReplay(page, gameMode, 'coopStandard');
    await page.goto('/?e2e=1');
    await page.getByRole('button', { name: 'Leaderboard', exact: true }).focus();
    await press(page, 0);
    await expect(page.getByRole('button', { name: 'Marathon', exact: true })).toBeFocused();
    if (gameMode !== 'marathon') {
      for (let step = 0; step < (gameMode === 'architect' ? 5 : 4); step++) await press(page, 15);
      await expect(page.getByRole('button', { name: gameMode === 'architect' ? 'Architect' : 'Cosmic', exact: true })).toBeFocused();
      await press(page, 0);
    }
    await press(page, 13);
    const scope = page.getByRole('combobox', { name: 'Match type', exact: true });
    await expect(scope).toBeFocused();
    await press(page, 15);
    await expect(scope).toHaveValue('coopStandard');
    await press(page, 13);
    const input = page.getByRole('combobox', { name: 'Input', exact: true });
    await expect(input).toBeFocused();
    await press(page, 15);
    await expect(input).toHaveValue('keyboard');
    await press(page, 13);
    await expect(page.getByRole('combobox', { name: 'Geometry', exact: true })).toBeFocused();
    const entry = page.getByRole('button', { name: /^Watch #1 replay/ });
    await expect(entry).toBeEnabled();
    await press(page, 13);
    await expect(entry).toBeFocused();
    await press(page, 0);
    await waitForTick(page);
    await expect(page.getByRole('button', { name: 'Pause replay', exact: true })).toBeFocused();
    if (gameMode === 'architect') {
      const menu = page.getByTestId('replay-menu-button');
      for (const closeButton of [1, 9]) {
        await menu.focus();
        await press(page, 0);
        await expect(page.getByTestId('replay-menu')).toBeVisible();
        const entered = (await readMatch(page))!.tick;
        await press(page, closeButton);
        await expect(page.getByTestId('replay-menu')).toHaveCount(0);
        await expect(menu).toBeFocused();
        await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(entered);
      }
      await page.getByRole('button', { name: 'Pause replay', exact: true }).focus();
    }
    await press(page, 9);
    const resume = page.getByRole('button', { name: 'Resume replay', exact: true });
    await expect(resume).toBeFocused();
    const paused = await readMatch(page);
    if (gameMode === 'architect') {
      const menu = page.getByTestId('replay-menu-button');
      for (const closeButton of [1, 9]) {
        await menu.focus();
        await press(page, 0);
        await expect(page.getByTestId('replay-menu')).toBeVisible();
        await expect(page.getByTestId('replay-menu').getByTestId('architect-details')).toHaveCount(1);
        await press(page, closeButton);
        await expect(page.getByTestId('replay-menu')).toHaveCount(0);
        await expect(menu).toBeFocused();
        await expect(resume).toBeEnabled();
        expect((await readMatch(page))!.tick).toBe(paused!.tick);
      }
      await resume.focus();
    }
    await press(page, 12);
    const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
    await expect(slider).toBeFocused();
    await stickSequence(page, [{ horizontal: 0.8, vertical: 0 }, { horizontal: 0, vertical: 0 }]);
    await expect(slider).toHaveValue(String(Math.min(paused!.tick + 300, replay.totalTicks)));
    await expect.poll(async () => (await readMatch(page))?.tick).toBe(Math.min(paused!.tick + 300, replay.totalTicks));
    if (gameMode === 'architect') {
      const expected = playMatchReplay({ ...leaderboardMatchReplay(replay), totalTicks: Math.min(paused!.tick + 300, replay.totalTicks) }).snapshot();
      expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => board.architect)))
        .toEqual(expected.boards.map((board) => board.architect));
    }
    expect((await readMatch(page))?.localPlayerId).toBeNull();
    await press(page, 13);
    await expect(Math.min(paused!.tick + 300, replay.totalTicks) === replay.totalTicks
      ? page.getByRole('button', { name: 'Restart replay', exact: true }) : resume).toBeFocused();
    if (gameMode === 'architect') {
      await slider.focus();
      await stickSequence(page, [{ horizontal: 0.8, vertical: 0 }, { horizontal: 0, vertical: 0 }]);
      await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
      const menu = page.getByTestId('replay-menu-button');
      for (const closeButton of [1, 9]) {
        await menu.focus();
        await press(page, 0);
        await expect(page.getByTestId('replay-menu')).toBeVisible();
        await press(page, closeButton);
        await expect(page.getByTestId('replay-menu')).toHaveCount(0);
        await expect(menu).toBeFocused();
        await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
        expect((await readMatch(page))!.tick).toBe(replay.totalTicks);
      }
    }
    await press(page, 1);
    await expect(entry).toBeFocused();
    await expect(scope).toHaveValue('coopStandard');
    await expect(input).toHaveValue('keyboard');
  });
}

test('Practice controller chooses a level, browses records and restores focus', async ({ page }) => {
  await installPad(page);
  await openApp(page);
  await expect(page.getByRole('button', { name: /Single Player/ })).toBeVisible();
  await press(page, 0);
  await expect(page.locator('[data-solo-mode="marathon"]')).toBeFocused();
  for (const mode of ['sprint', 'ultra', 'blitz', 'cosmic', 'architect', 'chill']) {
    await press(page, 13);
    await expect(page.locator(`[data-solo-mode="${mode}"]`)).toBeFocused();
  }
  const practice = page.getByRole('button', { name: /^Practice/ });
  await expect(practice).toBeFocused();
  await expect(practice).toHaveAccessibleDescription('Unranked: Practice has device-local records only.');
  await expect(page.locator('#solo-chill-eligibility')).toBeVisible();
  await press(page, 0);
  const slider = page.getByRole('slider', { name: 'Practice level' });
  await expect(slider).toBeFocused();
  for (let step = 0; step < 4; step++) await press(page, 15);
  await expect(slider).toHaveValue('5');
  await press(page, 13);
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Local records' })).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('dialog', { name: 'Practice records', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Practice record type' })).toHaveValue('solo');
  await press(page, 15);
  await press(page, 15);
  await expect(page.getByRole('dialog', { name: 'Chill records', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Chill record type' })).toHaveValue('coopExtended');
  await press(page, 1);
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Local records' })).toBeFocused();
  await press(page, 12);
  await expect(slider).toBeFocused();
  await press(page, 14);
  await expect(slider).toHaveValue('4');
  await press(page, 13);
  await press(page, 13);
  await press(page, 15);
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeFocused();
  await press(page, 0);
  await waitForTick(page);
  expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards[0].stats.level)).toBe(4);
  await expect(page.locator('[data-leaderboard]')).toHaveCount(0);
  await press(page, 9);
  await expect(page.getByText('Practice | Level 4', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription('Unranked: Practice has device-local records only.');
});

test('Chill controller lobby edits retain team assignments and add no CPU', async ({ page }) => {
  await installPad(page);
  await hostRoom(page, 'ChillPad');
  const teamWar = page.getByRole('button', { name: 'Team War 2v2', exact: true });
  await teamWar.click();
  await expect(teamWar).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('combobox', { name: 'Team A, lane 1', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Marathon', exact: true }).focus();
  await press(page, 15);
  await expect(page.getByRole('button', { name: 'Chill', exact: true })).toBeFocused();
  await press(page, 0);
  const slider = page.getByRole('slider', { name: 'Chill level' });
  await slider.focus();
  await press(page, 15);
  await expect(slider).toHaveValue('2');
  const team = page.getByRole('combobox', { name: 'Team A, lane 2', exact: true });
  await team.focus();
  await press(page, 15);
  await expect(team).toHaveValue('2');
  await expect(slider).toHaveValue('2');
  await expect(page.getByText('Players 1 / 4', { exact: true })).toBeVisible();
  await press(page, 1);
  await expect(page.getByRole('heading', { name: 'Host a room', exact: true })).toBeVisible();
  await press(page, 1);
  await expect(page.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
});

test('controller swaps Team War slots without adding a CPU', async ({ page }) => {
  await installPad(page);
  await hostRoom(page, 'Controller');
  await page.getByRole('button', { name: 'Co-op Wide', exact: true }).focus();
  await press(page, 15);
  const teamWar = page.getByRole('button', { name: 'Team War 2v2', exact: true });
  await expect(teamWar).toBeFocused();
  await press(page, 0);
  await expect(teamWar).toHaveAttribute('aria-pressed', 'true');
  const slot = page.getByRole('combobox', { name: 'Team A, lane 2', exact: true });
  await slot.focus();
  await press(page, 15);
  await expect(slot).toHaveValue('2');
  await expect(page.getByRole('combobox', { name: 'Team B, lane 1', exact: true })).toHaveValue('1');
  await expect(page.getByText('Players 1 / 4', { exact: true })).toBeVisible();
  await press(page, 13);
  await expect(page.getByRole('combobox', { name: 'Team B, lane 2', exact: true })).toBeFocused();
  await press(page, 1);
  await expect(page.getByRole('heading', { name: 'Host a room', exact: true })).toBeVisible();
  await press(page, 1);
  await expect(page.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
});

for (const width of [320, 1440]) for (const controls of ['D-pad', 'joystick'] as const) {
  test(`controller selects the shared versus leaderboard and returns to the menu with ${controls} at ${width}px`, { tag: '@real-countdown' }, async ({ page }) => {
    const navigate = async (buttonIndex: 12 | 13 | 14 | 15) => {
      if (controls === 'D-pad') {
        await press(page, buttonIndex);
        return;
      }
      await stickSequence(page, [
        { horizontal: buttonIndex === 14 ? -0.9 : buttonIndex === 15 ? 0.9 : 0,
          vertical: buttonIndex === 12 ? -0.9 : buttonIndex === 13 ? 0.9 : 0 },
        { horizontal: 0, vertical: 0 },
      ]);
    };
    await page.setViewportSize({ width, height: 900 });
    await installPad(page);
    await presetOnline(page, 'Controller');
    await openApp(page);
    await page.getByRole('button', { name: 'Leaderboard', exact: true }).click();
    const modes = page.getByRole('group', { name: 'Mode', exact: true });
    const marathon = modes.getByRole('button', { name: 'Marathon', exact: true });
    const sprint = modes.getByRole('button', { name: 'Sprint 40', exact: true });
    const scope = page.getByRole('combobox', { name: 'Match type', exact: true });
    await marathon.focus();
    if (controls === 'joystick') {
      await stickSequence(page, [{ horizontal: 0.15, vertical: 0 }, { horizontal: 0, vertical: 0 }]);
      await expect(marathon).toBeFocused();
    }
    await navigate(13);
    await expect(scope).toBeFocused();
    for (const value of ['coopStandard', 'coopWide', 'versus']) {
      await navigate(15);
      await expect(scope).toHaveValue(value);
    }
    await navigate(12);
    await expect(marathon).toBeFocused();
    await navigate(15);
    await expect(sprint).toBeFocused();
    await press(page, 0);
    await expect(sprint).toHaveAttribute('aria-pressed', 'true');
    await navigate(13);
    for (const value of ['war', 'powers', 'teamWar']) {
      await navigate(15);
      await expect(scope).toHaveValue(value);
    }
    await expect(marathon).toHaveAttribute('aria-pressed', 'true');
    await expect(modes.locator('button:disabled')).toHaveCount(3);
    await navigate(12);
    await expect(marathon).toBeFocused();
    await navigate(15);
    const cosmic = modes.getByRole('button', { name: 'Cosmic', exact: true });
    await expect(cosmic).toBeFocused();
    await press(page, 0);
    await expect(cosmic).toHaveAttribute('aria-pressed', 'true');
    await navigate(15);
    const architect = modes.getByRole('button', { name: 'Architect', exact: true });
    await expect(architect).toBeFocused();
    await press(page, 0);
    await expect(architect).toHaveAttribute('aria-pressed', 'true');
    await navigate(14);
    await expect(cosmic).toBeFocused();
    await navigate(14);
    await expect(marathon).toBeFocused();
    await press(page, 0);
    await expect(marathon).toHaveAttribute('aria-pressed', 'true');
    await navigate(13);
    await expect(scope).toBeFocused();
    await navigate(14);
    await expect(scope).toHaveValue('powers');
    await navigate(12);
    await navigate(15);
    await expect(sprint).toBeFocused();
    await press(page, 0);
    await expect(sprint).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('Loading\u2026')).toBeHidden();
    await navigate(13);
    await expect(scope).toBeFocused();
    await navigate(13);
    const input = page.getByRole('combobox', { name: 'Input', exact: true });
    await expect(input).toBeFocused();
    for (const value of ['keyboard', 'touch', 'gamepad', 'unknown']) {
      await navigate(15);
      await expect(input).toHaveValue(value);
    }
    await navigate(13);
    const geometry = page.getByRole('combobox', { name: 'Geometry', exact: true });
    await expect(geometry).toBeFocused();
    for (const value of ['planar', 'projected3d']) {
      await navigate(15);
      await expect(geometry).toHaveValue(value);
    }
    await navigate(12);
    await expect(input).toBeFocused();
    await navigate(14);
    await expect(input).toHaveValue('gamepad');
    await navigate(13);
    await navigate(14);
    await navigate(14);
    await expect(geometry).toHaveValue('all');
    await expect(page.locator('[data-pad-focus]')).toHaveCount(1);
    await test.step('the standings panel releases the stick at its end', async () => {
      const panel = page.locator('[data-pad-scroll]');
      await panel.focus();
      await expect(panel).toBeFocused();
      await panel.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        for (let node = element.parentElement; node; node = node.parentElement) node.scrollTop = node.scrollHeight;
      });
      await navigate(13);
      await expect(page.getByRole('button', { name: 'Back', exact: true })).toBeFocused();
      await navigate(12);
      await expect(panel).toBeFocused();
      await expect(page.locator('[data-pad-focus]')).toHaveCount(1);
    });
    await press(page, 1);
    await expect(page.getByRole('button', { name: 'Leaderboard', exact: true })).toBeVisible();
  });
}

test('stable rotation: controller selects the mode and keeps Z columns aligned', async ({ page }) => {
  await installPad(page);
  await openApp(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await openSettingsSection(page, 'gameplay');
  const modes = page.getByRole('group', { name: 'Rotation mode' });
  await modes.getByRole('button', { name: 'Standard (SRS)', exact: true }).focus();
  await press(page, 15);
  const stable = modes.getByRole('button', { name: 'Stable alignment', exact: true });
  await expect(stable).toBeFocused();
  await press(page, 0);
  await expect(stable).toHaveAttribute('aria-pressed', 'true');
  await press(page, 1);
  await expect(page.locator('[data-settings-section="gameplay"]')).toBeFocused();
  await press(page, 1);
  await startMarathonWithSeed(page, 2);
  await waitForTick(page);
  const columns: number[][] = [];
  for (let turn = 1; turn <= 3; turn++) {
    await press(page, 0);
    await expect.poll(async () => (await readMatch(page))?.active?.rotation).toBe(turn);
    const active = (await readMatch(page))!.active!;
    expect(active.type).toBe('Z');
    columns.push(pieceCells('Z', active.rotation as Rotation).map((cell) => active.x + cell.x).sort());
  }
  expect(columns[2]).toEqual(columns[0]);
});

async function expectStopped(page: Page) {
  const stopped = (await readMatch(page))!;
  expect(stopped.active).not.toBeNull();
  await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(stopped.tick + 30);
  expect((await readMatch(page))?.active?.x).toBe(stopped.active!.x);
}

test.describe('D-pad ownership of each piece', () => {
  for (const nextPiece of ['hard drop', 'Hold'] as const) {
    test(`ignores stick drift after D-pad release and re-arms on ${nextPiece}`, async ({ page }) => {
      await installPad(page);
      await openApp(page, { seed: true });
      await startSolo(page);
      await stick(page, 0, 0);
      const opening = (await readMatch(page))!;
      await button(page, 15, true);
      await stick(page, -0.8, 0);
      await button(page, 15, false);
      await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(opening.active!.x + 1);
      await expectStopped(page);
      for (const value of [0, 0.8, -0.8]) {
        await stick(page, value, 0);
      }
      expect((await readMatch(page))?.active?.x).toBe(opening.active!.x + 1);

      await press(page, nextPiece === 'Hold' ? 4 : 12);
      if (nextPiece === 'Hold') {
        await expect.poll(async () => (await readMatch(page))?.hold).not.toBeNull();
      } else {
        await expect.poll(async () => (await readMatch(page))?.piecesPlaced ?? 0).toBeGreaterThan(opening.piecesPlaced);
      }
      await waitForPiece(page);
      const next = (await readMatch(page))!;
      await expectStopped(page);
      await stick(page, 0, 0);
      await stick(page, -0.8, 0);
      await stick(page, 0, 0);
      await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(next.active!.x - 1);
      await expectStopped(page);
    });
  }

  test('retains D-pad ownership through pause but resets it for a restarted game', async ({ page }) => {
    await installPad(page);
    await openApp(page, { seed: true });
    await startSolo(page);
    await press(page, 15);
    await stick(page, -0.8, 0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
    await stick(page, 0, 0);
    await resumeMatch(page);
    await stick(page, -0.8, 0);
    await expectStopped(page);
    await page.keyboard.press('KeyR');
    await waitForPiece(page);
    await expectStopped(page);
    const next = (await readMatch(page))!;
    await stick(page, 0, 0);
    await stick(page, 0.8, 0);
    await stick(page, 0, 0);
    await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(next.active!.x + 1);
  });

  test('stops D-pad steering with a drifting stick during an online match', async ({ page, browser }) => {
    const guest = await browser.newPage();
    try {
      await installPad(page);
      const code = await hostRoom(page, 'DpadHost');
      await joinRoom(guest, 'DpadGuest', code);
      await startRoom(page, [guest]);
      await waitForPiece(page);
      await stick(page, 0, 0);
      const opening = (await readMatch(page))!;
      await button(page, 15, true);
      await stick(page, -0.8, 0);
      await button(page, 15, false);
      await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(opening.active!.x + 1);
      await expectStopped(page);
    } finally {
      await guest.close();
    }
  });

  test('another local player spawning does not release this piece to stick drift', async ({ page }) => {
    await installPad(page, 2);
    await openApp(page, { seed: true });
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Local/ }).click();
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await waitForPiece(page);
    await press(page, 15);
    await stick(page, -0.8, 0);
    const stopped = (await readMatch(page))!;
    await press(page, 12, 1);
    await expect.poll(() => page.evaluate(() =>
      window.__neonfall?.snapshot?.boards[1]?.pilots[0]?.stats.piecesPlaced ?? 0,
    )).toBeGreaterThan(0);
    await stick(page, 0, 0);
    await stick(page, -0.8, 0);
    await expectStopped(page);
    expect((await readMatch(page))?.active?.x).toBe(stopped.active!.x);
  });

  test('a held D-pad carries into the next piece without giving drift control', async ({ page }) => {
    await installPad(page);
    await openApp(page, { seed: true });
    await startSolo(page);
    const opening = (await readMatch(page))!;
    await button(page, 15, true);
    await stick(page, -0.8, 0);
    await press(page, 12);
    await expect.poll(async () => (await readMatch(page))?.piecesPlaced ?? 0).toBeGreaterThan(opening.piecesPlaced);
    await expect.poll(async () => (await readMatch(page))?.active?.x ?? 0).toBeGreaterThan(opening.active!.x);
    await button(page, 15, false);
    await expectStopped(page);
  });
});

async function downTo(page: Page, name: string | RegExp) {
  const target = page.getByRole('button', { name, exact: true });
  // Results open on a scrolling statistics panel, so the first presses spend themselves on it.
  for (let attempt = 0; attempt < 60; attempt++) {
    if (
      await target.evaluateAll((elements) =>
        elements.some((element) => element === document.activeElement),
      )
    )
      return;
    await press(page, 13);
  }
  await expect(target).toBeFocused();
}

/** From the Settings list, which opens on General, into the Controls section. */
async function openControlsWithPad(page: Page) {
  await expect(page.locator('[data-settings-section="general"]')).toBeFocused();
  await press(page, 13);
  await press(page, 13);
  await expect(page.locator('[data-settings-section="controls"]')).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('button', { name: 'Clockwise', exact: true })).toBeFocused();
}

for (const width of [320, 1440]) {
  test(`the separate legal page supports controller scrolling and return focus at ${width}px`, { tag: '@real-countdown' }, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await installPad(page);
    await openApp(page);
    const about = page.getByRole('button', { name: 'About', exact: true });
    const entry = page.getByRole('button', { name: 'Terms & legal notice', exact: true });
    const title = page.getByRole('heading', { name: 'Terms & legal notice', exact: true });
    await downTo(page, 'About');
    await press(page, 0);
    await expect(entry).toBeFocused();
    await expect(entry).toBeInViewport();
    await press(page, 0);
    await expect(title).toBeFocused();
    await expect(page.getByRole('article')).toHaveCount(2);
    const beforeScroll = (await title.boundingBox())!.y;
    await press(page, 13);
    await expect.poll(async () => (await title.boundingBox())!.y).toBeLessThan(beforeScroll);
    const beforeStick = (await title.boundingBox())!.y;
    await page.evaluate(async () => {
      const pad = navigator.getGamepads()[0];
      for (const vertical of [0.8, 0]) {
        if (pad) Object.assign(pad.axes, { 3: vertical });
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      }
    });
    await expect.poll(async () => (await title.boundingBox())!.y).toBeLessThan(beforeStick);
    await press(page, 15);
    const back = page.getByRole('button', { name: 'Back', exact: true });
    await expect(back).toBeFocused();
    await expect(back).toBeInViewport();
    await press(page, 0);
    await expect(entry).toBeFocused();
    await expect(entry).toBeInViewport();
    await expect(page.getByRole('article')).toHaveCount(0);
    const privacy = page.getByRole('button', { name: 'Privacy & data', exact: true });
    await stickSequence(page, [{ horizontal: 0, vertical: 0.8 }, { horizontal: 0, vertical: 0 }]);
    await expect(privacy).toBeFocused();
    await stickSequence(page, [{ horizontal: 0, vertical: -0.8 }, { horizontal: 0, vertical: 0 }]);
    await expect(entry).toBeFocused();
    await press(page, 13);
    await expect(privacy).toBeFocused();
    await press(page, 0);
    await expect(page.getByRole('heading', { name: 'Privacy & data', exact: true })).toBeFocused();
    await expect(page.getByRole('article')).toHaveCount(2);
    await press(page, 1);
    await expect(privacy).toBeFocused();
    await press(page, 13);
    await expect(page.getByRole('button', { name: 'Credits & licenses', exact: true })).toBeFocused();
    await press(page, 12);
    await expect(privacy).toBeFocused();
    await press(page, 12);
    await expect(entry).toBeFocused();
    await press(page, 0);
    await expect(title).toBeVisible();
    await press(page, 1);
    await expect(entry).toBeFocused();
    await expect(entry).toBeInViewport();
    await press(page, 1);
    await expect(about).toBeFocused();
    await expect(page.locator('[data-pad-focus]')).toHaveCount(1);
    await expect(page.getByRole('button', { name: /^Single Player/ })).toBeVisible();
  });
}

test('controller starts About on Server status while Online and returns to it', async ({ page }) => {
  await installPad(page);
  await openApp(page);
  await enableOnline(page);
  await page.locator('[data-about-entry]').focus();
  await press(page, 0);
  const entry = page.getByRole('button', { name: 'Server status', exact: true });
  await expect(entry).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('heading', { name: 'Server status', exact: true })).toBeVisible();
  await press(page, 1);
  await expect(entry).toBeFocused();
  await stickSequence(page, [{ horizontal: 0, vertical: 0.8 }, { horizontal: 0, vertical: 0 }]);
  await expect(page.getByRole('button', { name: 'Terms & legal notice', exact: true })).toBeFocused();
});

test('controller opens credits and restores main-menu focus', async ({ page }) => {
  await installPad(page);
  await openApp(page);
  const about = page.getByRole('button', { name: 'About', exact: true });
  const entry = page.getByRole('button', { name: 'Credits & licenses', exact: true });
  await downTo(page, 'About');
  await press(page, 0);
  await expect(page.getByRole('button', { name: 'Terms & legal notice', exact: true })).toBeFocused();
  await downTo(page, 'Credits & licenses');
  await expect(entry).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('heading', { name: 'Credits & licenses', exact: true })).toBeFocused();
  await press(page, 15);
  const notices = page.getByRole('button', { name: 'License notices', exact: true });
  await expect(notices).toBeFocused();
  await press(page, 0);
  const title = page.getByRole('heading', { name: 'License notices', exact: true });
  await expect(title).toBeFocused();
  await expect(page.getByRole('article', { name: 'Third-party license notices', exact: true })).toBeVisible();
  const beforeScroll = (await title.boundingBox())!.y;
  await press(page, 13);
  await expect.poll(async () => (await title.boundingBox())!.y).toBeLessThan(beforeScroll);
  await press(page, 15);
  await expect(page.getByRole('button', { name: 'Back', exact: true })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Back', exact: true })).toBeInViewport();
  await press(page, 0);
  await expect(notices).toBeFocused();
  await press(page, 0);
  await expect(title).toBeVisible();
  await press(page, 1);
  await expect(notices).toBeFocused();
  await press(page, 13);
  await expect(page.getByRole('button', { name: 'Back', exact: true })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Back', exact: true })).toBeInViewport();
  await press(page, 0);
  await expect(entry).toBeFocused();
  await press(page, 1);
  await expect(about).toBeFocused();
  await expect(page.getByRole('button', { name: /^Single Player/ })).toBeVisible();
});

async function openOnlineWithPad(page: Page, { savedRoom = false, hosting = true }: { savedRoom?: boolean; hosting?: boolean } = {}) {
  await installPad(page);
  await presetOnline(page);
  await openApp(page);
  await press(page, 13);
  await press(page, 0);
  await press(page, 13);
  await press(page, 0);
  const filter = page.getByRole('combobox', { name: 'Room type', exact: true });
  await expect(filter).toBeFocused();
  const rejoin = page.getByRole('button', { name: 'Rejoin room', exact: true });
  await expect(rejoin).toHaveCount(savedRoom ? 1 : 0);
  if (savedRoom) {
    await expect(rejoin).toBeEnabled();
    await press(page, 12);
    await expect(rejoin).toBeFocused();
    await press(page, 13);
    await expect(filter).toBeFocused();
  }
  if (!hosting) return;
  const host = page.getByRole('button', { name: 'Host a room', exact: true });
  await expect(page.getByRole('button', { name: 'Refresh rooms', exact: true })).toBeEnabled();
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await host.evaluate(element => element === document.activeElement)) break;
    await press(page, 12);
  }
  await expect(host).toBeFocused();
  await press(page, 0);
  const visibility = page.getByRole('group', { name: 'Room visibility', exact: true });
  await expect(visibility.getByRole('button', { name: 'Public', exact: true })).toBeFocused();
  await expect(visibility.getByRole('button', { name: 'Public', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // Public is preselected; these flows host an unlisted room so the shared directory stays quiet.
  await press(page, 15);
  await expect(visibility.getByRole('button', { name: 'Private', exact: true })).toBeFocused();
  await press(page, 0);
  await expect(visibility.getByRole('button', { name: 'Private', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await press(page, 13);
  await expect(page.getByRole('button', { name: 'Create room' })).toBeFocused();
}

async function focusRoomCodeWithPad(page: Page) {
  await press(page, 13);
  await expect(page.getByRole('button', { name: 'Sort by Room', exact: true })).toBeFocused();
  const back = page.getByRole('button', { name: 'Back', exact: true });
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await page.locator('#code').evaluate(element => element === document.activeElement)) break;
    // A public room listed by a concurrent test puts its right-hand Watch button nearer Back than the code field.
    await press(page, await back.evaluate(element => element === document.activeElement) ? 12 : 13);
  }
  await expect(page.locator('#code')).toBeFocused();
}

async function enterCode(page: Page, code: string) {
  await focusRoomCodeWithPad(page);
  await press(page, 0);
  for (const [position, character] of [...code].entries()) {
    if (position > 0) await press(page, 15);
    const index = ROOM_CODE_ALPHABET.indexOf(character);
    const forwards = index <= ROOM_CODE_ALPHABET.length / 2;
    const count = forwards ? index : ROOM_CODE_ALPHABET.length - index;
    for (let step = 0; step < count; step++) await press(page, forwards ? 12 : 13);
  }
  await button(page, 0, true);
  await expect(page.getByRole('button', { name: 'Join', exact: true })).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Online Play' })).toBeVisible();
  await button(page, 0, false);
}

test('controller starts solo and can pause and resume without carried buttons', async ({
  page,
}) => {
  await installPad(page);
  await openApp(page, { seed: true });
  await press(page, 0);
  await expect(page.locator('button[aria-describedby="solo-marathon-eligibility"]')).toBeVisible();
  await press(page, 0);
  await waitForPiece(page);
  await button(page, 9, true);
  await expect(page.getByRole('button', { name: /^Resume$/ })).toBeVisible();
  await button(page, 9, false);
  await press(page, 9);
  await expect(page.getByRole('button', { name: /^Resume$/ })).toBeHidden();
  await press(page, 9);
  await press(page, 1);
  await expect(page.getByRole('button', { name: /^Resume$/ })).toBeHidden();
});

test('controller starts on Retry whenever a ranked start cannot reach the leaderboard', async ({ page }, testInfo) => {
  await installPad(page);
  await page.route((url) => url.pathname === '/account/run-tickets', (route) => route.abort('failed'));
  await openApp(page);
  await enableOnline(page);
  await signIn(page, testInfo.testId);
  const marathon = page.locator('button[aria-describedby="solo-marathon-eligibility"]');
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  const unranked = page.getByRole('button', { name: 'Play unranked', exact: true });
  await press(page, 0);
  await expect(marathon).toBeVisible();
  await press(page, 0);
  await expect(retry).toBeFocused();
  await press(page, 13);
  await expect(unranked).toBeFocused();
  await press(page, 13);
  await expect(page.getByRole('button', { name: 'Back', exact: true })).toBeFocused();
  await press(page, 12);
  await expect(unranked).toBeFocused();
  await press(page, 1);
  // Back returns to Single Player with the mode that was started focused.
  await expect(marathon).toBeFocused();
  await press(page, 0);
  await expect(retry).toBeFocused();
  await press(page, 13);
  await expect(unranked).toBeFocused();
  await press(page, 0);
  await waitForPiece(page);
  await press(page, 9);
  await expect(page.getByRole('heading', { name: 'Paused', exact: true }))
    .toHaveAccessibleDescription('Unranked: the leaderboard server could not be reached when this game started.');
});

test('controller changes both pause audio switches and resumes', async ({ page }) => {
  await installPad(page);
  await openApp(page);
  await press(page, 0);
  await press(page, 0);
  await waitForPiece(page);
  await press(page, 9);
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeFocused();
  const effects = page.getByRole('switch', { name: 'Sound effects', exact: true });
  const music = page.getByRole('switch', { name: 'Music', exact: true });
  const effectsBefore = await effects.isChecked();
  const musicBefore = await music.isChecked();
  await press(page, 12);
  await expect(effects).toBeFocused();
  await press(page, 0);
  await expect(effects).toBeChecked({ checked: !effectsBefore });
  await press(page, 12);
  await expect(music).toBeFocused();
  await press(page, 0);
  await expect(music).toBeChecked({ checked: !musicBefore });
  await press(page, 1);
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveCount(0);
  await press(page, 9);
  await expect(effects).toBeChecked({ checked: !effectsBefore });
  await expect(music).toBeChecked({ checked: !musicBefore });
});

test('controller adjusts settings, returns, and scrolls help', async ({ page }) => {
  await installPad(page);
  await openApp(page);
  await press(page, 13);
  await press(page, 13);
  await press(page, 15);
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeFocused();
  await press(page, 0);
  const entry = (section: string) => page.locator(`[data-settings-section="${section}"]`);
  await expect(entry('general')).toBeFocused();
  await press(page, 13);
  await expect(entry('gameplay')).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('button', { name: 'Standard (SRS)', exact: true })).toBeFocused();
  await press(page, 13);
  const slider = page.getByRole('slider', { name: 'Soft drop speed' });
  await expect(slider).toBeFocused();
  const before = Number(await slider.inputValue());
  await press(page, 15);
  await expect(slider).toHaveValue(String(before + 1));
  await press(page, 1);
  await expect(entry('gameplay')).toBeFocused();
  await press(page, 13);
  await expect(entry('controls')).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('button', { name: 'Clockwise', exact: true })).toBeFocused();
  await press(page, 1);
  await press(page, 13);
  await expect(entry('audio')).toBeFocused();
  await press(page, 0);
  await downTo(page, 'Oldies');
  await press(page, 14);
  await expect(page.getByRole('button', { name: 'Country', exact: true })).toBeFocused();
  await press(page, 15);
  await expect(page.getByRole('button', { name: 'Oldies', exact: true })).toBeFocused();
  await press(page, 15);
  const oriental = page.getByRole('button', { name: 'Oriental', exact: true });
  await expect(oriental).toBeFocused();
  await press(page, 0);
  await expect(oriental).toHaveAttribute('aria-pressed', 'true');
  const music = page.locator('section').filter({ has: page.getByText('Music', { exact: true }) });
  await expect(music.getByRole('button', { name: 'On', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('slider', { name: 'Music volume', exact: true })).toHaveValue('25');
  await press(page, 1);
  await expect(entry('audio')).toBeFocused();
  await press(page, 1);
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeFocused();
  // Past Leaderboard, which sits between Settings and How to play.
  await press(page, 14);
  await press(page, 14);
  await press(page, 0);
  const helpTitle = page.getByRole('heading', { name: 'How to play', exact: true });
  await expect(helpTitle).toBeVisible();
  // The page opens on its topic list, so the controller starts on the first subject.
  await expect(page.locator('[data-help-topic="basics"]')).toBeFocused();
  for (const topic of ['solo', 'architect']) {
    await press(page, 13);
    await expect(page.locator(`[data-help-topic="${topic}"]`)).toBeFocused();
  }
  await press(page, 0);
  const guide = page.getByTestId('architect-guide');
  const guideHeading = guide.getByRole('heading', { name: 'Architect blueprints', exact: true });
  await expect(guideHeading).toBeFocused();
  const guideTop = (await guide.boundingBox())!.y;
  await press(page, 13);
  await expect.poll(async () => (await guide.boundingBox())!.y).toBeLessThan(guideTop);
  await expect(guide.locator('li')).toHaveCount(10);
  await expect(guide).toContainText('Mini T-spins and spins that clear nothing do not count.');
  await expect(guide).toContainText('any other line clear resets it.');
  await expect(guide).toContainText('There are no skips.');
  await press(page, 1);
  // Back climbs one level, returning to the entry that opened the guide.
  await expect(page.locator('[data-help-topic="architect"]')).toBeFocused();
  await expect(guide).toHaveCount(0);
  await press(page, 1);
  await expect(page.getByRole('button', { name: 'How to play', exact: true })).toBeFocused();
});

test('controller can rebind B and cancel capture without leaving settings', async ({ page }) => {
  await installPad(page);
  await openApp(page);
  await press(page, 13);
  await press(page, 13);
  await press(page, 15);
  await press(page, 0);
  await openControlsWithPad(page);
  await downTo(page, 'P1');
  await press(page, 15);
  await downTo(page, 'P1 controller');
  await press(page, 13);
  const binding = page.getByRole('button', { name: 'Move left controller', exact: true });
  await expect(binding).toBeFocused();
  await press(page, 0);
  await expect(binding).toHaveText('Press a button…');
  await press(page, 1);
  await expect(binding).toHaveText('B');
  await expect(binding).toBeFocused();
  await press(page, 0);
  await press(page, 8);
  await expect(binding).toHaveText('B');
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await press(page, 1);
  await expect(page.locator('[data-settings-section="controls"]')).toBeFocused();
  await press(page, 1);
  await expect(page.getByRole('heading', { name: 'Neonfall' })).toBeVisible();
});

test('controller claiming survives disconnect and releases held gameplay', async ({ page }) => {
  await installPad(page);
  await openApp(page);
  await page.evaluate(() => {
    Object.assign(navigator.getGamepads(), {
      1: {
        index: 1,
        mapping: 'standard',
        axes: [0, 0, 0, 0],
        buttons: Array.from({ length: 17 }, () => ({ pressed: false })),
      },
    });
  });
  await press(page, 13);
  await press(page, 13);
  await press(page, 15);
  await press(page, 0);
  await openControlsWithPad(page);
  await downTo(page, 'P1');
  await press(page, 15);
  await downTo(page, 'P1 controller');
  await press(page, 0);
  await press(page, 0, 1);
  await expect(page.getByRole('button', { name: 'P1 controller' })).toHaveText('Pad 2');
  await press(page, 1, 1);
  await expect(page.locator('[data-settings-section="controls"]')).toBeFocused();
  await press(page, 1, 1);
  await press(page, 12, 1);
  await press(page, 12, 1);
  await press(page, 0, 1);
  await press(page, 0, 1);
  await waitForPiece(page);
  const rotation = (await readMatch(page))!.active!.rotation;
  await press(page, 0);
  expect((await readMatch(page))!.active!.rotation).toBe(rotation);
  await press(page, 0, 1);
  await expect.poll(async () => (await readMatch(page))!.active!.rotation).not.toBe(rotation);
  const beforeMove = (await readMatch(page))!.active!.x;
  await button(page, 14, true, 1);
  await expect.poll(async () => (await readMatch(page))!.active!.x).toBe(beforeMove - 1);
  await page.evaluate(async () => {
    Object.assign(navigator.getGamepads(), { 1: null });
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  const released = (await readMatch(page))!;
  await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(released.tick + 30);
  expect((await readMatch(page))!.active!.x).toBe(released.active!.x);
});

test('controller creates, filters, joins and moderates a public room', { tag: '@serial' }, async ({ page, browser }) => {
  const guest = await browser.newPage();
  try {
    await openOnlineWithPad(page);
    await press(page, 12);
    await expect(page.getByRole('button', { name: 'Public', exact: true })).toBeFocused();
    await press(page, 0);
    await expect(page.getByRole('button', { name: 'Public', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Private', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await press(page, 13);
    await expect(page.getByRole('button', { name: 'Create room', exact: true })).toBeFocused();
    await press(page, 0);
    await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
    const name = await page.locator('h2').innerText();

    await openOnlineWithPad(guest, { hosting: false });
    await expect(guest.getByRole('heading', { name: 'Public Rooms', exact: true })).toBeVisible();
    await expect(guest.getByRole('heading', { name, exact: true })).toBeVisible();
    const filter = guest.getByRole('combobox', { name: 'Room type', exact: true });
    await expect(filter).toBeFocused();
    await press(guest, 15);
    await expect(filter).toHaveValue('versus');
    await press(guest, 13);
    await expect(guest.getByRole('button', { name: 'Sort by Room', exact: true })).toBeFocused();
    await press(guest, 15);
    await expect(guest.getByRole('button', { name: 'Sort by Type', exact: true })).toBeFocused();
    await press(guest, 15);
    const sortPlayers = guest.getByRole('button', { name: 'Sort by Players', exact: true });
    await expect(sortPlayers).toBeFocused();
    await press(guest, 0);
    await expect(sortPlayers.locator('..')).toHaveAttribute('aria-sort', 'ascending');
    await press(guest, 12);
    const capacity = guest.getByRole('combobox', { name: 'Max players', exact: true });
    await expect(capacity).toBeFocused();
    await press(guest, 15);
    await expect(capacity).toHaveValue('2');
    await expect(guest.getByRole('heading', { name: 'No rooms match these filters', exact: true })).toBeVisible();
    await press(guest, 14);
    await expect(capacity).toHaveValue('all');
    await press(guest, 13);
    await expect(guest.getByRole('button', { name: 'Sort by Type', exact: true })).toBeFocused();
    await press(guest, 15);
    await expect(sortPlayers).toBeFocused();
    await press(guest, 15);
    await expect(guest.getByRole('button', { name: 'Sort by Ping', exact: true })).toBeFocused();
    await press(guest, 13);
    await expect(guest.getByRole('button', { name: /^Join / })).toBeFocused();
    await press(guest, 0);
    await expect(guest.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();

    // Roles are self-service, so the host's row has no Watch button; the guest's row offers Kick.
    const kickName = `Kick ${guestTag('PlayerOne')} 2`;
    await downTo(page, kickName);
    const kick = page.getByRole('button', { name: kickName, exact: true });
    await expect(kick).toBeFocused();
    await press(page, 0);
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await press(page, 1);
    await expect(kick).toBeFocused();
    await press(page, 0);
    await press(page, 13);
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Kick player', exact: true })).toBeFocused();
    await press(page, 0);
    await expect(guest.getByRole('heading', { name: 'Public Rooms', exact: true })).toBeVisible();
    await expect(guest.getByRole('alert')).toContainText('cannot rejoin');
  } finally { await guest.close(); }
});

test('controller code editing cancels without changing the previous value', async ({ page }) => {
  await openOnlineWithPad(page, { hosting: false });
  await focusRoomCodeWithPad(page);
  await press(page, 0);
  await expect(page.locator('#code')).toHaveValue('AAAAAA');
  await press(page, 12);
  await press(page, 15);
  await press(page, 13);
  await expect(page.locator('#code')).toHaveValue('B9AAAA');
  await expect(page.locator('#code')).toHaveJSProperty('selectionStart', 1);
  await press(page, 1);
  await expect(page.locator('#code')).toHaveValue('');
  await expect(page.locator('#code')).toBeFocused();
  await press(page, 1);
  await expect(page.getByRole('heading', { name: 'Multiplayer', exact: true })).toBeVisible();
});

test('controller Confirm joins from an invite link and reaches the lobby invite controls', async ({ page, context }) => {
  const code = await hostRoom(page, 'InvPadHost');
  const guest = await context.newPage();
  try {
    await installPad(guest);
    await presetOnline(guest, 'InvitePad');
    await guest.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => undefined } });
    });
    await guest.goto(`/?e2e=1&renderer=null&join=${code}`);
    await expect(guest.locator('#code')).toHaveValue(code);
    await expect(guest.getByRole('button', { name: 'Join', exact: true })).toBeFocused();
    await press(guest, 0);
    await expect(guest.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
    await expect(guest.locator('button[title="Copy code"]')).toBeFocused();
    await press(guest, 13);
    const copyLink = guest.getByRole('button', { name: 'Copy invite link', exact: true });
    await expect(copyLink).toBeFocused();
    await press(guest, 0);
    await expect(guest.getByText('Invite link copied', { exact: true })).toBeVisible();
  } finally { await guest.close(); }
});

test('controllers host and join with defaults, adjust the lobby, and leave without pausing online', async ({
  page,
  context,
}) => {
  test.setTimeout(60_000);
  await openOnlineWithPad(page);
  await press(page, 0);
  await expect(page.getByRole('heading', { name: 'Lobby' })).toBeVisible();
  const code = (await page.locator('button[title="Copy code"]').innerText()).trim();
  const addBot = /^Add (Easy|Normal|Hard|Ace) bot$/;
  await downTo(page, addBot);
  const entered = await page.evaluate(() => document.activeElement?.getAttribute('data-add-bot'));
  await press(page, 13);
  const limit = page.getByRole('combobox', { name: 'Max players', exact: true });
  await expect(limit).toBeFocused();
  await press(page, 14);
  await expect(limit).toHaveValue('5');
  await expect(page.getByText('Players 1 / 5', { exact: true })).toBeVisible();
  await press(page, 15);
  await expect(limit).toHaveValue('6');
  // Up returns to the tier the controller left, not to whichever button scores nearest.
  await press(page, 12);
  await expect(page.locator(`[data-add-bot="${entered}"]`)).toBeFocused();
  // Left/Right step across the four tiers in place; only Confirm would add a CPU.
  await press(page, entered === 'easy' ? 15 : 14);
  const stepped = await page.evaluate(() => document.activeElement?.getAttribute('data-add-bot'));
  expect(stepped).toBeTruthy();
  expect(stepped).not.toBe(entered);
  await expect(page.getByText('Players 1 / 6', { exact: true })).toBeVisible();
  const guest = await context.newPage();
  await openOnlineWithPad(guest, { hosting: false });
  await enterCode(guest, code);
  await press(guest, 0);
  await expect(guest.getByRole('heading', { name: 'Lobby' })).toBeVisible();
  await expect(guest.getByText(guestTag('PlayerOne'), { exact: true })).toBeVisible();
  await expect(guest.getByText(`${guestTag('PlayerOne')} 2`, { exact: false })).toBeVisible();
  await downTo(guest, 'Ready');
  await press(guest, 0);
  await expect(guest.getByRole('button', { name: 'Not ready', exact: true })).toBeVisible();
  await downTo(page, 'Ready');
  await press(page, 0);
  await expect(page.getByRole('button', { name: 'Not ready', exact: true })).toBeVisible();
  await downTo(page, 'Start match');
  await press(page, 0);
  await waitForPiece(page);
  await waitForPiece(guest);
  const watcher = await context.newPage();
  await openOnlineWithPad(watcher, { savedRoom: true, hosting: false });
  await enterCode(watcher, code);
  await press(watcher, 0);
  await expect(watcher.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();
  await press(watcher, 9);
  await expect(watcher.getByRole('button', { name: 'Back to watching' })).toBeFocused();
  await expect(watcher.getByRole('button', { name: 'Stop watching' })).toBeVisible();
  await press(watcher, 1);
  await expect(watcher.getByRole('button', { name: 'Back to watching' })).toBeHidden();
  await watcher.close();
  await press(page, 9);
  await expect(page.getByRole('button', { name: 'Back to match' })).toBeFocused();
  const tick = (await readMatch(page))!.tick;
  const rotation = (await readMatch(page))!.active!.rotation;
  await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(tick);
  await button(page, 0, true);
  await expect(page.getByRole('button', { name: 'Back to match' })).toBeHidden();
  await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(tick);
  expect((await readMatch(page))!.active!.rotation).toBe(rotation);
  await button(page, 0, false);
  await press(page, 9);
  await press(page, 13);
  await press(page, 0);
  await expect(page.getByRole('heading', { name: 'Leave the match?' })).toBeVisible();
  await press(page, 13);
  await press(page, 0);
  await expect(page.getByRole('heading', { name: 'Host a room', exact: true })).toBeVisible();
  await press(page, 1);
  await expect(page.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
  await guest.close();
});

test('controller opens results review and returns to the menu', async ({ page }) => {
  await installPad(page);
  await openApp(page);
  await press(page, 0);
  await press(page, 0);
  await waitForPiece(page);
  for (let count = 0; count < 80 && !(await readMatch(page))?.finished; count++)
    await press(page, 12);
  await expect(page.getByRole('button', { name: 'Play again' })).toBeVisible();
  await downTo(page, 'See the board');
  await press(page, 0);
  await expect(page.getByRole('button', { name: 'Results', exact: true })).toBeFocused();
  await press(page, 1);
  // Results reopen on the score, not on the control that opened the board review.
  await expect(page.getByRole('region', { name: 'Player statistics', exact: true })).toBeFocused();
  await expect(page.getByRole('button', { name: 'See the board' })).toBeVisible();
  await press(page, 1);
  await expect(page.getByRole('heading', { name: 'Neonfall' })).toBeVisible();
});

test('controller switches player cards and scrolls their stats', async ({ page }) => {
  await installPad(page);
  await openApp(page);
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
  await page.getByRole('button', { name: '4', exact: true }).click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await waitForPiece(page);
  for (let count = 0; count < 100 && !(await readMatch(page))?.finished; count++) {
    for (const key of ['Space', 'ShiftLeft', 'KeyN']) await page.keyboard.press(key);
  }
  await expect(page.getByRole('heading', { name: 'Match over', exact: true })).toBeVisible();
  const players = await page.evaluate(() => window.__neonfall!.snapshot!.outcome.results.map(result => result.name));
  const region = page.getByRole('region', { name: 'Player statistics', exact: true });
  await region.focus();
  await press(page, 15);
  await expect(page.getByRole('article', { name: `${players[1]} statistics`, exact: true })).toBeVisible();
  await expect(page.getByLabel('Selected player', { exact: true })).toHaveText('2 / 4');
  await press(page, 14);
  await expect(page.getByRole('article', { name: `${players[0]} statistics`, exact: true })).toBeVisible();
  await press(page, 13);
  await expect.poll(() => region.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await test.step('releases a short press before delayed browser replies', async () => {
    const evaluate = page.evaluate.bind(page);
    try {
      page.evaluate = new Proxy(evaluate, {
        async apply(target, receiver: unknown, args: unknown[]) {
          const result: unknown = await Reflect.apply(target, receiver, args);
          await page.clock.runFor(400);
          return result;
        },
      });
      await press(page, 15);
    } finally {
      page.evaluate = evaluate;
      await page.clock.resume();
    }
  });
  await expect(page.getByLabel('Selected player', { exact: true })).toHaveText('2 / 4');
  await expect.poll(() => region.evaluate(element => element.scrollTop)).toBe(0);
  await test.step('releases the stick at the end of the stats instead of trapping it', async () => {
    await region.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expect.poll(() => region.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    const bottom = await region.evaluate(element => element.scrollTop);
    await press(page, 13);
    await expect(page.getByRole('button', { name: 'Play again', exact: true })).toBeFocused();
    expect(await region.evaluate(element => element.scrollTop)).toBe(bottom);
    // Every results card offers Replay between Play again and Back.
    await press(page, 13);
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
    await press(page, 13);
    await expect(page.getByRole('button', { name: 'Back', exact: true })).toBeFocused();
    await press(page, 12);
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
    await press(page, 12);
    await expect(page.getByRole('button', { name: 'Play again', exact: true })).toBeFocused();
    await press(page, 12);
    await expect(region).toBeFocused();
    await press(page, 12);
    await expect(region).toBeFocused();
    await expect.poll(() => region.evaluate(element => element.scrollTop)).toBeLessThan(bottom);
  });
});

test('controller navigates local setup, swaps positions, and cancels a picked slot', { tag: '@real-countdown' }, async ({
  page,
}) => {
  await installPad(page);
  await openApp(page);
  await expect(page.getByRole('button', { name: /^Single Player/ })).toBeVisible();
  await stickSequence(page, [
    { horizontal: 0, vertical: 0.7 },
    { horizontal: 0, vertical: 0.48 },
    { horizontal: 0, vertical: 0.7 },
    { horizontal: 0, vertical: 0 },
  ]);
  await expect(page.getByRole('button', { name: /^Multiplayer/ })).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('button', { name: /^Local/ })).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('heading', { name: 'Local Play' })).toBeVisible();
  await press(page, 15);
  await press(page, 0);
  await downTo(page, 'Board 2: Player 2');
  await press(page, 14);
  await expect(page.getByRole('button', { name: 'Board 1: Player 1' })).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('button', { name: 'Board 1: Player 1' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await press(page, 1);
  await expect(page.getByRole('button', { name: 'Board 1: Player 1' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await press(page, 0);
  await press(page, 15);
  await press(page, 0);
  await expect(page.getByRole('button', { name: 'Board 2: Player 1' })).toBeFocused();
  await downTo(page, 'Start');
  await press(page, 0);
  await waitForPiece(page);
  await press(page, 9);
  await press(page, 13);
  await press(page, 0);
  await expect(page.getByRole('heading', { name: 'Local Play', exact: true })).toBeVisible();
});

for (const viewport of [
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
  { width: 390, height: 844 },
]) {
  test(`controller focus stays visible at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await installPad(page);
    await page.goto('/?e2e=1');
    await press(page, 13);
    const focused = page.locator('[data-pad-focus]:focus');
    await expect(focused).toHaveCSS('outline-style', 'solid');
    const box = await focused.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(3);
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width - 3);
    await page.screenshot({ path: testInfo.outputPath('menu-focus.png') });
    await press(page, 12);
    await press(page, 0);
    await press(page, 0);
    await waitForPiece(page);
    await press(page, 9);
    await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeFocused();
    const lit = await page
      .locator('canvas')
      .first()
      .evaluate((canvas) => {
        const surface = canvas as HTMLCanvasElement;
        const pixels = surface
          .getContext('2d')!
          .getImageData(0, 0, surface.width, surface.height).data;
        let count = 0;
        for (let offset = 0; offset < pixels.length; offset += 4) {
          if (pixels[offset] + pixels[offset + 1] + pixels[offset + 2] > 200) count++;
        }
        return count;
      });
    expect(lit).toBeGreaterThan(100);
    await page.screenshot({ path: testInfo.outputPath('pause-focus.png') });
  });
}

test('controller moves between the Go online choices and Back cancels it', async ({ page }) => {
  await installPad(page);
  await openApp(page);
  const online = page.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: 'Online', exact: true });
  await online.click();
  const dialog = page.getByRole('dialog', { name: 'Go online', exact: true });
  await expect(dialog.getByRole('button', { name: 'Sign in with Google', exact: true })).toBeFocused();
  await press(page, 13);
  await expect(dialog.locator('button[data-pad-focus]')).toHaveText(/^(Cancel|Continue)$/);
  await press(page, 12);
  await expect(dialog.getByRole('button', { name: 'Sign in with Google', exact: true })).toBeFocused();
  await press(page, 1);
  await expect(dialog).toHaveCount(0);
  await expect(online).toHaveAttribute('aria-pressed', 'false');
});
