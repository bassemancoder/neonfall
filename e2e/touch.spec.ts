import { expect } from '@playwright/test';
import { test } from './fixtures';
import { signIn } from './authHarness';
import { pieceCells, type Rotation } from '../packages/core/src/engine/pieces';
import { localMatchConfig, playMatchReplay } from '@neonfall/core/game';
import { createTacticsState } from '@neonfall/core/engine/tactics';
import { dailyMatchRequest, leaderboardMatchReplay, type ClientMessage } from '@neonfall/core/net';
import { ACHIEVEMENT_IDS } from '@neonfall/core/net/profile';
import {
  columnPixels,
  expectArchitectPanel,
  expectArchitectWells,
  expectGameplayHeader,
  expectLobbyFeedbackChoices,
  enableOnline,
  finishMatch,
  guestTag,
  hostRoom,
  joinRoom,
  match,
  mockDailyWinnerReplay,
  mockLeaderboardWinnerReplay,
  expectCanvasPixels,
  observeNativeScroll,
  openAbout,
  openApp,
  openOnlineRoomSetup,
  pause,
  playCentre,
  pressSystemBack,
  presetOnline,
  readMatch,
  restartLocalMatch,
  resumeMatch,
  startMarathonWithSeed,
  startLocalTactics,
  startSolo,
  startRoom,
  tacticsBoardDigest,
  tacticsStatus,
  Touch,
  waitForTick,
  waitForPiece,
  chooseLanguage,
  leaveSettings,
  openSettingsSection,
  observeClientFrames,
  type Point,
} from './harness';

for (const mode of ['Chill', 'Architect'] as const) {
test(`local completed ${mode} replay native touch watches, scrubs and returns to the results, then its mode`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const uploads: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/scores')) uploads.push(request.url());
  });
  await page.goto('/?e2e=1');
  await startSolo(page, mode, mode === 'Chill' ? { chillLevel: 5 } : {});
  await finishMatch(page);
  const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
  await page.getByRole('button', { name: 'Replay', exact: true }).tap();
  const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
  await expect(slider).toBeEnabled();
  // Native menu taps precede the CDP drag so the return is not its first click.
  const pause = page.getByRole('button', { name: 'Pause replay', exact: true });
  if (await pause.isEnabled()) await pause.tap();
  const touch = await Touch.open(page, { browserTiming: true });
  let held = false;
  try {
    const box = (await slider.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    const start = { x: box.x + 2, y: box.y + box.height / 2 };
    const end = { x: box.x + box.width / 2, y: start.y };
    await touch.down(start);
    held = true;
    await touch.stroke(start, end, 5, 2);
    const tick = Number(await slider.inputValue());
    expect(tick).toBeGreaterThan(0);
    await expect.poll(async () => (await readMatch(page))?.tick).toBe(tick);
    await touch.up();
    held = false;
    const before = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
    const centre = await playCentre(page);
    await touch.tap(centre);
    expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(before);
    expect((await readMatch(page))?.localPlayerId).toBeNull();
    await expectCanvasPixels(page);
    await page.screenshot({ path: testInfo.outputPath('local-replay-touch.png') });
  } finally { if (held) await touch.up(); }
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(page.getByRole('heading', { name: 'Single Player', exact: true })).toBeVisible();
  await expect(page.locator(`[data-solo-mode="${mode === 'Chill' ? 'chill' : 'architect'}"]`)).toBeFocused();
  expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
  expect(uploads).toEqual([]);
});
}

test.use({ realCountdown: true });

test('EnforceFullScreen enters fullscreen on a native tap and blocks the long-press menu at 390px', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 740 });
  await page.goto('/?e2e=1&EnforceFullScreen=1');
  const isFullscreen = () => page.evaluate(() => document.fullscreenElement === document.documentElement);
  const single = page.getByRole('button', { name: /^Single Player/ });
  await expect(single).toBeVisible();
  expect(await isFullscreen()).toBe(false);

  await single.tap();
  await expect.poll(isFullscreen).toBe(true);
  // The same tap still activates the control underneath.
  await expect(page.getByRole('group', { name: 'Blocks', exact: true })).toBeVisible();
  const menu = await page.getByRole('button', { name: 'Back', exact: true }).evaluate((back) => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    back.dispatchEvent(event);
    return { prevented: event.defaultPrevented, select: getComputedStyle(back).userSelect };
  });
  expect(menu).toEqual({ prevented: true, select: 'none' });

  await page.evaluate(() => document.exitFullscreen());
  await expect.poll(isFullscreen).toBe(false);
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect.poll(isFullscreen).toBe(true);
  await expect(single).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('enforced-touch-390.png') });
});

test('projected blocks Tilt with a two-finger swipe up while a two-finger tap still Holds', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('/?e2e=1');
  await page.getByRole('button', { name: /Single Player/ }).tap();
  const blocks = page.getByRole('group', { name: 'Blocks', exact: true });
  await blocks.getByRole('button', { name: 'Projected 3D', exact: true }).tap();
  await startSolo(page);
  expect((await match(page)).blockGeometry).toBe('projected3d');
  expect((await match(page)).active?.projectedOrientation).toBe(0);

  const touch = await Touch.open(page);
  const centre = await playCentre(page);
  const fingers = (dy: number) => [centre, { x: centre.x + 24, y: centre.y }].map(({ x, y }) => ({ x, y: y + dy }));
  const before = await match(page);
  await touch.multi(fingers(0), 'touchStart');
  for (const dy of [-30, -60, -90]) await touch.multi(fingers(dy), 'touchMove');
  await touch.multi([], 'touchEnd');
  await expect.poll(async () => (await readMatch(page))?.active?.projectedOrientation).not.toBe(0);
  const tilted = await match(page);
  expect(tilted.piecesPlaced).toBe(before.piecesPlaced);
  expect(tilted.hold).toBeNull();

  const heldType = tilted.active!.type;
  await touch.tap(centre, 2);
  await expect.poll(async () => (await readMatch(page))?.hold).toBe(heldType);
});

test('online directory native touch opens hosting, filters capacity and joins at 320px', async ({ page, browser }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const owner = await browser.newPage({ serviceWorkers: 'block' });
  try {
    const code = await hostRoom(owner, 'TouchOwner', true, 'public');
    await owner.getByRole('combobox', { name: 'Max players', exact: true }).selectOption('2');
    await expect(owner.getByText('Players 1 / 2', { exact: true })).toBeVisible();
    await openOnlineRoomSetup(page, 'TouchGuest', true);
    await page.getByRole('button', { name: 'Host a room', exact: true }).tap();
    await expect(page.getByRole('combobox', { name: 'Max players', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Back', exact: true }).tap();
    await expect(page.getByRole('button', { name: 'Host a room', exact: true })).toBeFocused();
    const capacity = page.getByRole('combobox', { name: 'Max players', exact: true });
    await capacity.selectOption('4');
    const row = page.locator(`[data-room-code="${code}"]`);
    await expect(row).toHaveCount(0);
    await capacity.selectOption('2');
    await expect(row.getByText('1/2 players', { exact: true })).toBeVisible();
    const join = row.getByRole('button', { name: /^Join / });
    expect((await join.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: testInfo.outputPath('directory-touch-320.png') });
    await join.tap();
    await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Max players', exact: true })).toBeDisabled();
    await expect(page.getByText('Players 2 / 2', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Ready', exact: true }).tap();
    await owner.getByRole('button', { name: 'Ready', exact: true }).click();
    await owner.getByRole('button', { name: 'Start match', exact: true }).click();
    await waitForPiece(page);
    await expectCanvasPixels(page);
    await page.getByRole('button', { name: 'Menu', exact: true }).tap();
    await expect(page.getByRole('button', { name: 'Back to match', exact: true })).toBeVisible();
  } finally { await owner.close(); }
});

test('profile native touch opens, refreshes and returns without changing records', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await presetOnline(page, 'Touch');
  await page.goto('/?e2e=1');
  const tag = await signIn(page, `touch-profile-${testInfo.testId}`);
  const before = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
  const entry = page.locator('[data-gamer-tag]');
  await entry.tap();
  await expect(page.locator('[data-profile-name]')).toHaveText(tag);
  await expect(page.locator('[data-achievement]')).toHaveCount(ACHIEVEMENT_IDS.length);
  await expect(page.locator('[data-profile-stat="games"] dd')).toHaveText('0');
  const unachieved = page.locator('[data-unachieved-toggle]');
  await expect(unachieved).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('[data-achievement]:visible')).toHaveCount(0);
  await unachieved.tap();
  await expect(unachieved).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('[data-achievement]:visible')).toHaveCount(ACHIEVEMENT_IDS.length);
  await unachieved.tap();
  await expect(page.locator('[data-achievement]:visible')).toHaveCount(0);
  await unachieved.tap();
  await expect(unachieved).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: 'Refresh profile', exact: true }).tap();
  await expect(page.locator('[data-profile-name]')).toHaveText(tag);
  await expect(page.getByRole('button', { name: 'Refresh profile', exact: true })).toBeEnabled();
  await expect(unachieved).toHaveAttribute('aria-expanded', 'false');
  await page.screenshot({ path: testInfo.outputPath('profile-native-320.png') });
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(entry).toBeFocused();
  expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(before);
});

/** Downward dragging keeps to the fixed setting, so depth is still measured in these. */
const ROW = 26;
const HARD_DROP_PIXELS = 60;

