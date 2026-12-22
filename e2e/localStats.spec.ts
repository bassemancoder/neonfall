import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import { finishLocalPlayer, leaveSettings, openApp, openSettingsSection, waitForTick } from './harness';
import { installPad, press } from './gamepadHarness';
import type { ChillStats } from '../packages/web/src/app/chill/chillStats';

const RUN = { score: 12345, lines: 40, elapsedTicks: 3600, piecesPlaced: 100, at: 123 };
const SAVED = {
  networkMode: 'online',
  nickname: 'Anon-10201',
  playerId: 'local-stats-test-device',
  settingsVersion: 2,
  settings: { tapRotation: 'ccw', softDropMultiplier: 35, sound: false, music: false },
  bests: { marathon: RUN, sprint: RUN, ultra: RUN, blitz: RUN },
  history: { marathon: [RUN], sprint: [RUN], ultra: [RUN], blitz: [RUN] },
};

async function chillSetup(page: Page, matchType: RegExp, level = 5): Promise<void> {
  await page.addInitScript(() => {
    const saved = JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}');
    localStorage.setItem('neonfall.v1', JSON.stringify({ ...saved, settingsVersion: 2,
      settings: { ...saved.settings, music: false, sound: false } }));
  });
  await page.goto('/?e2e=1');
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
  await page.getByRole('button', { name: matchType }).click();
  await page.getByRole('button', { name: /^Chill/ }).click();
  const slider = page.getByRole('slider', { name: 'Chill level', exact: true });
  await slider.press('Home');
  for (let selected = 1; selected < level; selected++) await slider.press('ArrowRight');
}

async function chillData(page: Page): Promise<ChillStats> {
  return page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').chillStats ?? { bests: {}, history: {} });
}

for (const variant of [
  { category: 'coop', label: /^Co-op One standard/ },
  { category: 'coopExtended', label: /^Co-op Wide/ },
  { category: 'versus', label: /^Versus One board/ },
  { category: 'versusWar', label: /^Versus War One board/ },
  { category: 'versusWarPowers', label: /^Versus War: Powers/ },
  { category: 'teamWar', label: /^Team War 2v2/ },
] as const) {
  test(`Chill saves the owned ${variant.category} result and restores its local records`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await chillSetup(page, variant.label);
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await waitForTick(page);
    await finishLocalPlayer(page, { playerId: 'p1', key: 'Space' });
    await expect.poll(async () => (await chillData(page)).history[variant.category]?.length).toBe(1);
    const record = (await chillData(page)).history[variant.category]![0];
    const stats = await page.evaluate(() => window.__neonfall!.snapshot!.boards.find((board) => board.pilots.some((pilot) => pilot.playerId === 'p1'))!.stats);
    expect(record).toMatchObject({ level: 5, seat: 0, source: 'local', score: stats.score,
      lines: stats.lines, piecesPlaced: stats.piecesPlaced, elapsedTicks: stats.elapsedTicks });
    expect(record.score).toBeGreaterThan(0);
    await expect(page.getByRole('status')).toContainText('local best');
    await page.getByRole('button', { name: 'See the board', exact: true }).click();
    await page.getByRole('button', { name: 'Results', exact: true }).click();
    expect((await chillData(page)).history[variant.category]).toHaveLength(1);
    await chillSetup(page, variant.label);
    const entry = page.getByRole('button', { name: 'Local records', exact: true });
    await entry.click();
    await expect(page.getByRole('combobox', { name: 'Chill record type' })).toHaveValue(variant.category);
    await expect(page.getByRole('list', { name: 'Recent Chill games' }).getByRole('listitem')).toHaveCount(1);
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
    await expect(entry).toBeFocused();
  });
}

test('Chill saves the first human on Team B when P1 is a CPU', async ({ page }) => {
  await chillSetup(page, /^Team War 2v2/, 1);
  for (const seat of [1, 3, 4]) await page.getByRole('button', { name: `P${seat} CPU Easy`, exact: true }).click();
  await page.getByRole('button', { name: 'Team A, lane 2: Player 2', exact: true }).click();
  await page.getByRole('button', { name: 'Team B, lane 2: CPU 4', exact: true }).click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await waitForTick(page);
  await finishLocalPlayer(page, { playerId: 'p2', key: 'ShiftLeft' });
  await expect.poll(async () => (await chillData(page)).history.teamWar?.length).toBe(1);
  expect((await chillData(page)).history.teamWar![0]).toMatchObject({ seat: 1, team: 'B', botCount: 3, level: 1 });
  await expect(page.getByRole('status')).toContainText('Team B');
});