test('Architect native touch preserves the panel, gestures, restart and review at 320px', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.addInitScript(() => {
    Math.random = () => 7.25 / 0x7fffffff;
    localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false } }));
  });
  await page.goto('/?e2e=1');
  await page.getByRole('button', { name: /^Single Player/ }).tap();
  const choice = page.locator('[data-solo-mode="architect"]');
  await expect(choice).toHaveAccessibleName(/^Architect(?! \(Prototype\))/);
  await expect(choice).toHaveAccessibleDescription('Unranked: Online mode is required before starting.');
  await choice.scrollIntoViewIfNeeded();
  expect((await choice.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await choice.tap();
  await waitForPiece(page);
  await waitForTick(page);
  const initialBlueprint = await page.evaluate(() => window.__neonfall!.snapshot!.boards[0].architect!);
  await page.getByRole('button', { name: 'Menu', exact: true }).tap();
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
  await expect(page.getByTestId('architect-details')).toContainText('Base 500');
  await expect(page.getByTestId('architect-details')).toContainText('Clear 2 or more lines at once, 2 times.');
  const paused = (await match(page)).tick;
  await page.getByRole('button', { name: 'Resume', exact: true }).tap();
  await expect.poll(async () => (await match(page)).tick).toBeGreaterThan(paused);
  // Complete native menu/review taps before CDP's controlled gameplay strokes.
  await finishMatch(page);
  const terminal = await page.evaluate(() => window.__neonfall!.snapshot!);
  await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeEnabled();
  const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
  expect(JSON.parse(stored!).bests.architect.score).toBe(terminal.boards[0].stats.score);
  await expect(page.getByTestId('architect-summary')).toContainText('Blueprints completed:');
  await page.getByRole('button', { name: 'See the board', exact: true }).tap();
  await expect(page.getByRole('button', { name: 'Results', exact: true })).toBeVisible();
  await expectArchitectPanel(page);
  await expectCanvasPixels(page);
  expect(await page.evaluate(() => window.__neonfall!.snapshot!)).toEqual(terminal);
  await page.screenshot({ path: testInfo.outputPath('architect-touch-review-320.png') });
  await page.getByRole('button', { name: 'Results', exact: true }).tap();
  await restartLocalMatch(page, () => page.getByRole('button', { name: 'Play again', exact: true }).tap());
  expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards[0].architect)).toMatchObject({
    current: initialBlueprint.current, next: initialBlueprint.next, progress: 0, completed: 0, lastCompletion: null,
  });
  const layout = await expectGameplayHeader(page);
  await expectArchitectPanel(page);
  const canvas = (await page.locator('canvas').boundingBox())!;
  const board = layout.boards[0];
  const center = { x: canvas.x + board.well.x + board.well.width / 2, y: canvas.y + board.well.y + board.well.height / 2 };
  const touch = await Touch.open(page);
  const before = await match(page);
  await touch.tap(center);
  await expect.poll(async () => (await match(page)).active!.rotation).toBe((before.active!.rotation + 1) % 4);
  const hold = board.pilots[0].hold;
  await touch.tap({ x: canvas.x + hold.x + hold.width / 2, y: canvas.y + hold.y + hold.height / 2 });
  await expect.poll(async () => (await match(page)).hold).toBe(before.active!.type);
  const held = await match(page);
  await touch.down(center);
  await touch.stroke(center, { x: center.x + ROW * 1.2, y: center.y }, 4, 5);
  await touch.up();
  await expect.poll(async () => (await match(page)).active!.x).toBeGreaterThan(held.active!.x);
  await touch.down(center);
  await touch.stroke(center, { x: center.x, y: center.y - HARD_DROP_PIXELS * 2.5 }, 5, 2);
  await touch.up();
  await expect.poll(async () => (await match(page)).piecesPlaced).toBeGreaterThan(before.piecesPlaced);
  expect(await page.evaluate(() => window.__neonfall!.snapshot!.gameMode)).toBe('architect');
  await expectCanvasPixels(page);
  await page.screenshot({ path: testInfo.outputPath('architect-touch-320.png') });
  await expectArchitectPanel(page);
  // A loaded machine can make the frame governor learn a lower effect level when the first match is disposed.
  const withoutLearning = (raw: string | null) => ({ ...JSON.parse(raw!) as object, learnedEffects: undefined });
  expect(withoutLearning(await page.evaluate(() => localStorage.getItem('neonfall.v1')))).toEqual(withoutLearning(stored));
});

test('Cosmic solo native touch opens menus, rotates, holds and drops at 320px', { tag: '@smoke-touch' }, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/?e2e=1');
  await page.getByRole('button', { name: /Single Player/ }).tap();
  const cosmic = page.locator('button[aria-describedby="solo-cosmic-eligibility"]');
  await expect(cosmic).toHaveAccessibleDescription('Unranked: Online mode is required before starting.');
  await cosmic.scrollIntoViewIfNeeded();
  expect((await cosmic.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await cosmic.tap();
  await waitForPiece(page);
  await waitForTick(page);
  await page.getByRole('button', { name: 'Menu', exact: true }).tap();
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription('Unranked: Online mode is required before starting.');
  const paused = (await match(page)).tick;
  await page.getByRole('button', { name: 'Resume', exact: true }).tap();
  await expect.poll(async () => (await match(page)).tick).toBeGreaterThan(paused);
  const layout = await expectGameplayHeader(page);
  const canvas = (await page.locator('canvas').boundingBox())!;
  const board = layout.boards[0];
  const center = { x: canvas.x + board.well.x + board.well.width / 2, y: canvas.y + board.well.y + board.well.height / 2 };
  const touch = await Touch.open(page);
  const before = await match(page);
  await touch.tap(center);
  await expect.poll(async () => (await match(page)).active!.rotation).toBe((before.active!.rotation + 1) % 4);
  const hold = board.pilots[0].hold;
  await touch.tap({ x: canvas.x + hold.x + hold.width / 2, y: canvas.y + hold.y + hold.height / 2 });
  await expect.poll(async () => (await match(page)).hold).not.toBeNull();
  await touch.down(center);
  await touch.stroke(center, { x: center.x, y: center.y - HARD_DROP_PIXELS * 2.5 }, 5, 2);
  await touch.up();
  await expect.poll(async () => (await match(page)).piecesPlaced).toBeGreaterThan(before.piecesPlaced);
  expect(await page.evaluate(() => window.__neonfall!.snapshot!.gameMode)).toBe('cosmic');
  await expectCanvasPixels(page);
  await page.screenshot({ path: testInfo.outputPath('cosmic-touch-320.png') });
});

test('the OS Back button after native taps returns from a submenu and pauses play at 320px', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/?e2e=1&renderer=null');
  const singlePlayer = page.getByRole('button', { name: /Single Player/ });
  await singlePlayer.tap();
  const marathon = page.locator('button[aria-describedby="solo-marathon-eligibility"]');
  await expect(marathon).toBeVisible();
  await pressSystemBack(page);
  await expect(singlePlayer).toBeVisible();
  await singlePlayer.tap();
  await marathon.tap();
  await waitForPiece(page);
  await waitForTick(page);
  const paused = page.getByRole('heading', { name: 'Paused', exact: true });
  await pressSystemBack(page);
  await expect(paused).toBeVisible();
  const tick = (await match(page)).tick;
  await pressSystemBack(page);
  await expect(paused).toHaveCount(0);
  await expect.poll(async () => (await match(page)).tick).toBeGreaterThan(tick);
});

test('Tactics native touch holds, rotates and flick-drops on the shared board at 320px', async ({ page }, testInfo) => {
  // Holding plays P1's dealt piece; an O would rotate without changing a single pixel.
  const seed = Array.from({ length: 32 }, (_, index) => index + 1)
    .find((candidate) => createTacticsState({ seed: candidate, players: 2, piecesPerPlayer: 1 }).holds[0] !== 'O')!;
  await page.addInitScript((seed) => {
    const original = crypto.getRandomValues.bind(crypto);
    crypto.getRandomValues = ((array: ArrayBufferView | null) => {
      if (array instanceof Uint32Array && array.length === 1) {
        array[0] = seed;
        return array;
      }
      return original(array as Uint8Array<ArrayBuffer>);
    }) as typeof crypto.getRandomValues;
  }, seed);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/?e2e=1');
  await startLocalTactics(page, { cpu: true, tap: true });
  const status = tacticsStatus(page);
  await expect(status).toContainText("P1's turn");
  // Native button taps come before the CDP board strokes, which can swallow the next click.
  const hold = page.getByRole('button', { name: /^Hold: / });
  await expect(hold).toHaveAccessibleName(`Hold: ${createTacticsState({ seed, players: 2, piecesPerPlayer: 1 }).holds[0]}`);
  const second = page.getByRole('button', { name: /^Market piece 2: / });
  expect((await second.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await second.tap();
  await expect(second).toHaveAttribute('aria-pressed', 'true');
  expect((await hold.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await hold.tap();
  await expect(hold).toHaveAttribute('aria-pressed', 'true');
  const action = page.locator('[data-tactics-action]');
  expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  for (const next of ['blow', 'burn', 'build']) {
    await action.tap();
    await expect(action).toHaveAttribute('data-tactics-action', next);
  }

  const bounds = (await page.locator('[data-tactics-board]').boundingBox())!;
  const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  await expect.poll(async () => (await tacticsBoardDigest(page)).bright).toBeGreaterThan(100);
  const before = await tacticsBoardDigest(page);
  const touch = await Touch.open(page);
  await touch.tap(center);
  await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(before.hash);
  await page.screenshot({ path: testInfo.outputPath('tactics-touch-320.png') });
  const turnsLeft = page.getByText('Turns left', { exact: true }).locator('xpath=following-sibling::*[1]');
  await expect(turnsLeft).toHaveText('10');
  // A slow sideways drag that arcs well above its start steers like the other modes, never drops.
  const rotated = await tacticsBoardDigest(page);
  await touch.down(center);
  await touch.stroke(center, { x: center.x - bounds.width * 0.45, y: center.y - (HARD_DROP_PIXELS + 10) }, 30, 25);
  await touch.up();
  await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(rotated.hash);
  // A drop would pass the turn to the CPU at once.
  await expect(page.getByRole('list', { name: 'Scores' }).getByRole('listitem').first()).toHaveAttribute('aria-current', 'step');
  await expect(turnsLeft).toHaveText('10');
  await expect(status).toContainText("P1's turn");
  await touch.down(center);
  await touch.stroke(center, { x: center.x, y: center.y - HARD_DROP_PIXELS * 2.5 }, 5, 2);
  await touch.up();
  // The flick drops P1's piece, the Easy CPU replies, and the turn comes back to the only human.
  await expect(turnsLeft).toHaveText('9');
  await expect(status).toContainText("P1's turn");
});

for (const labels of [
  { language: 'fr', settings: 'Paramètres', done: 'Terminé', solo: 'Solo', mode: 'Marathon', menu: 'Menu', paused: 'Pause', resume: 'Reprendre', help: 'Comment jouer', back: 'Retour', powers: 'Pouvoirs' },
  { language: 'ja', settings: '設定', done: '完了', solo: 'シングルプレイ', mode: 'マラソン', menu: 'メニュー', paused: '一時停止', resume: '再開', help: '遊び方', back: '戻る', powers: '能力' },
  { language: 'ru', settings: 'Настройки', done: 'Готово', solo: 'Одиночная игра', mode: 'Марафон', menu: 'Меню', paused: 'Пауза', resume: 'Продолжить', help: 'Как играть', back: 'Назад', powers: 'Способности' },
]) {
  test(`localized native touch ${labels.language} opens menus and preserves gestures at 320px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto('/?e2e=1');
    await page.getByRole('button', { name: 'Settings', exact: true }).tap();
    await chooseLanguage(page, labels.language, { tap: true });
    await expect(page.getByRole('heading', { name: labels.settings, exact: true })).toBeVisible();
    await page.getByRole('button', { name: labels.done, exact: true }).tap();
    await page.getByRole('button', { name: labels.help, exact: true }).tap();
    await expect(page.getByRole('heading', { name: labels.help, exact: true })).toBeVisible();
    await expect(page.locator('[data-help-topic="powers"]')).toHaveText(labels.powers);
    await page.locator('[data-help-topic="powers"]').tap();
    await page.getByRole('heading', { name: labels.powers, exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`help-${labels.language}-touch.png`) });
    await page.getByRole('button', { name: labels.back, exact: true }).tap();
    await expect(page.locator('[data-help-topic="powers"]')).toBeVisible();
    await page.getByRole('button', { name: labels.back, exact: true }).tap();
    await page.getByRole('button', { name: new RegExp(`^${labels.solo}`) }).tap();
    const marathon = page.locator('button[aria-describedby="solo-marathon-eligibility"]');
    await expect(marathon).toHaveAccessibleName(new RegExp(`^${labels.mode}`));
    await marathon.tap();
    await waitForPiece(page);
    await waitForTick(page);
    await page.getByRole('button', { name: labels.menu, exact: true }).tap();
    await expect(page.getByRole('heading', { name: labels.paused, exact: true })).toBeVisible();
    await page.getByRole('button', { name: labels.resume, exact: true }).tap();
    const pausedTick = (await match(page)).tick;
    await expect.poll(async () => (await match(page)).tick).toBeGreaterThan(pausedTick);
    const touch = await Touch.open(page);
    const center = await playCentre(page);
    const before = await match(page);
    await touch.tap(center);
    await expect.poll(async () => (await match(page)).active?.rotation).toBe((before.active!.rotation + 1) % 4);
    await touch.down(center);
    await touch.stroke(center, { x: center.x, y: center.y - 90 }, 3, 2);
    await touch.up();
    await expect.poll(async () => (await match(page)).piecesPlaced).toBeGreaterThan(before.piecesPlaced);
    await expectCanvasPixels(page);
    await expect(page.locator('html')).toHaveAttribute('lang', labels.language);
    await page.screenshot({ path: testInfo.outputPath(`game-${labels.language}-touch.png`) });
  });
}

test('online recovery native touch leaves and rejoins the same pilot at 320px', async ({ page, browser }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const keeper = await browser.newPage({ serviceWorkers: 'block' });
  try {
    const code = await hostRoom(keeper, 'TouchKeep');
    await joinRoom(page, 'TouchPilot', code, true);
    await startRoom(keeper, [page]);
    await waitForPiece(page);
    const matchId = (await readMatch(page))!.matchId;
    await page.getByRole('button', { name: 'Menu', exact: true }).tap();
    await page.getByRole('button', { name: 'Leave match', exact: true }).tap();
    await page.getByRole('button', { name: 'Leave', exact: true }).tap();
    await openOnlineRoomSetup(page, 'TouchPilot', true);
    const rejoin = page.getByRole('button', { name: 'Rejoin room', exact: true });
    await rejoin.scrollIntoViewIfNeeded();
    expect((await rejoin.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: testInfo.outputPath('rejoin-touch-320.png') });
    await rejoin.tap();
    await waitForPiece(page);
    const before = (await readMatch(page, 'p2'))!;
    expect(before.matchId).toBe(matchId);
    expect(before.localPlayerId).toBe('p2');
    const touch = await Touch.open(page);
    await touch.tap(await playCentre(page));
    await expect.poll(async () => (await readMatch(page, 'p2'))!.active!.rotation)
      .toBe((before.active!.rotation + 1) % 4);
    await expectGameplayHeader(page);
    await expectCanvasPixels(page);
  } finally { await keeper.close(); }
});

for (const scenario of [{ width: 320, spectator: false }, { width: 390, spectator: true }]) {
  test(`lobby feedback native touch sends and cancels as a ${scenario.spectator ? 'spectator' : 'player'} at ${scenario.width}px`, async ({ page, browser }, testInfo) => {
    await page.setViewportSize({ width: scenario.width, height: scenario.width === 320 ? 640 : 844 });
    const peer = await browser.newPage({ serviceWorkers: 'block' });
    const sent: ClientMessage[] = [];
    observeClientFrames(page, (message) => {
      if (message.type === 'lobbyFeedback') sent.push(message);
    });
    try {
      const code = await hostRoom(peer, 'TouchPeer');
      await joinRoom(page, 'TouchVisit', code);
      if (scenario.spectator) {
        await page.bringToFront();
        await page.getByRole('button', { name: 'Watch', exact: true }).tap();
        await expect(page.getByText('Watching 1 / 5', { exact: true })).toBeVisible();
      }
      await page.bringToFront();
      const say = page.getByRole('button', { name: 'Say', exact: true });
      await say.tap();
      const dialog = await expectLobbyFeedbackChoices(page);
      await page.screenshot({ path: testInfo.outputPath(`lobby-feedback-touch-chooser-${scenario.width}.png`) });
      await dialog.getByRole('button', { name: 'Close', exact: true }).tap();
      await expect(dialog).toHaveCount(0);
      await expect(say).toBeFocused();
      expect(sent).toEqual([]);
      await say.tap();
      await dialog.getByRole('button', { name: 'Last game for me', exact: true }).tap();
      await expect(dialog).toHaveCount(0);
      await expect(say).toBeFocused();
      await expect(peer.getByRole('status', { name: `${guestTag('TouchVisit')} feedback`, exact: true })).toHaveText(`${guestTag('TouchVisit')}: Last game for me`);
      expect(sent).toHaveLength(1);
      await say.tap();
      await dialog.getByRole('button', { name: 'Close', exact: true }).tap();
      await expect(say).toBeFocused();
      await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
      await expect(peer.getByRole('button', { name: 'Start match', exact: true })).toBeDisabled();
      expect(sent).toHaveLength(1);
      const message = page.getByRole('status', { name: `${guestTag('TouchVisit')} feedback`, exact: true });
      await message.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`lobby-feedback-touch-roster-${scenario.width}.png`) });
    } finally {
      await peer.close();
    }
  });
}

for (const gameMode of ['marathon', 'cosmic', 'architect'] as const) {
test(`ordinary ${gameMode} winning replay touch controls seek and stay read-only at 320px`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const replay = await mockLeaderboardWinnerReplay(page, gameMode, 'coopStandard');
  const uploads: string[] = [];
  page.on('request', (request) => { if (request.method() === 'POST' && new URL(request.url()).pathname.includes('scores')) uploads.push(request.url()); });
  await page.goto('/?e2e=1');
  await enableOnline(page, 'ReplayTch');
  await page.getByRole('button', { name: 'Leaderboard', exact: true }).tap();
  if (gameMode !== 'marathon') await page.getByRole('button', { name: gameMode === 'cosmic' ? 'Cosmic' : 'Architect', exact: true }).tap();
  const scope = page.getByRole('combobox', { name: 'Match type', exact: true });
  expect((await scope.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await scope.selectOption('coopStandard');
  const input = page.getByRole('combobox', { name: 'Input', exact: true });
  expect((await input.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(page.getByRole('combobox', { name: 'Source', exact: true })).toHaveCount(0);
  await input.selectOption('keyboard');
  const entry = page.getByRole('button', { name: /^Watch #1 replay/ });
  await expect(entry).toBeVisible();
  const before = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
  const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
  await entry.tap();
  await expect(slider).toBeEnabled();
  await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(0);
  if (gameMode === 'architect') {
    const menu = page.getByTestId('replay-menu-button');
    await menu.tap();
    const overlay = page.getByTestId('replay-menu');
    await expect(overlay).toBeVisible();
    await expect(overlay.getByTestId('architect-details')).toHaveCount(1);
    const paused = (await readMatch(page))!.tick;
    const back = overlay.locator('[data-replay-menu-close]');
    expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: testInfo.outputPath('architect-replay-menu-touch-320.png') });
    await back.tap();
    await expect(menu).toBeFocused();
    await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(paused);
  }
  await page.getByRole('button', { name: '2x speed', exact: true }).tap();
  await restartLocalMatch(page, () => page.getByRole('button', { name: 'Restart replay', exact: true }).tap());
  await expect(slider).toBeEnabled();
  await expect(page.getByRole('button', { name: '2x speed', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(entry).toBeFocused();
  await expect(scope).toHaveValue('coopStandard');
  await expect(input).toHaveValue('keyboard');
  await entry.tap();
  await expect(slider).toBeEnabled();
  await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(0);
  const pauseReplay = page.getByRole('button', { name: 'Pause replay', exact: true });
  if (await pauseReplay.isEnabled()) {
    await pauseReplay.tap();
    await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
  }
  const bounds = (await slider.boundingBox())!;
  expect(bounds.height).toBeGreaterThanOrEqual(44);
  const native = await Touch.open(page, { browserTiming: true });
  const start = { x: bounds.x + bounds.width * 0.25, y: bounds.y + bounds.height / 2 };
  const end = { x: bounds.x + bounds.width * 0.65, y: start.y };
  await native.down(start);
  await native.stroke(start, end, 5, 2);
  const target = Number(await slider.inputValue());
  expect(target).toBeGreaterThan(replay.totalTicks / 2);
  await expect.poll(async () => (await readMatch(page))?.tick).toBe(target);
  const expected = playMatchReplay({ ...leaderboardMatchReplay(replay), totalTicks: target }).snapshot();
  const actual = await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => ({
    cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots, architect: board.architect,
  })));
  expect(actual).toEqual(expected.boards.map((board) => ({ cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots, architect: board.architect })));
  await native.up();
  const snapshot = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
  const touch = await Touch.open(page);
  const centre = await playCentre(page);
  await touch.tap(centre);
  await touch.down(centre);
  await touch.stroke(centre, { x: centre.x - 60, y: centre.y - 120 }, 5, 2);
  await touch.up();
  expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(snapshot);
  expect((await readMatch(page))?.localPlayerId).toBeNull();
  await expectCanvasPixels(page);
  const controls = (await page.getByRole('group', { name: 'Replay controls', exact: true }).boundingBox())!;
  expect(controls.y + controls.height).toBeLessThanOrEqual(640);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(uploads).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(before);
  await page.screenshot({ path: testInfo.outputPath(`ordinary-${gameMode}-replay-touch-320.png`) });
});
}

test('daily winning replay touch controls stay read-only at 320px', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const recording = await mockDailyWinnerReplay(page, 'marathon', 'today');
  const uploads: string[] = [];
  page.on('request', (request) => { if (request.method() === 'POST' && new URL(request.url()).pathname.includes('scores')) uploads.push(request.url()); });
  await page.goto('/?e2e=1');
  await enableOnline(page, 'ReplayTch');
  const before = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
  await page.getByRole('button', { name: 'Daily Challenge', exact: true }).tap();
  await page.getByRole('group', { name: 'Daily challenge mode' }).getByRole('button', { name: /^Marathon/ }).tap();
  await page.getByRole('button', { name: 'Leaderboard', exact: true }).tap();
  await expect(page.getByRole('combobox', { name: 'Match type', exact: true })).toHaveValue('dailyToday');
  await expect(page.getByRole('button', { name: 'Marathon', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const input = page.getByRole('combobox', { name: 'Input', exact: true });
  await expect(input).toBeVisible();
  expect((await input.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await input.selectOption('touch');
  await expect(page.getByText('No results match these filters.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Watch #1 replay/ })).toHaveCount(0);
  await input.selectOption('keyboard');
  const entry = page.getByRole('button', { name: /^Watch #1 replay/ });
  await entry.tap();
  await waitForTick(page);
  await expect(page.locator('[data-leaderboard]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Pause replay', exact: true }).tap();
  await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
  const paused = await readMatch(page);
  await page.getByRole('button', { name: '2x speed', exact: true }).tap();
  expect(await readMatch(page)).toEqual(paused);
  await page.getByRole('button', { name: 'Resume replay', exact: true }).tap();
  await waitForTick(page);
  await page.getByRole('button', { name: 'Restart replay', exact: true }).tap();
  await waitForPiece(page);
  await waitForTick(page);
  await expect(page.getByRole('button', { name: '2x speed', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(entry).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Leaderboard', exact: true })).toBeVisible();
  await expect(input).toHaveValue('keyboard');
  await expect(page.getByRole('combobox', { name: 'Match type', exact: true })).toHaveValue('dailyToday');
  await entry.tap();
  await waitForTick(page);
  await page.getByRole('button', { name: '4x speed', exact: true }).tap();
  await expect(page.getByLabel('Replay player', { exact: true })).toHaveText(recording.entry.name);
  const controls = page.getByRole('group', { name: 'Replay controls', exact: true });
  expect(await controls.locator('button').evaluateAll((buttons) => buttons.every((button) => {
    const bounds = button.getBoundingClientRect();
    return bounds.width >= 44 && bounds.height >= 44 && bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
  }))).toBe(true);
  const canvas = (await page.locator('canvas').boundingBox())!;
  expect((await controls.boundingBox())!.y).toBeGreaterThanOrEqual(canvas.y + canvas.height - 1);
  const config = localMatchConfig({ ...dailyMatchRequest(recording.challenge), gameConfig: {
    rotationMode: recording.rotationMode, softDropMultiplier: recording.softDropMultiplier,
  } });
  const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
  const sliderBounds = (await slider.boundingBox())!;
  expect(sliderBounds.height).toBeGreaterThanOrEqual(44);
  const nativeTouch = await Touch.open(page, { browserTiming: true });
  const seekStart = { x: sliderBounds.x + sliderBounds.width * 0.25, y: sliderBounds.y + sliderBounds.height / 2 };
  const seekEnd = { x: sliderBounds.x + sliderBounds.width * 0.65, y: seekStart.y };
  await nativeTouch.down(seekStart);
  await nativeTouch.stroke(seekStart, seekEnd, 5, 2);
  const soughtTick = Number(await slider.inputValue());
  expect(soughtTick).toBeGreaterThan(recording.totalTicks / 2);
  await expect.poll(async () => (await readMatch(page))?.tick).toBe(soughtTick);
  await expect(page.getByRole('button', { name: 'Resume replay', exact: true })).toBeEnabled();
  const sought = await page.evaluate(() => {
    const board = window.__neonfall!.snapshot!.boards[0];
    return { cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots };
  });
  const seekExpected = playMatchReplay({ version: 1, config, frames: recording.frames, totalTicks: soughtTick }).snapshot().boards[0];
  expect(sought).toEqual({ cells: Array.from(seekExpected.cells), stats: seekExpected.stats, pilots: seekExpected.pilots });
  await page.screenshot({ path: testInfo.outputPath('daily-replay-touch-320.png') });
  await nativeTouch.up();
  await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThan(soughtTick);
  const touch = await Touch.open(page);
  const centre = await playCentre(page);
  await touch.tap(centre);
  await touch.down(centre);
  await touch.stroke(centre, { x: centre.x - 80, y: centre.y - 120 }, 5, 2);
  await touch.up();
  const observed = await page.evaluate(() => {
    const snapshot = window.__neonfall!.snapshot!;
    const board = snapshot.boards[0];
    return { tick: snapshot.tick, cells: Array.from(board.cells), stats: board.stats, active: board.pilots[0].active };
  });
  const expected = playMatchReplay({ version: 1, config, frames: recording.frames, totalTicks: observed.tick }).snapshot().boards[0];
  expect(observed.cells).toEqual(Array.from(expected.cells));
  expect(observed.stats).toEqual(expected.stats);
  expect(observed.active).toEqual(expected.pilots[0].active);
  expect((await readMatch(page))!.localPlayerId).toBeNull();
  await expect.poll(() => page.locator('canvas').evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    let bright = 0;
    for (let offset = 0; offset < pixels.length; offset += 4) {
      if (Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]) > 180) bright++;
    }
    return bright;
  })).toBeGreaterThan(100);
  expect(uploads).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(before);
});

for (const suppressScrollEnd of [false, true]) test(`Practice touch selects a level, scrolls local records and plays at 320px${suppressScrollEnd ? ' without scrollend' : ''}`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.addInitScript(() => {
    const history = Array.from({ length: 20 }, (_, index) => ({
      id: `local:touch-record-${index}`, category: 'solo', level: 20 - index,
      score: index === 0 ? Number.MAX_SAFE_INTEGER : 1000 - index, lines: 100, piecesPlaced: 250,
      elapsedTicks: 3600, matchTicks: 3600, at: 1700000000000 - index * 1000,
      source: index % 2 === 0 ? 'local' : 'online', playerCount: 1, botCount: 0, seat: 0, team: null,
    }));
    // The drifting menu backdrop alone takes about 100ms a frame at 6x throttling, beyond the observer's frame-gap limit.
    localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false, backgroundAnimation: false },
      chillStats: { bests: { solo: history[0] }, history: { solo: history } } }));
  });
  await page.goto('/?e2e=1');
  await page.getByRole('button', { name: 'How to play', exact: true }).tap();
  await page.locator('[data-help-topic="leaderboards"]').tap();
  const legend = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Leaderboards', exact: true }) });
  await legend.getByText('Cyan trophy:', { exact: true }).scrollIntoViewIfNeeded();
  await expect(legend.getByText('Cyan trophy:', { exact: true })).toBeInViewport();
  await expect(legend.getByText('Crossed circle:', { exact: true })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('eligibility-help-touch-320.png') });
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(page.locator('[data-help-topic="leaderboards"]')).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await page.getByRole('button', { name: /Single Player/ }).tap();
  await expect(page.getByRole('button', { name: /^Practice/ })).toHaveAccessibleDescription('Unranked: Practice has device-local records only.');
  await page.getByRole('button', { name: /^Practice/ }).tap();
  await expect(page.getByRole('dialog').getByRole('heading', { name: 'Practice', exact: true })).toHaveAccessibleDescription('Unranked: Practice has device-local records only.');
  const slider = page.getByRole('slider', { name: 'Practice level' });
  const range = (await slider.boundingBox())!;
  await slider.tap({ position: { x: range.width * 0.2, y: range.height / 2 } });
  const level = Number(await slider.inputValue());
  expect(level).toBeGreaterThan(1);
  expect(level).toBeLessThan(8);
  await page.getByRole('dialog').getByRole('button', { name: 'Local records', exact: true }).tap();
  const history = page.getByRole('list', { name: 'Recent Practice games' });
  await expect(history.getByRole('listitem')).toHaveCount(20);
  const bounds = (await history.boundingBox())!;
  const native = await Touch.open(page, { browserTiming: true });
  const suppressed = suppressScrollEnd ? await history.evaluateHandle((element) => {
    const suppress = (event: Event) => event.stopImmediatePropagation();
    element.addEventListener('scrollend', suppress, { capture: true });
    return () => element.removeEventListener('scrollend', suppress, { capture: true });
  }) : null;
  const scheduling = suppressScrollEnd ? await page.context().newCDPSession(page) : null;
  const scrolling = await observeNativeScroll(history);
  const readScroll = () => scrolling.evaluate((observer) => observer.read());
  try {
    await scheduling?.send('Emulation.setCPUThrottlingRate', { rate: 6 });
    expect(await scrolling.evaluate((observer) => observer.read())).toMatchObject({ distance: 0, released: false, ready: false });
    const from = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height - 30 };
    await native.down(from);
    await native.stroke(from, { x: from.x, y: bounds.y + 30 }, 8, 30);
    await expect.poll(() => scrolling.evaluate((observer) => observer.read().distance)).toBeGreaterThan(50);
    await expect.poll(() => scrolling.evaluate((observer) => observer.read().settled)).toBe(true);
    expect(await scrolling.evaluate((observer) => observer.read())).toMatchObject({ released: false, ready: false });
    await native.up();
    let state: Awaited<ReturnType<typeof readScroll>> | undefined;
    await expect.poll(async () => (state = await readScroll())).toMatchObject({ ready: true });
    // Same reading as the poll: a later throttled frame gap would reset settled.
    if (suppressScrollEnd) expect(state).toMatchObject({ released: true, ended: false, settled: true });
  } finally {
    await scrolling.evaluate((observer) => observer.dispose());
    await scrolling.dispose();
    await suppressed?.evaluate((dispose) => dispose());
    await suppressed?.dispose();
    await scheduling?.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await scheduling?.detach();
  }
  await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBeGreaterThan(50);
  const back = page.getByRole('dialog').getByRole('button', { name: 'Back', exact: true });
  await expect(back).toBeInViewport();
  expect(await page.getByRole('dialog').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('chill-records-touch-320.png') });
  await back.tap();
  await expect(slider).toHaveValue(String(level));
  await page.getByRole('dialog').getByRole('button', { name: 'Start', exact: true }).tap();
  await waitForTick(page);
  await expect(page.locator('[data-leaderboard]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Menu', exact: true }).tap();
  await expect(page.getByText(`Practice | Level ${level}`, { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription('Unranked: Practice has device-local records only.');
  await page.getByRole('button', { name: 'Resume', exact: true }).tap();
  await waitForTick(page);
  const layout = await expectGameplayHeader(page);
  const canvas = (await page.locator('canvas').boundingBox())!;
  const board = layout.boards[0];
  const centre = { x: canvas.x + board.well.x + board.well.width / 2, y: canvas.y + board.well.y + board.well.height / 2 };
  const touch = await Touch.open(page);
  const before = (await readMatch(page))!;
  await touch.tap(centre);
  await expect.poll(async () => (await readMatch(page))?.active?.rotation).toBe((before.active!.rotation + 1) % 4);
  const hold = board.pilots[0].hold;
  await touch.tap({ x: canvas.x + hold.x + hold.width / 2, y: canvas.y + hold.y + hold.height / 2 });
  await expect.poll(async () => (await readMatch(page))?.hold).not.toBeNull();
  await touch.down(centre);
  await touch.stroke(centre, { x: centre.x, y: centre.y - HARD_DROP_PIXELS * 2.5 }, 5, 2);
  await touch.up();
  await expect.poll(async () => (await readMatch(page))?.piecesPlaced).toBe(before.piecesPlaced + 1);
  expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards[0].stats.level)).toBe(level);
  await page.screenshot({ path: testInfo.outputPath('chill-touch-320.png') });
});

test('daily touch menus, hold, rotation and drop work at 320px', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/?e2e=1');
  await enableOnline(page, 'DailyTouch');
  await page.getByRole('button', { name: 'Daily Challenge', exact: true }).tap();
  await page.getByRole('button', { name: 'Leaderboard', exact: true }).tap();
  await expect(page.getByRole('combobox', { name: 'Match type', exact: true })).toHaveValue('dailyToday');
  await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption('dailyYesterday');
  await expect(page.getByText('Closed', { exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: 'Match type', exact: true }).selectOption('dailyToday');
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(page.getByRole('button', { name: 'Leaderboard', exact: true })).toBeFocused();
  await expect(page.getByRole('button', { name: /^Play Daily/ })).toBeEnabled();
  await expect(page.getByRole('button', { name: /^Play Daily/ })).toHaveAccessibleDescription('Unranked: sign in before starting.');
  await page.getByRole('button', { name: /^Play Daily/ }).tap();
  await waitForPiece(page);
  await waitForTick(page);
  await expect(page.locator('[data-leaderboard]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Menu', exact: true }).tap();
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription('Unranked: sign in before starting.');
  await page.getByRole('button', { name: 'Resume', exact: true }).tap();
  await waitForTick(page);
  const layout = await expectGameplayHeader(page);
  const hold = layout.boards[0].pilots[0].hold;
  const bounds = (await page.locator('canvas').boundingBox())!;
  const centre = { x: bounds.x + layout.boards[0].well.x + layout.boards[0].well.width / 2,
    y: bounds.y + layout.boards[0].well.y + layout.boards[0].well.height / 2 };
  const touch = await Touch.open(page);
  const before = (await readMatch(page))!;
  await touch.tap(centre);
  await expect.poll(async () => (await readMatch(page))?.active?.rotation).toBe((before.active!.rotation + 1) % 4);
  await touch.tap({ x: bounds.x + hold.x + hold.width / 2, y: bounds.y + hold.y + hold.height / 2 });
  await expect.poll(async () => (await readMatch(page))?.hold).not.toBeNull();
  await touch.down(centre);
  await touch.stroke(centre, { x: centre.x, y: centre.y - HARD_DROP_PIXELS * 2.5 }, 5, 2);
  await touch.up();
  await expect.poll(async () => (await readMatch(page))?.piecesPlaced).toBe(before.piecesPlaced + 1);
  await page.screenshot({ path: testInfo.outputPath('daily-touch-320.png') });
});

for (const players of [5, 6]) for (const wide of [false, true]) test(`${players}-player Co-op native touch owns P${players} Hold with wide=${wide}`, async ({ page }, testInfo) => {
  const playerId = `p${players}`;
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/?e2e=1');
  await page.getByRole('button', { name: /^Multiplayer/ }).tap();
  await page.getByRole('button', { name: /^Local/ }).tap();
  await page.getByRole('button', { name: String(players), exact: true }).tap();
  await page.getByRole('button', { name: wide ? /^Co-op Wide/ : /^Co-op One standard/ }).tap();
  for (let seat = 1; seat < players; seat++) await page.getByRole('button', { name: `P${seat} CPU Easy`, exact: true }).tap();
  await page.getByRole('button', { name: 'Start', exact: true }).tap();
  await waitForTick(page);
  await page.getByRole('button', { name: 'Menu', exact: true }).tap();
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Resume', exact: true }).tap();
  await waitForTick(page);
  expect((await readMatch(page, playerId))!.localPlayerId).toBe(playerId);
  const geometry = (await expectGameplayHeader(page)).boards[0]!;
  expect(geometry.pilots).toHaveLength(players);
  const hold = geometry.pilots[players - 1]!.hold;
  const bounds = (await page.locator('canvas').boundingBox())!;
  const touch = await Touch.open(page);
  const before = (await readMatch(page, playerId))!;
  await touch.tap({ x: bounds.x + hold.x + hold.width / 2, y: bounds.y + hold.y + hold.height / 2 });
  await expect.poll(async () => (await readMatch(page, playerId))!.hold).toBe(before.active!.type);
  const centre = { x: bounds.x + geometry.well.x + geometry.well.width / 2, y: bounds.y + geometry.well.y + geometry.well.height / 2 };
  await touch.down(centre);
  await touch.stroke(centre, { x: centre.x, y: centre.y - HARD_DROP_PIXELS * 2.5 }, 5, 2);
  await touch.up();
  await expect.poll(async () => (await readMatch(page, playerId))!.piecesPlaced).toBe(before.piecesPlaced + 1);
  await expectCanvasPixels(page);
  await page.screenshot({ path: testInfo.outputPath(`${players}-touch-${wide}-320.png`) });
});

for (const human of [3, 4]) {
  for (const { focused, chill, cosmic, architect } of [
    { focused: false, chill: false, cosmic: false, architect: false }, { focused: true, chill: false, cosmic: false, architect: false },
    { focused: false, chill: true, cosmic: false, architect: false }, { focused: true, chill: true, cosmic: false, architect: false },
    { focused: false, chill: false, cosmic: true, architect: false }, { focused: true, chill: false, cosmic: true, architect: false },
    { focused: false, chill: false, cosmic: false, architect: true }, { focused: true, chill: false, cosmic: false, architect: true },
  ]) {
    test(`${chill ? 'Chill ' : cosmic ? 'Cosmic ' : architect ? 'Architect ' : ''}Team War touch controls own P${human} on the second team with focus ${focused}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto('/?e2e=1');
      if (focused) {
        await page.getByRole('button', { name: 'Settings', exact: true }).tap();
        await openSettingsSection(page, 'gameplay', { tap: true });
        const focus = page.locator('section').filter({ has: page.getByText('Focus my board', { exact: true }) });
        await focus.getByRole('button', { name: 'On', exact: true }).tap();
        await leaveSettings(page, { tap: true });
      }
      await page.getByRole('button', { name: /Multiplayer/ }).tap();
      await page.getByRole('button', { name: /^Local/ }).tap();
      await page.getByRole('button', { name: /^Team War 2v2/ }).tap();
      if (cosmic) await page.getByRole('button', { name: /^Cosmic/ }).tap();
      if (architect) await page.getByRole('button', { name: /^Architect/ }).tap();
      let chillLevel = 1;
      if (chill) {
        await page.getByRole('button', { name: /^Chill/ }).tap();
        const slider = page.getByRole('slider', { name: 'Chill level' });
        const bounds = (await slider.boundingBox())!;
        await slider.tap({ position: { x: bounds.width * 0.1, y: bounds.height / 2 } });
        chillLevel = Number(await slider.inputValue());
        expect(chillLevel).toBeGreaterThan(1);
      }
      for (const seat of [1, 2, 3, 4].filter(seat => seat !== human)) {
        await page.getByRole('button', { name: `P${seat} CPU Easy`, exact: true }).tap();
      }
      await page.getByRole('button', { name: 'Start', exact: true }).tap();
      await waitForTick(page);
      await page.getByRole('button', { name: 'Menu', exact: true }).tap();
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
      if (chill) await expect(page.getByText(`Chill | Level ${chillLevel}`, { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Resume', exact: true }).tap();
      await waitForTick(page);
      const playerId = `p${human}`;
      expect(await page.evaluate(() => window.__neonfall?.localPlayerId)).toBe(playerId);
      const layout = await expectGameplayHeader(page);
      if (architect) await expectArchitectWells(page);
      const geometry = layout.boards[1]!;
      const hold = geometry.pilots[human - 3]!.hold;
      const touch = await Touch.open(page);
      const bounds = (await page.locator('canvas').boundingBox())!;
      const centre = {
        x: bounds.x + geometry.well.x + geometry.well.width / 2,
        y: bounds.y + geometry.well.y + geometry.well.height / 2,
      };
      const before = (await readMatch(page, playerId))!;
      await touch.tap(centre);
      await expect.poll(async () => (await readMatch(page, playerId))?.active?.rotation).toBe((before.active!.rotation + 1) % 4);
      await touch.tap({ x: bounds.x + hold.x + hold.width / 2, y: bounds.y + hold.y + hold.height / 2 });
      await expect.poll(async () => (await readMatch(page, playerId))?.hold).not.toBeNull();
      await touch.down(centre);
      await touch.stroke(centre, { x: centre.x, y: centre.y - HARD_DROP_PIXELS * 2.5 }, 5, 2);
      await touch.up();
      await expect.poll(async () => (await readMatch(page, playerId))?.piecesPlaced).toBe(before.piecesPlaced + 1);
      if (chill) expect(await page.evaluate((level) => window.__neonfall!.snapshot!.boards.every((board) => board.stats.level === level), chillLevel)).toBe(true);
      if (cosmic) expect(await page.evaluate(() => window.__neonfall!.snapshot!.gameMode)).toBe('cosmic');
      if (architect) expect(await page.evaluate(() => window.__neonfall!.snapshot!.gameMode)).toBe('architect');
      await page.screenshot({ path: testInfo.outputPath(`team-touch-p${human}-focus-${focused}-320.png`) });
    });
  }
}

test('Architect guide supports native touch scrolling and return at 320px', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/?e2e=1');
  const entry = page.getByRole('button', { name: 'How to play', exact: true });
  await entry.tap();
  await page.locator('[data-help-topic="architect"]').tap();
  const guide = page.getByTestId('architect-guide');
  await guide.getByRole('heading', { name: 'Architect blueprints', exact: true }).scrollIntoViewIfNeeded();
  const screen = guide.locator('..').locator('..').locator('..');
  expect(await screen.evaluate((element) => getComputedStyle(element).overflowY === 'auto' &&
    element.scrollHeight > element.clientHeight)).toBe(true);
  const scrolling = await observeNativeScroll(screen);
  const native = await Touch.open(page, { browserTiming: true });
  let held = false;
  try {
    const start = { x: 160, y: 500 };
    await native.down(start);
    held = true;
    await native.stroke(start, { x: 160, y: 220 }, 8, 30);
    await expect.poll(() => scrolling.evaluate((observer) => observer.read().distance)).toBeGreaterThan(50);
    await expect.poll(() => scrolling.evaluate((observer) => observer.read().settled)).toBe(true);
    await native.up();
    held = false;
    await expect.poll(() => scrolling.evaluate((observer) => observer.read().ready)).toBe(true);
  } finally {
    if (held) await native.up();
    await scrolling.evaluate((observer) => observer.dispose());
    await scrolling.dispose();
  }
  await expect(guide.locator('li')).toHaveCount(10);
  await expect(guide).toContainText('Speed bonus window: 180 active seconds');
  await expect(guide).toContainText('There are no skips.');
  await page.screenshot({ path: testInfo.outputPath('architect-guide-native-scroll-320.png') });
  const back = page.getByRole('button', { name: 'Back', exact: true });
  await back.scrollIntoViewIfNeeded();
  await back.tap();
  await expect(guide).toHaveCount(0);
  const topicEntry = page.locator('[data-help-topic="architect"]');
  await expect(topicEntry).toBeVisible();
  await back.tap();
  await expect(entry).toBeVisible();
  await expect(entry).toBeInViewport();
});

test('the separate legal page supports native touch scrolling and return at 320px', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/?e2e=1');
  const initialUrl = page.url();
  const entry = page.getByRole('button', { name: 'Terms & legal notice', exact: true });
  const title = page.getByRole('heading', { name: 'Terms & legal notice', exact: true });
  await expect(page.getByRole('article')).toHaveCount(0);
  await openAbout(page, { tap: true });
  await entry.tap();
  await expect(title).toBeInViewport();
  await expect(page.getByRole('article')).toHaveCount(2);
  const scrolling = await observeNativeScroll(title.locator('..').locator('..').locator('..'));
  const native = await Touch.open(page, { browserTiming: true });
  try {
    const start = { x: 160, y: 500 };
    await native.down(start);
    await native.stroke(start, { x: 160, y: 220 }, 8, 30);
    await expect.poll(() => scrolling.evaluate((observer) => observer.read().distance)).toBeGreaterThan(50);
    await expect.poll(() => scrolling.evaluate((observer) => observer.read().settled)).toBe(true);
    await native.up();
    await expect.poll(() => scrolling.evaluate((observer) => observer.read().ready)).toBe(true);
  } finally {
    await scrolling.evaluate((observer) => observer.dispose());
    await scrolling.dispose();
  }
  await page.screenshot({ path: testInfo.outputPath('legal-touch-scroll-320.png') });
  await expect(page.getByRole('article', { name: 'Legal notice', exact: true })).toContainText('independent, unofficial project made for fun');
  const back = page.getByRole('button', { name: 'Back', exact: true });
  await back.scrollIntoViewIfNeeded();
  await expect(back).toBeInViewport();
  await back.tap();
  await expect(entry).toBeFocused();
  await expect(entry).toBeInViewport();
  await expect(page.getByRole('article')).toHaveCount(0);
  const privacy = page.getByRole('button', { name: 'Privacy & data', exact: true });
  await privacy.tap();
  await expect(page.getByRole('heading', { name: 'Privacy & data', exact: true })).toBeInViewport();
  await expect(page.getByRole('article', { name: 'Online', exact: true })).toContainText('copies downloaded by others cannot be recalled.');
  await back.scrollIntoViewIfNeeded();
  await back.tap();
  await expect(privacy).toBeFocused();
  await expect(page.getByRole('article')).toHaveCount(0);
  await expect(page).toHaveURL(initialUrl);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.getByRole('button', { name: 'Back', exact: true }).tap();
  await expect(page.locator('[data-about-entry]')).toBeFocused();
  await page.getByRole('button', { name: /^Single Player/ }).tap();
  await expect(entry).toHaveCount(0);
  await page.locator('button[aria-describedby="solo-marathon-eligibility"]').tap();
  await waitForTick(page);
  await expect(entry).toHaveCount(0);
  await expectCanvasPixels(page);
  await page.getByRole('button', { name: 'Menu', exact: true }).tap();
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
  await expect(entry).toHaveCount(0);
});

test('license notices scroll by touch inside the game at 320px', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/?e2e=1');
  const initialUrl = page.url();
  const initialPages = page.context().pages().length;
  await openAbout(page, { tap: true });
  await page.getByRole('button', { name: 'Credits & licenses', exact: true }).tap();
  await page.getByRole('button', { name: 'License notices', exact: true }).tap();
  await expect(page.getByRole('article', { name: 'Third-party license notices', exact: true })).toBeVisible();
  const title = page.getByRole('heading', { name: 'License notices', exact: true });
  const back = page.getByRole('button', { name: 'Back', exact: true });
  await expect(back).toHaveCount(1);
  await expect(back).toBeInViewport();
  const backBounds = (await back.boundingBox())!;
  expect(backBounds.y + backBounds.height).toBeLessThanOrEqual((await title.boundingBox())!.y);
  const before = (await title.boundingBox())!.y;
  const touch = await Touch.open(page, { browserTiming: true });
  const scrolling = await observeNativeScroll(title.locator('..').locator('..'));
  try {
    const start = { x: 160, y: 500 };
    await touch.down(start);
    await touch.stroke(start, { x: 160, y: 220 }, 8, 30);
    await expect.poll(() => scrolling.evaluate((observer) => observer.read().distance)).toBeGreaterThan(100);
    await expect.poll(() => scrolling.evaluate((observer) => observer.read().settled)).toBe(true);
    await touch.up();
    await expect.poll(() => scrolling.evaluate((observer) => observer.read())).toMatchObject({ ready: true, ended: true });
  } finally {
    await scrolling.evaluate((observer) => observer.dispose());
    await scrolling.dispose();
  }
  await expect.poll(async () => (await title.boundingBox())!.y).toBeLessThan(before - 100);
  await expect(back).toBeInViewport();
  expect((await back.boundingBox())!.y).toBeLessThanOrEqual(backBounds.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('notices-touch-320.png') });
  expect(page.context().pages()).toHaveLength(initialPages);
  await expect(page).toHaveURL(initialUrl);
  await back.tap();
  await expect(page.getByRole('heading', { name: 'Credits & licenses', exact: true })).toBeVisible();
  await back.tap();
  await expect(page.getByRole('button', { name: 'Credits & licenses', exact: true })).toBeFocused();
  await back.tap();
  await expect(page.getByRole('button', { name: /^Single Player/ })).toBeVisible();
});

for (const direction of ['cw', 'ccw'] as const) {
  test(`stable rotation: touch taps retain Z columns when turning ${direction}`, async ({ page }, testInfo) => {
    await page.goto('/?e2e=1&renderer=canvas2d');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await openSettingsSection(page, 'gameplay');
    await page.getByRole('group', { name: 'Rotation mode' }).getByRole('button', { name: 'Stable alignment', exact: true }).click();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await openSettingsSection(page, 'controls');
    await page.getByRole('button', { name: direction === 'cw' ? 'Clockwise' : 'Counter-clockwise', exact: true }).click();
    await leaveSettings(page);
    await startMarathonWithSeed(page, 2);
    await waitForTick(page);
    const touch = await Touch.open(page);
    const centre = await playCentre(page);
    const columns: number[][] = [];
    for (let turn = 1; turn <= 3; turn++) {
      await touch.tap(centre);
      await expect.poll(async () => (await readMatch(page))?.active?.rotation)
        .toBe((turn * (direction === 'cw' ? 1 : 3)) % 4);
      const active = (await match(page)).active!;
      expect(active.type).toBe('Z');
      columns.push(pieceCells('Z', active.rotation as Rotation).map((cell) => active.x + cell.x).sort());
    }
    expect(columns[2]).toEqual(columns[0]);
    expect((await match(page)).piecesPlaced).toBe(0);
    await page.screenshot({ path: testInfo.outputPath(`stable-touch-${direction}.png`) });
  });
}

test.describe('touch controls', () => {
  let touch: Touch;
  let centre: Point;
  /** Sideways dragging follows the drawn column, which depends on the viewport. */
  let COL: number;

  test.beforeEach(async ({ page }) => {
    await openApp(page);
    await startSolo(page);
    touch = await Touch.open(page);
    centre = await playCentre(page);
    COL = await columnPixels(page);
  });

  /** Well past the distance and speed the hard drop asks for, so a busy machine still clears it. */
  async function flickUp(from: Point, dx = 0): Promise<void> {
    await touch.stroke(from, { x: from.x + dx, y: from.y - HARD_DROP_PIXELS * 2.5 }, 5, 2);
  }

  test('moves one cell per cell dragged sideways', { tag: '@smoke-touch' }, async ({ page }) => {
    const start = (await match(page)).active!.x;

    await touch.down(centre);
    await touch.stroke(centre, { x: centre.x + COL * 3, y: centre.y }, 6, 25);
    await touch.up();

    await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(start + 3);
  });

  test('follows the finger back, without lifting', async ({ page }) => {
    const start = (await match(page)).active!.x;

    await touch.down(centre);
    await touch.stroke(centre, { x: centre.x + COL * 3, y: centre.y }, 6, 25);
    await touch.stroke(
      { x: centre.x + COL * 3, y: centre.y },
      { x: centre.x - COL, y: centre.y },
      8,
      25,
    );
    await touch.up();

    await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(start - 1);
  });

  test('responds before a full column and follows repeated sweeps across the press position', async ({ page }) => {
    const before = await match(page);
    await touch.down(centre);
    for (const columns of [0.8, -0.8, 0.8, -0.8, 0.8, -0.8]) {
      await touch.move({ x: centre.x + COL * columns, y: centre.y });
      await expect.poll(async () => (await readMatch(page))?.active?.x)
        .toBe(before.active!.x + Math.sign(columns));
    }
    await touch.up();
    expect((await match(page)).active!.rotation).toBe(before.active!.rotation);
    expect((await match(page)).filled).toBe(before.filled);
  });

  for (const direction of [-1, 1]) {
    test(`tracks a sideways reversal with slight upward drift (${direction})`, async ({ page }) => {
      const start = (await match(page)).active!.x;
      await touch.down(centre);
      for (const [index, columns] of [1.25, 2.25, 3.25, 2.25, 1.25, 0.25, -1.25].entries()) {
        await touch.move({
          x: centre.x + direction * COL * columns,
          y: centre.y - 2 * (index + 1),
        });
      }
      await touch.up();
      await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(start - direction);
    });
  }

  test('lowers the piece one cell per cell dragged down', { tag: '@smoke-touch' }, async ({ page }) => {
    await touch.down(centre);
    const before = await match(page);

    await touch.stroke(centre, { x: centre.x, y: centre.y + ROW * 4 }, 8, 25);

    // Each commanded row scores one point; gravity may also move the piece but never scores.
    await expect.poll(async () => (await readMatch(page))?.score).toBe(before.score + 4);
    const after = await match(page);
    expect(after.active!.y).toBeGreaterThanOrEqual(before.active!.y + 4);
    expect(after.filled).toBe(before.filled);
    await touch.up();
  });

  for (const direction of [-1, 1]) {
    test(`lowers then steers sideways without lifting (${direction})`, async ({ page }) => {
      const before = await match(page);
      const low = { x: centre.x, y: centre.y + ROW * 3 };
      await touch.down(centre);
      await touch.stroke(centre, low, 6, 25);
      await expect.poll(async () => (await readMatch(page))?.score).toBe(before.score + 3);
      const lowered = await match(page);
      await touch.stroke(low, { x: low.x + direction * COL * 2, y: low.y }, 6, 25);
      await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(before.active!.x + direction * 2);
      await touch.move({ x: low.x - direction * COL * 0.8, y: low.y });
      await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(before.active!.x - direction);
      await touch.up();
      const after = await match(page);
      expect(after.active!.y).toBeGreaterThanOrEqual(lowered.active!.y);
      expect(after.active!.rotation).toBe(before.active!.rotation);
      expect(after.score).toBe(before.score + 3);
      expect(after.filled).toBe(before.filled);
    });
  }

  test('stops descending the moment the finger stops', async ({ page }) => {
    const before = await match(page);
    await touch.down(centre);
    await touch.stroke(centre, { x: centre.x, y: centre.y + ROW * 3 }, 6, 25);
    await expect.poll(async () => (await readMatch(page))?.score).toBe(before.score + 3);

    const held = await match(page);
    // Observe beyond a gravity step: only commanded descent earns soft-drop points.
    await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(held.tick + 60);
    const after = await match(page);
    expect(after.score).toBe(held.score);
    expect(after.filled).toBe(held.filled);

    await touch.up();
  });

  test('never raises the piece when the finger is pulled back up', async ({ page }) => {
    await touch.down(centre);
    await touch.stroke(centre, { x: centre.x, y: centre.y + ROW * 3 }, 6, 25);
    await pause(120);
    const deep = (await match(page)).active!.y;

    await touch.stroke(
      { x: centre.x, y: centre.y + ROW * 3 },
      { x: centre.x, y: centre.y },
      6,
      25,
    );
    await pause(150);

    expect((await match(page)).active!.y).toBeGreaterThanOrEqual(deep);
    await touch.up();
  });

  test('ratchets: a second downward stroke keeps descending', async ({ page }) => {
    const before = await match(page);
    const low = { x: centre.x, y: centre.y + ROW * 3 };

    await touch.down(centre);
    await touch.stroke(centre, low, 6, 25);
    await touch.stroke(low, centre, 6, 25);
    await touch.stroke(centre, low, 6, 25);
    /*
     * Two strokes of three cells, less whatever the re-anchor rounds away: it only
     * re-anchors once a full cell has been given back, so a reversal can cost a cell.
     * Score counts those commanded rows without including natural gravity.
     */
    await expect.poll(async () => (await readMatch(page))?.score ?? 0).toBeGreaterThan(before.score + 3);
    const after = await match(page);
    expect(after.score).toBeLessThanOrEqual(before.score + 6);
    expect(after.filled).toBe(before.filled);

    await touch.up();
  });

  test('hard drops on a fast upward flick', async ({ page }) => {
    const before = await match(page);

    await touch.down(centre);
    await flickUp(centre);
    await touch.up();

    await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBe(before.filled + 4);
    const after = await match(page);
    expect(after.lowestRow).toBe(after.height - 1);
  });

  test('does not hard drop on a slow upward swipe', async ({ page }) => {
    const before = await match(page);
    await touch.down(centre);
    await touch.stroke(centre, { x: centre.x, y: centre.y - HARD_DROP_PIXELS * 2.5 }, 10, 100);
    await touch.up();
    await pause(300);
    expect((await match(page)).filled).toBe(before.filled);
  });

  test('steers the next piece despite a small vertical wobble at the start of the swipe', async ({ page }) => {
    const before = await match(page);
    await touch.down(centre);
    await flickUp(centre);
    await touch.up();
    await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBe(before.filled + 4);
    const next = (await match(page)).active!;

    await touch.down(centre);
    await touch.move({ x: centre.x + 2, y: centre.y + 13 });
    await touch.stroke(
      { x: centre.x + 2, y: centre.y + 13 },
      { x: centre.x - COL * 2.25, y: centre.y + 13 },
      5,
      25,
    );
    await touch.up();

    await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(next.x - 2);
    expect((await match(page)).active!.rotation).toBe(next.rotation);
  });

  test('accepts the first swipe when a new touch starts immediately after a hard drop', async ({ page }) => {
    const before = await match(page);
    await touch.down(centre);
    await flickUp(centre);
    await touch.up();
    await touch.down(centre);
    await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBe(before.filled + 4);
    const next = (await match(page)).active!;

    await touch.move({ x: centre.x - COL * 2.25, y: centre.y });
    await touch.up();

    await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(next.x - 2);
  });

  test('preserves the first movement after a spawn with the finger still held', async ({ page }) => {
    const before = await match(page);
    const low = { x: centre.x, y: centre.y + ROW * 2 };
    await touch.down(centre);
    await touch.stroke(centre, low, 4, 25);

    // Spawn deterministically without releasing the touch or adding a stationary move.
    await page.keyboard.press('Space');
    await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBe(before.filled + 4);
    const next = (await match(page)).active!;

    await touch.move({ x: low.x - COL * 2.25, y: low.y });
    await touch.up();

    await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(next.x - 2);
  });

  test('drops after a sideways drag, in one continuous gesture', async ({ page }) => {
    const before = await match(page);
    const across = { x: centre.x - COL * 2, y: centre.y };

    await touch.down(centre);
    await touch.stroke(centre, across, 6, 25);
    await flickUp(across);
    await touch.up();

    await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBe(before.filled + 4);
  });

  test('drops where it was aimed, even when the flick arcs sideways', async ({ page }) => {
    const before = await match(page);
    const across = { x: centre.x - COL * 3, y: centre.y };

    await touch.down(centre);
    await touch.stroke(centre, across, 6, 25);
    await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(before.active!.x - 3);
    const placed = (await match(page)).active!.x;

    // A thumb pivots as it rises, so the flick carries back sideways on the way up.
    await flickUp(across, COL);
    await touch.up();

    await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBe(before.filled + 4);

    // The next piece spawns centred, so the landing is read off the board itself.
    const landed = await match(page);
    expect(landed.lowestRow).toBe(landed.height - 1);
    expect(placed).toBe(before.active!.x - 3);
  });

  test('refuses a diagonal swipe, where the sideways travel dominates', async ({ page }) => {
    const before = await match(page);

    await touch.down(centre);
    await touch.stroke(centre, { x: centre.x - 200, y: centre.y - HARD_DROP_PIXELS * 1.2 }, 5, 3);
    await touch.up();

    await pause(300);
    expect((await match(page)).filled).toBe(before.filled);
  });

  test('taps to rotate', async ({ page }) => {
    const start = (await match(page)).active!.rotation;

    await touch.tap(centre);

    await expect.poll(async () => (await readMatch(page))?.active?.rotation).toBe(
      (start + 1) % 4,
    );
  });

  test('holds on a two-finger tap', { tag: '@smoke-touch' }, async ({ page }) => {
    expect((await match(page)).hold).toBeNull();

    await touch.tap(centre, 2);

    await expect.poll(async () => (await readMatch(page))?.hold).not.toBeNull();
  });

  for (const releaseAfterResume of [false, true]) {
    test(`accepts fresh gestures after pausing with a finger released ${releaseAfterResume ? 'after resuming' : 'while paused'}`, async ({ page }) => {
      await waitForTick(page);
      await touch.down(centre);
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
      if (!releaseAfterResume) await touch.up();
      await resumeMatch(page);

      const before = await match(page);
      if (releaseAfterResume) {
        await touch.stroke(centre, { x: centre.x + COL * 2, y: centre.y }, 4, 25);
        await touch.up();
        await waitForTick(page);
        expect((await match(page)).active!.x).toBe(before.active!.x);
        expect((await match(page)).active!.rotation).toBe(before.active!.rotation);
      }
      await touch.down(centre);
      await touch.stroke(centre, { x: centre.x + COL * 2, y: centre.y }, 4, 25);
      await touch.up();
      await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(before.active!.x + 2);
      await touch.tap(centre);
      await expect.poll(async () => (await readMatch(page))?.active?.rotation).toBe((before.active!.rotation + 1) % 4);
      expect((await match(page)).hold).toBeNull();
    });
  }
});

test.describe('touch controls after Play again', () => {
  for (const mode of ['Marathon', 'Sprint', 'Ultra', 'Blitz'] as const) {
    for (const fingerHeld of [false, true]) {
      test(`${mode}: restarts with a finger ${fingerHeld ? 'held at game over' : 'already released'}`, async ({ page }) => {
        await openApp(page, { seed: true });
        await startSolo(page, mode);
        await waitForTick(page);
        const touch = await Touch.open(page);
        const centre = await playCentre(page);
        const col = await columnPixels(page);
        await touch.tap(centre);
        if (fingerHeld) await touch.down(centre);

        // End the match deterministically while preserving the physical touch state.
        await finishMatch(page);
        const restart = page.getByRole('button', { name: 'Play again', exact: true });
        await expect(restart).toBeVisible();
        if (fingerHeld) await touch.up();
        await restart.tap();
        await expect(restart).toHaveCount(0);
        await waitForTick(page);

        const before = await match(page);
        expect(before.filled).toBe(0);
        await touch.down(centre);
        await touch.stroke(centre, { x: centre.x + col * 2, y: centre.y }, 4, 25);
        await touch.up();
        await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(before.active!.x + 2);
        await touch.tap(centre);
        await expect.poll(async () => (await readMatch(page))?.active?.rotation).toBe((before.active!.rotation + 1) % 4);
        expect((await match(page)).hold).toBeNull();

        await touch.down(centre);
        await touch.stroke(centre, { x: centre.x, y: centre.y + ROW * 2 }, 4, 25);
        await touch.up();
        await expect.poll(async () => (await readMatch(page))?.score).toBe(before.score + 2);
        await touch.down(centre);
        await touch.stroke(centre, { x: centre.x, y: centre.y - HARD_DROP_PIXELS * 2.5 }, 5, 2);
        await touch.up();
        await expect.poll(async () => (await readMatch(page))?.filled).toBe(4);
        await touch.tap(centre, 2);
        await expect.poll(async () => (await readMatch(page))?.hold).not.toBeNull();
      });
    }
  }
});

test('Go online is tapped through to a dealt guest gamer tag', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/?e2e=1&renderer=null');
  const online = page.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: 'Online', exact: true });
  await online.tap();
  const dialog = page.getByRole('dialog', { name: 'Go online', exact: true });
  await expect(dialog.getByRole('button', { name: 'Sign in with Google', exact: true })).toBeVisible();
  const dealt = dialog.locator('[data-guest-preview]');
  await expect(dealt).toHaveText(/^~Anon-\d{5}$/);
  const tag = await dealt.textContent();
  await dialog.getByRole('button', { name: 'Continue', exact: true }).tap();
  await expect(dialog).toHaveCount(0);
  await expect(online).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-guest-name]')).toHaveText(tag!);
});