test('Chill bot-only games finish without creating local records', async ({ page }) => {
  await chillSetup(page, /^Team War 2v2/, 20);
  for (const seat of [1, 2, 3, 4]) await page.getByRole('button', { name: `P${seat} CPU Easy`, exact: true }).click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByLabel('Team results', { exact: true })).toBeVisible({ timeout: 20000 });
  expect(await chillData(page)).toEqual({ bests: {}, history: {} });
  await expect(page.getByText(/local best/)).toHaveCount(0);
});

async function openSettings(page: Page): Promise<void> {
  await page.addInitScript((saved) => {
    if (sessionStorage.getItem('neonfall.e2e.stats-seeded') === '1') return;
    localStorage.setItem('neonfall.v1', JSON.stringify(saved));
    localStorage.setItem('unrelated-settings-reset-test', 'keep-me');
    sessionStorage.setItem('neonfall.e2e.stats-seeded', '1');
  }, SAVED);
  await openApp(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await openSettingsSection(page, 'data');
}

async function savedData(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}'));
}

test('reset requires confirmation and cancellation restores focus without changing data', async ({ page }) => {
  await openSettings(page);
  const before = await savedData(page);
  const reset = page.getByRole('button', { name: 'Reset local stats', exact: true });

  for (const action of ['Escape', 'Cancel', 'Enter']) {
    await reset.click();
    const dialog = page.getByRole('dialog', { name: 'Reset local stats?', exact: true });
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await expect(dialog).toContainText('online leaderboard scores will stay unchanged');
    if (action === 'Cancel') await dialog.getByRole('button', { name: action, exact: true }).click();
    else await page.keyboard.press(action);
    await expect(dialog).toHaveCount(0);
    await expect(reset).toBeFocused();
    expect(await savedData(page)).toEqual(before);
  }
});

for (const width of [320, 390, 1440]) {
  test(`clears only local stats and fits the confirmation at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await openSettings(page);
    const before = await savedData(page);
    const writes: string[] = [];
    page.on('request', (request) => {
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method())) writes.push(request.url());
    });
    const reset = page.getByRole('button', { name: 'Reset local stats', exact: true });
    await reset.click();
    const dialog = page.getByRole('dialog', { name: 'Reset local stats?', exact: true });
    for (const control of [dialog, dialog.getByRole('button', { name: 'Reset local stats', exact: true })]) {
      const bounds = (await control.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      expect(bounds.y).toBeGreaterThanOrEqual(0);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(900);
    }
    await page.screenshot({ path: testInfo.outputPath('reset-local-stats.png') });
    await dialog.getByRole('button', { name: 'Reset local stats', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('status')).toHaveText('Local stats reset.');
    await expect(reset).toBeFocused();
    expect(await savedData(page)).toEqual({ ...before, bests: {}, history: {} });
    expect(await page.evaluate(() => localStorage.getItem('unrelated-settings-reset-test'))).toBe('keep-me');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await openSettingsSection(page, 'controls');
    await expect(page.getByRole('button', { name: 'Counter-clockwise', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await openSettingsSection(page, 'gameplay');
    await expect(page.getByRole('slider', { name: 'Soft drop speed' })).toHaveValue('35');
    expect(writes).toEqual([]);

    await leaveSettings(page);
    await expect(page.getByRole('button', { name: 'Online', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    expect(await savedData(page)).toEqual({ ...before, bests: {}, history: {} });
  });
}

test('reports a storage failure without claiming success or removing saved data', async ({ page }) => {
  await openSettings(page);
  const before = await savedData(page);
  await page.getByRole('button', { name: 'Reset local stats', exact: true }).click();
  await page.evaluate(() => {
    Storage.prototype.setItem = () => { throw new Error('Storage unavailable'); };
  });
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Reset local stats', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveText('Could not reset local stats. Your saved data has not been changed.');
  await expect(page.getByText('Local stats reset.', { exact: true })).toHaveCount(0);
  expect(await savedData(page)).toEqual(before);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
});

test('controller defaults to cancel and can explicitly confirm the local reset', async ({ page }) => {
  await installPad(page);
  await openSettings(page);
  const before = await savedData(page);
  const reset = page.getByRole('button', { name: 'Reset local stats', exact: true });
  await reset.click();
  await press(page, 0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await savedData(page)).toEqual(before);

  await reset.click();
  await press(page, 13);
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Reset local stats', exact: true })).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('status')).toHaveText('Local stats reset.');
  expect(await savedData(page)).toEqual({ ...before, bests: {}, history: {} });
});
