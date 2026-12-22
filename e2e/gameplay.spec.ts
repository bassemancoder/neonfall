import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import { BACKEND_URL, chooseLanguage, dropPiece, expectArchitectPanel, expectArchitectRecording, expectCanvasPixels, expectGameplayHeader, finishLocalPlayer, finishMatch as finishSeededRun, leaveSettings, match, observeArchitectRecording, openApp, openSettingsSection, pressSystemBack, readMatch, restartLocalMatch, resumeMatch, startLocalVersus, startSolo, waitForPiece } from './harness';
import type { ChillStats } from '../packages/web/src/app/chill/chillStats';
import { Match, soloMatchConfig } from '@neonfall/core/game';
import { HeuristicBot } from '@neonfall/core/bot/HeuristicBot';
import type { InputAction } from '@neonfall/core/engine/actions';
import { createCosmicState } from '@neonfall/core/engine/cosmic';
import { createRng, nextInt } from '@neonfall/core/engine/rng';
import { pieceCells } from '@neonfall/core/engine/pieces';
import { NEON_THEME } from '../packages/web/src/render/theme';
import { blueprintRequirement } from '../packages/web/src/app/architectLabels';
import type * as CosmicEffectsModule from '../packages/web/src/render/canvas2d/effects';

test.describe('Architect', () => {
  test.use({ realCountdown: true });

  // This seeded shuffle opens with Foundation/Tower/Precision for legal-input completion coverage.
  const seed = 964;
  const gameConfig = { rotationMode: 'stable', softDropMultiplier: 40 } as const;

  async function prepare(page: Page, matchSeed = seed) {
    await observeArchitectRecording(page);
    await page.addInitScript((seed) => {
      Math.random = () => (seed + 0.25) / 0x7fffffff;
      localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2,
        settings: { music: false, sound: false, rotationMode: 'stable', softDropMultiplier: 40 },
        bests: { marathon: { score: 1234, lines: 10, elapsedTicks: 600 } },
      }));
    }, matchSeed);
    await page.goto('/?e2e=1&testClock=manual');
    await expect.poll(() => page.evaluate(() => window.__neonfallE2E !== undefined)).toBe(true);
  }

  async function advance(page: Page, ticks: number) {
    return page.evaluate(async (ticks) => {
      const driver = window.__neonfallE2E!;
      let checkpoint = await driver.ready();
      for (let remaining = ticks; remaining > 0; remaining -= 600) {
        checkpoint = await driver.advance(Math.min(remaining, 600));
      }
      await driver.painted(checkpoint);
      return checkpoint;
    }, ticks);
  }

  async function input(page: Page, action: InputAction) {
    const keys: Partial<Record<InputAction, string>> = {
      moveLeft: 'ArrowLeft', moveRight: 'ArrowRight', rotateCw: 'ArrowUp',
      rotateCcw: 'KeyZ', hold: 'ShiftRight', hardDrop: 'Space',
    };
    const key = keys[action];
    expect(key, `The planner must use an ordinary keyboard binding: ${action}`).toBeDefined();
    const mark = await page.evaluate(() => window.__neonfallE2E!.markInput());
    await page.keyboard.press(key!);
    await page.evaluate(({ mark, action }) => window.__neonfallE2E!.input(mark, 'p1', action), { mark, action });
  }

  async function start(page: Page) {
    await page.getByRole('button', { name: /^Single Player/ }).click();
    const choice = page.locator('[data-solo-mode="architect"]');
    await expect(choice).toHaveAccessibleName(/^Architect(?! \(Prototype\))/);
    await expect(choice).not.toContainText(/Best|Recent/);
    await choice.click();
    await expect(page.getByRole('status').filter({ hasText: 'Play begins' })).toBeVisible();
    expect((await snapshot(page)).tick).toBe(0);
    expect((await snapshot(page)).boards[0].architect!.speedBonus).toBe(500);
    return advance(page, 0);
  }

  const snapshot = (page: Page) => page.evaluate(() => window.__neonfall!.snapshot!);
  const records = (page: Page) => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}') as Record<string, unknown>;
    return { bests: saved.bests, history: saved.history, chillStats: saved.chillStats };
  });

  async function flushPausedHud(page: Page, reward?: number) {
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
    const paused = await snapshot(page);
    await expect(page.getByTestId('architect-panel')).toHaveAttribute('data-speed-bonus', String(paused.boards[0].architect!.speedBonus));
    const details = page.getByTestId('architect-details');
    await expect(details).toBeVisible();
    await expect(details).toContainText(blueprintRequirement(paused.boards[0].architect!.current));
    await expect(details).toContainText(blueprintRequirement(paused.boards[0].architect!.next));
    await expect(details.locator('[data-diagram] svg')).toBeVisible();
    if (reward !== undefined) await expect(details.getByTestId('architect-completion')).toContainText(`+${reward}`);
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await advance(page, 0);
    expect(await snapshot(page)).toEqual(paused);
  }

  async function expectArchitectPixels(page: Page) {
    await page.evaluate(async () => {
      const driver = window.__neonfallE2E!;
      const checkpoint = await driver.ready();
      const frame = await driver.painted(checkpoint);
      await driver.painted(checkpoint, frame.frame);
    });
    const board = (await snapshot(page)).boards[0];
    const active = board.pilots[0].active!;
    expect(active).not.toBeNull();
    const cells = pieceCells(active.type, active.rotation).map((cell) => ({
      x: active.x + cell.x, y: active.y + cell.y - board.dimensions.visibleTop,
    }));
    expect(cells.every((cell) => cell.y >= 0)).toBe(true);
    const samples = await page.evaluate((cells) => {
      const canvas = document.querySelector('canvas')!;
      const scale = canvas.width / canvas.getBoundingClientRect().width;
      const { well, columnPixels } = window.__neonfall!;
      return cells.map((cell) => Array.from(canvas.getContext('2d')!.getImageData(
        Math.floor((well.x + (cell.x + 0.5) * columnPixels) * scale),
        Math.floor((well.y + (cell.y + 0.55) * columnPixels) * scale), 1, 1,
      ).data).slice(0, 3));
    }, cells);
    const color = Number.parseInt(NEON_THEME.pieceColors[active.type].slice(1), 16);
    const rgb = [color >> 16, (color >> 8) & 255, color & 255];
    for (const sample of samples) {
      expect(sample.every((channel, index) => Math.abs(channel - rgb[index]) < 55),
        JSON.stringify({ actual: sample, expected: rgb, type: active.type })).toBe(true);
    }
  }

  test('compact Architect text cannot paint outside its reserved header even with oversized text', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await prepare(page);
    await start(page);
    await advance(page, 1);
    await expectArchitectPanel(page);
    const before = await snapshot(page);
    const saved = await page.getByTestId('architect-panel').evaluate((panel) => {
      const targets = [panel, panel.querySelector('h2')!, panel.querySelector('[data-testid="architect-hint"]')!];
      const saved = targets.map((element) => ({ style: element.getAttribute('style'), text: element.textContent }));
      for (const element of targets.slice(1)) {
        const text = element as HTMLElement;
        text.style.fontSize = '32px';
        text.style.color = '#00ff00';
        text.textContent = 'MMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMM';
      }
      return saved;
    });
    const spillPixels = async () => {
      const png = (await page.screenshot()).toString('base64');
      return page.getByTestId('architect-panel').evaluate(async (panel, png) => {
        const bounds = panel.getBoundingClientRect();
        const bytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        try {
          const surface = document.createElement('canvas');
          surface.width = bitmap.width;
          surface.height = bitmap.height;
          const context = surface.getContext('2d')!;
          context.drawImage(bitmap, 0, 0);
          const scale = bitmap.width / innerWidth;
          const height = Math.min(bitmap.height, Math.ceil((bounds.bottom + 80) * scale));
          const pixels = context.getImageData(0, 0, bitmap.width, height).data;
          let inside = 0;
          let outside = 0;
          for (let y = 0; y < height; y++) for (let x = 0; x < bitmap.width; x++) {
            const offset = (y * bitmap.width + x) * 4;
            if (pixels[offset] >= 25 || pixels[offset + 1] <= 220 || pixels[offset + 2] >= 25) continue;
            const cssX = (x + 0.5) / scale;
            const cssY = (y + 0.5) / scale;
            if (cssX >= bounds.left && cssX < bounds.right && cssY >= bounds.top && cssY < bounds.bottom) inside++;
            else outside++;
          }
          return { inside, outside };
        } finally { bitmap.close(); }
      }, png);
    };
    try {
      const contained = await spillPixels();
      expect(contained.inside).toBeGreaterThan(20);
      expect(contained.outside).toBe(0);
      await page.getByTestId('architect-panel').evaluate((panel) => {
        for (const element of [panel, panel.querySelector('h2')!, panel.querySelector('[data-testid="architect-hint"]')!]) {
          const text = element as HTMLElement;
          text.style.overflow = 'visible';
          text.style.textOverflow = 'clip';
        }
      });
      expect((await spillPixels()).outside, 'The pixel check must detect a deliberately broken overflow guard').toBeGreaterThan(50);
      await page.getByTestId('architect-panel').evaluate((panel) => {
        for (const element of [panel, panel.querySelector('h2')!, panel.querySelector('[data-testid="architect-hint"]')!]) {
          const text = element as HTMLElement;
          text.style.removeProperty('overflow');
          text.style.removeProperty('text-overflow');
        }
      });
      expect((await spillPixels()).outside).toBe(0);
    } finally {
      await page.getByTestId('architect-panel').evaluate((panel, saved) => {
        const targets = [panel, panel.querySelector('h2')!, panel.querySelector('[data-testid="architect-hint"]')!];
        targets.forEach((element, index) => {
          const value = saved[index]!;
          if (value.style === null) element.removeAttribute('style');
          else element.setAttribute('style', value.style);
          if (index > 0) element.textContent = value.text;
        });
      }, saved);
    }
    expect(await snapshot(page)).toEqual(before);
    await expectArchitectPanel(page);
    await expectArchitectPixels(page);
  });

  test('legal keyboard clears earn the exact reward and activate a fresh blueprint', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    const simulation = new Match(soloMatchConfig({ gameMode: 'architect', seed, gameConfig }));
    const ordinary = new Match(soloMatchConfig({ gameMode: 'marathon', seed, gameConfig }));
    const planner = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty: 'normal', rng: createRng(seed), rotationMode: 'stable' });
    const frames: Array<{ tick: number; actions: readonly InputAction[] }> = [];
    for (let tick = 1; tick <= 3600 && !simulation.finished; tick++) {
      const view = simulation.snapshot();
      const board = view.boards[0];
      const planned = planner.observe({ tick: view.tick, matchMode: 'solo', gameMode: 'architect',
        board, pilot: board.pilots[0], opponents: [] });
      // Keep the planner on ordinary keyboard bindings, without enabling a CPU seat.
      const actions = planned.flatMap((action): InputAction[] => action === 'rotateFlip' ? ['rotateCw', 'rotateCw']
        : action === 'moveDown' ? ['hardDrop'] : [action]);
      if (actions.length > 0) frames.push({ tick, actions });
      simulation.enqueue('p1', actions);
      ordinary.enqueue('p1', actions);
      simulation.step();
      ordinary.step();
      if (simulation.snapshot().boards[0].architect!.completed > 0) break;
    }
    const expected = simulation.snapshot();
    const reward = 500 + Math.floor(500 * (3600 - expected.tick) / 3600);
    expect(expected.boards[0].architect!.completed).toBe(1);
    expect(expected.boards[0].stats.lines).toBeGreaterThanOrEqual(6);
    expect(reward).toBeGreaterThan(500);
    await prepare(page);
    const beforeRecords = await records(page);
    const uploads: string[] = [];
    page.on('request', (request) => { if (request.method() === 'POST' && request.url().includes('/scores')) uploads.push(request.url()); });
    await start(page);
    let tick = 0;
    for (const frame of frames) {
      if (frame.tick > tick + 1) await advance(page, frame.tick - tick - 1);
      for (const action of frame.actions) await input(page, action);
      tick = (await advance(page, 1)).tick;
      const actual = (await snapshot(page)).boards[0];
      expect(actual.clearDelay).toBe(0);
      expect(actual.pendingClearRows).toEqual([]);
      if (actual.architect!.completed === 0) {
        expect(actual.architect!.progress).toBe(actual.stats.lines);
        expect(actual.architect!.speedBonus).toBe(Math.floor(500 * (3600 - tick) / 3600));
      }
    }
    if (tick < expected.tick) await advance(page, expected.tick - tick);
    const completed = (await snapshot(page)).boards[0];
    expect(completed.architect).toEqual({
      current: 'tower', next: 'precision', progress: 0, target: 1, baseReward: 500,
      speedBonus: 500, maxSpeedBonus: 500, remainingTicks: 5400, completed: 1,
      lastCompletion: { blueprint: 'foundation', reward, tick: expected.tick },
      expired: 0, lastExpiry: null,
    });
    expect(completed.stats).toEqual(expected.boards[0].stats);
    expect(completed.stats.score).toBe(ordinary.snapshot().boards[0].stats.score + reward);
    expect(completed.pilots[0].stats.score).toBe(completed.stats.score);
    expect(Array.from(completed.cells)).toEqual(Array.from(ordinary.snapshot().boards[0].cells));
    expect(completed.pilots[0].hold).toBe(ordinary.snapshot().boards[0].pilots[0].hold);
    expect(completed.pilots[0].next).toEqual(ordinary.snapshot().boards[0].pilots[0].next);
    await expect(page.locator('output[aria-live="polite"]')).toHaveCount(1);
    await expect(page.locator('output[aria-live="polite"]')).toHaveText(`Foundation complete! +${reward}`);
    await flushPausedHud(page, reward);
    await expect(page.getByTestId('architect-hint')).toHaveText('Clear 4 at once');
    await expect(page.getByTestId('architect-panel')).not.toContainText('Precision');
    await advance(page, 60);
    expect((await snapshot(page)).boards[0].architect).toEqual({
      ...completed.architect, speedBonus: Math.floor(500 * (5400 - 60) / 5400), remainingTicks: 5400 - 60,
    });
    await flushPausedHud(page);
    for (const viewport of [{ width: 320, height: 640 }, { width: 390, height: 700 }, { width: 390, height: 844 },
      { width: 1440, height: 900 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(viewport);
      await expectArchitectPanel(page);
      await expectGameplayHeader(page);
      await expect(page.getByText('Hold', { exact: true })).toBeVisible();
      await expect(page.getByText('Next', { exact: true })).toBeVisible();
      await expectArchitectPixels(page);
      await page.screenshot({ path: testInfo.outputPath(`architect-complete-${viewport.width}x${viewport.height}.png`) });
      expect((await snapshot(page)).tick).toBe(expected.tick + 60);
    }
    expect(await records(page)).toEqual(beforeRecords);
    await expectArchitectRecording(page, 1);
    for (let count = 0; count < 40 && !(await snapshot(page)).finished; count++) {
      await input(page, 'hardDrop');
      await advance(page, 1);
    }
    const terminal = await snapshot(page);
    expect(terminal.finished).toBe(true);
    await expectArchitectRecording(page, 1, true);
    const saved = await records(page);
    expect(saved.bests).toMatchObject({ marathon: { score: 1234 }, architect: { score: terminal.boards[0].stats.score } });
    await page.getByRole('button', { name: 'Replay', exact: true }).click();
    const timeline = page.getByRole('slider', { name: 'Replay position', exact: true });
    await expect(timeline).toBeEnabled();
    await timeline.press('End');
    await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
    expect(await snapshot(page)).toEqual(terminal);
    await expect(page.locator('output[aria-live="polite"]')).toHaveText('');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.locator('[data-solo-mode="architect"]')).toBeFocused();
    expect(await records(page)).toEqual(saved);
    expect(uploads).toEqual([]);
  });

  test('legal keyboard clears follow the seeded shuffled order without inherited progress', async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    const simulation = new Match(soloMatchConfig({ gameMode: 'architect', seed, gameConfig }));
    const ordinary = new Match(soloMatchConfig({ gameMode: 'marathon', seed, gameConfig }));
    const normal = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty: 'normal', rng: createRng(seed), rotationMode: 'stable' });
    const hard = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty: 'hard', rng: createRng(seed), rotationMode: 'stable' });
    const frames: Array<{ tick: number; actions: readonly InputAction[]; completion: { blueprint: string; tick: number; reward: number } | null }> = [];
    let completed = 0;
    let activationTick = 0;
    let totalReward = 0;
    for (let tick = 1; tick <= 3600 && !simulation.finished; tick++) {
      const view = simulation.snapshot();
      const board = view.boards[0];
      const planner = board.architect!.current === 'tower' ? hard : normal;
      const actions = planner.observe({ tick: view.tick, matchMode: 'solo', gameMode: 'architect', board, pilot: board.pilots[0], opponents: [] })
        .flatMap((action): InputAction[] => action === 'rotateFlip' ? ['rotateCw', 'rotateCw'] : action === 'moveDown' ? ['hardDrop'] : [action]);
      simulation.enqueue('p1', actions);
      ordinary.enqueue('p1', actions);
      simulation.step();
      ordinary.step();
      const architect = simulation.snapshot().boards[0].architect!;
      const completion = architect.completed > completed ? architect.lastCompletion : null;
      if (completion) {
        const window = [3600, 5400, 3600][completed];
        expect(completion.reward).toBe(500 + Math.floor(500 * Math.max(0, window - (tick - activationTick)) / window));
        totalReward += completion.reward;
        activationTick = tick;
        completed++;
      }
      if (actions.length || completion) frames.push({ tick, actions, completion });
      if (completed === 3) break;
    }
    expect(completed).toBe(3);
    expect(frames.filter((frame) => frame.completion).map((frame) => frame.completion!.blueprint))
      .toEqual(['foundation', 'tower', 'precision']);
    await prepare(page);
    const saved = await records(page);
    await start(page);
    let tick = 0;
    for (const frame of frames) {
      if (frame.tick > tick + 1) await advance(page, frame.tick - tick - 1);
      for (const action of frame.actions) await input(page, action);
      tick = (await advance(page, 1)).tick;
      if (frame.completion) {
        const actual = (await snapshot(page)).boards[0].architect!;
        expect(actual.lastCompletion).toEqual(frame.completion);
        expect(actual.progress).toBe(0);
        expect(actual.speedBonus).toBe(500);
      }
    }
    const actual = (await snapshot(page)).boards[0];
    expect(actual.architect).toMatchObject({ current: 'reinforcement', next: 'lowProfile', progress: 0, completed: 3 });
    expect(actual.stats).toEqual(simulation.snapshot().boards[0].stats);
    expect(actual.stats.score).toBe(ordinary.snapshot().boards[0].stats.score + totalReward);
    expect(actual.pilots[0].stats.score).toBe(actual.stats.score);
    expect(Array.from(actual.cells)).toEqual(Array.from(ordinary.snapshot().boards[0].cells));
    await flushPausedHud(page);
    await expect(page.getByTestId('architect-panel')).toContainText('Reinforcement');
    await expect(page.getByTestId('architect-panel')).not.toContainText('Clear 2 or more lines at once, 2 times.');
    for (const viewport of [{ width: 320, height: 640 }, { width: 390, height: 700 }, { width: 390, height: 844 },
      { width: 1440, height: 900 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(viewport);
      await expectArchitectPanel(page);
      await expectGameplayHeader(page);
      await expectCanvasPixels(page);
      await page.screenshot({ path: testInfo.outputPath(`architect-shuffled-${viewport.width}x${viewport.height}.png`) });
    }
    await expectArchitectRecording(page, 1);
    expect(await records(page)).toEqual(saved);
  });

  for (const scenario of [
    { seed: 7, current: 'reinforcement', next: 'foundation' },
    { seed: 8, current: 'cleanSlate', next: 'lowProfile' },
  ]) {
    test(`seed ${scenario.seed} reproduces the shuffled opening and pieces on restart`, async ({ page }) => {
      await prepare(page, scenario.seed);
      const firstSession = await start(page);
      await advance(page, 1);
      const first = (await snapshot(page)).boards[0];
      expect(first.architect).toMatchObject({ current: scenario.current, next: scenario.next, progress: 0, completed: 0 });
      await advance(page, 600);
      const oldCanvas = await page.locator('canvas').elementHandle();
      await page.keyboard.press('KeyR');
      await expect.poll(() => oldCanvas!.evaluate((canvas) => canvas.isConnected)).toBe(false);
      await oldCanvas!.dispose();
      const restarted = await advance(page, 1);
      expect(restarted.sessionId).not.toBe(firstSession.sessionId);
      expect((await snapshot(page)).boards[0]).toEqual(first);
      await expectArchitectRecording(page, 2);
    });
  }

  test('the blueprint expires on its deadline across pause, countdown, restart and results', async ({ page }, testInfo) => {
    await prepare(page);
    const beforeRecords = await records(page);
    const opening = await start(page);
    expect((await snapshot(page)).boards[0].architect).toMatchObject({ current: 'foundation', progress: 0, speedBonus: 500 });
    await advance(page, 1800);
    expect((await snapshot(page)).boards[0].architect).toMatchObject({ progress: 0, speedBonus: 250 });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
    const paused = await snapshot(page);
    await expect(page.getByTestId('architect-panel')).toHaveAttribute('data-speed-bonus', '250');
    await expect(page.evaluate(() => window.__neonfallE2E!.advance(60))).rejects.toThrow('E2E clock is not ready');
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    const countdown = page.getByRole('status').filter({ hasText: 'Play begins' });
    await expect(countdown).toBeVisible();
    await expect(countdown.locator('..').locator('[aria-hidden="true"]')).toHaveText('2');
    expect(await snapshot(page)).toEqual(paused);
    await expect(page.evaluate(() => window.__neonfallE2E!.advance(60))).rejects.toThrow('E2E clock is not ready');
    await advance(page, 1799);
    // Pause and countdown consumed none of the window, so 3600 active ticks land exactly on the deadline.
    expect((await snapshot(page)).boards[0].architect).toMatchObject({ current: 'foundation', next: 'tower',
      progress: 0, target: 6, baseReward: 500, speedBonus: 0, completed: 0, expired: 0, lastExpiry: null });
    const beforeScore = (await snapshot(page)).boards[0].stats.score;
    await advance(page, 1);
    const expired = (await snapshot(page)).boards[0].architect;
    expect(expired).toMatchObject({ current: 'tower', next: 'precision', progress: 0, target: 1,
      baseReward: 500, speedBonus: 500, completed: 0, expired: 1,
      lastExpiry: { blueprint: 'foundation', penalty: 250, tick: 3600 } });
    expect((await snapshot(page)).boards[0].stats.score).toBe(Math.max(0, beforeScore - 250));
    await advance(page, 600);
    expect((await snapshot(page)).boards[0].architect).toMatchObject({ current: 'tower', expired: 1 });
    await flushPausedHud(page);
    await expectArchitectPanel(page);
    await page.screenshot({ path: testInfo.outputPath('architect-bonus-expired.png') });
    const oldCanvas = await page.locator('canvas').elementHandle();
    await page.keyboard.press('KeyR');
    await expect.poll(() => oldCanvas!.evaluate((canvas) => canvas.isConnected)).toBe(false);
    await oldCanvas!.dispose();
    const restarted = await advance(page, 1);
    expect(restarted.sessionId).not.toBe(opening.sessionId);
    expect((await snapshot(page)).boards[0].architect).toMatchObject({ current: 'foundation',
      progress: 0, completed: 0, speedBonus: 499, lastCompletion: null });
    for (let count = 0; count < 40 && !(await snapshot(page)).finished; count++) {
      await input(page, 'hardDrop');
      await advance(page, 1);
    }
    expect((await snapshot(page)).finished).toBe(true);
    await expect(page.getByRole('button', { name: 'Play again', exact: true })).toBeVisible();
    await expect(page.getByTestId('architect-summary')).toContainText('Blueprints completed: 0');
    await expect(page.getByTestId('architect-summary')).toContainText('Blueprint: Foundation');
    await expect(page.getByTestId('architect-summary')).toContainText('Progress 0 / 6');
    await expect(page.getByTestId('architect-summary')).toContainText('Base 500');
    const finished = await snapshot(page);
    await expectArchitectRecording(page, 2, true);
    await page.getByRole('button', { name: 'See the board', exact: true }).click();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Results', exact: true })).toBeFocused();
    await expectArchitectPanel(page);
    await expectCanvasPixels(page);
    await page.screenshot({ path: testInfo.outputPath('architect-review.png') });
    expect(await snapshot(page)).toEqual(finished);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'See the board', exact: true })).toBeVisible();
    const saved = await records(page);
    expect(saved).not.toEqual(beforeRecords);
    expect(saved.bests).toMatchObject({ marathon: { score: 1234 }, architect: { score: finished.boards[0].stats.score } });
    expect(saved.history).toMatchObject({ architect: [{ score: finished.boards[0].stats.score }] });
    await page.getByRole('button', { name: 'Replay', exact: true }).click();
    const timeline = page.getByRole('slider', { name: 'Replay position', exact: true });
    await expect(timeline).toBeEnabled();
    await timeline.press('End');
    await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
    expect(await snapshot(page)).toEqual(finished);
    await timeline.press('Home');
    await expect.poll(async () => (await snapshot(page)).tick).toBe(0);
    expect((await snapshot(page)).boards[0].architect).toMatchObject({
      current: 'foundation', next: 'tower', progress: 0, completed: 0, speedBonus: 500,
    });
    await timeline.press('End');
    await expect.poll(async () => (await snapshot(page)).tick).toBe(finished.tick);
    expect(await snapshot(page)).toEqual(finished);
    expect(await records(page)).toEqual(saved);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
    expect(await snapshot(page)).toEqual(finished);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.locator('[data-solo-mode="architect"]')).toBeFocused();
    await expect(page.locator('[data-solo-mode="architect"]')).toContainText(/Best|Recent/);
    await expect(page.locator('[data-solo-mode="marathon"]')).toContainText('1,234');
    expect(await page.locator('[data-solo-mode]').evaluateAll((elements) =>
      elements.map((element) => element.getAttribute('data-solo-mode')),
    )).toEqual(['marathon', 'sprint', 'ultra', 'blitz', 'cosmic', 'architect', 'chill']);
  });

  for (const locale of [
    { language: 'fr', seed: 19, done: 'Terminé', solo: 'Solo', mode: 'Architecte', blueprint: 'Plan', resume: 'Reprendre',
      current: 'Profil bas', requirement: 'Gardez la pile à 6 lignes ou moins pendant 3 pièces d’affilée.', next: 'Renforcement', hold: 'Réserve', preview: 'Suivant', menu: 'Menu', width: 320, height: 640 },
    { language: 'ja', seed: 19, done: '完了', solo: 'シングルプレイ', mode: 'アーキテクト', blueprint: '設計図', resume: '再開',
      current: '低い積み上げ', requirement: '3手続けて、積み上げを6段以下に保つ。', next: '補強', hold: 'ホールド', preview: '次へ', menu: 'メニュー', width: 390, height: 844 },
    { language: 'ru', seed: 8, done: 'Готово', solo: 'Одиночная игра', mode: 'Архитектор', blueprint: 'Чертёж', resume: 'Продолжить',
      current: 'Чистый лист', requirement: 'Уберите линии, полностью очистив поле.', next: 'Низкий профиль', hold: 'Резерв', preview: 'Далее', menu: 'Меню', width: 844, height: 390 },
  ]) {
    test(`localized ${locale.language} labels and real well remain readable at ${locale.width}x${locale.height}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: locale.width, height: locale.height });
      await prepare(page, locale.seed);
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await chooseLanguage(page, locale.language);
      await page.getByRole('button', { name: locale.done, exact: true }).click();
      await page.getByRole('button', { name: new RegExp(`^${locale.solo}`) }).click();
      const choice = page.locator('[data-solo-mode="architect"]');
      await expect(choice).toContainText(locale.mode);
      await choice.click();
      await advance(page, 1);
      const panel = page.getByRole('region', { name: locale.blueprint, exact: true });
      await expect(panel.getByRole('heading')).toHaveText(locale.current);
      await expect(panel).not.toContainText(locale.requirement);
      await expect(panel).not.toContainText(locale.next);
      await expect(panel).toHaveAccessibleDescription(locale.requirement);
      await expect(page.getByText(locale.hold, { exact: true })).toBeVisible();
      await expect(page.getByText(locale.preview, { exact: true })).toBeVisible();
      expect((await page.getByRole('button', { name: locale.menu, exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
      for (const viewport of [{ width: 320, height: 640 }, { width: 390, height: 700 },
        { width: 390, height: 844 }, { width: 1440, height: 900 }, { width: 844, height: 390 }]) {
        await page.setViewportSize(viewport);
        await expectArchitectPanel(page);
        await expectArchitectPixels(page);
        await page.screenshot({ path: testInfo.outputPath(`architect-${locale.language}-${viewport.width}x${viewport.height}.png`) });
      }
      await page.getByRole('button', { name: locale.menu, exact: true }).click();
      await expect(page.getByTestId('architect-details')).toContainText(locale.requirement);
      await expect(page.getByTestId('architect-details')).toContainText(locale.next);
      await page.getByRole('button', { name: locale.resume, exact: true }).click();
      await advance(page, 0);
      await expect(page.getByTestId('architect-details')).toHaveCount(0);
    });
  }
});

test.describe('local completed replay', () => {
  test.use({ realCountdown: true });

  async function advance(page: Page, ticks: number) {
    await page.evaluate(async (ticks) => {
      const driver = window.__neonfallE2E!;
      await driver.ready();
      for (let remaining = ticks; remaining > 0; remaining -= 600) {
        const checkpoint = await driver.advance(Math.min(remaining, 600));
        await driver.painted(checkpoint);
      }
    }, ticks);
  }

  async function input(page: Page, key: string, action: 'hardDrop' | 'hold' | 'rotateCw') {
    const mark = await page.evaluate(() => window.__neonfallE2E!.markInput());
    await page.keyboard.press(key);
    await page.evaluate(({ mark, action }) => window.__neonfallE2E!.input(mark, 'p1', action), { mark, action });
    await advance(page, 1);
  }

  for (const scenario of [
    { mode: 'Marathon', width: 320, height: 640 },
    { mode: 'Sprint', width: 390, height: 844 },
    { mode: 'Ultra', width: 390, height: 844 },
    { mode: 'Blitz', width: 390, height: 844 },
    { mode: 'Cosmic', width: 1440, height: 900 },
    { mode: 'Chill', width: 844, height: 390 },
    { mode: 'one-player', width: 390, height: 844 },
    { mode: 'time-up', width: 390, height: 844 },
  ] as const) {
    test(`${scenario.mode} watches exact inputs, returns to its results, then Single Player at ${scenario.width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: scenario.width, height: scenario.height });
      await page.addInitScript(() => {
        Math.random = () => 0.4242;
        localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2,
          settings: { music: false, sound: false, rotationMode: 'stable', softDropMultiplier: 25 } }));
      });
      const requests: string[] = [];
      page.on('request', (request) => {
        if (/\/(scores|replay)$/.test(new URL(request.url()).pathname)) requests.push(request.url());
      });
      let releaseBootstrap = () => {};
      let requestedBootstrap = () => {};
      const bootstrapGate = new Promise<void>((resolve) => { releaseBootstrap = resolve; });
      const bootstrapRequested = new Promise<void>((resolve) => { requestedBootstrap = resolve; });
      if (scenario.mode === 'Marathon') await page.route('**/src/app/testing/e2eDriver.ts', async (route) => {
        requestedBootstrap();
        await bootstrapGate;
        await route.continue();
      });
      await page.goto('/?e2e=1&testClock=manual');
      const starting = (async () => {
        if (scenario.mode === 'one-player') {
          await page.getByRole('button', { name: /^Multiplayer/ }).click();
          await page.getByRole('button', { name: /^Local/ }).click();
          await page.getByRole('button', { name: '1', exact: true }).click();
          await page.getByRole('button', { name: 'Start', exact: true }).click();
        } else {
          await page.getByRole('button', { name: /^Single Player/ }).click();
          const mode = scenario.mode === 'time-up' ? 'blitz' : scenario.mode.toLowerCase();
          await page.locator(`[data-solo-mode="${mode}"]`).click();
          if (scenario.mode === 'Chill') {
            await page.getByRole('slider', { name: 'Practice level', exact: true }).fill('5');
            await page.getByRole('dialog').getByRole('button', { name: 'Start', exact: true }).click();
          }
        }
      })();
      await Promise.all([starting, (async () => {
        try {
          if (scenario.mode === 'Marathon') {
            await bootstrapRequested;
            expect(await page.evaluate(() => window.__neonfallE2E === undefined)).toBe(true);
          }
        } finally { releaseBootstrap(); }
      })()]);
      expect(await page.evaluate(() => window.__neonfallE2E !== undefined)).toBe(true);
      await advance(page, 1);
      await input(page, 'ShiftRight', 'hold');
      await input(page, 'ArrowUp', 'rotateCw');
      await advance(page, scenario.mode === 'Cosmic' ? 1097 : scenario.mode === 'time-up' ? 3597 : 297);
      if (scenario.mode === 'Cosmic') {
        expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards[0].cosmicWarning)).toBeNull();
      }
      for (let drops = 0; drops < 40 && !(await match(page)).finished; drops++) await input(page, 'Space', 'hardDrop');
      expect((await match(page)).finished).toBe(true);
      if (scenario.mode === 'time-up') expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards[0].endReason)).toBe('timeUp');
      const replay = page.getByRole('button', { name: 'Replay', exact: true });
      await expect(replay).toBeEnabled();
      await replay.scrollIntoViewIfNeeded();
      expect((await replay.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const terminal = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
      await page.screenshot({ path: testInfo.outputPath(`local-results-${scenario.mode}.png`) });
      await replay.click();
      await expect(page.getByLabel('Local replay viewer', { exact: true })).toBeVisible();
      // Opening the replay disposes the finished game, which may record its own automatic effect tuning
      // (`learnedEffects`) when the frame governor stepped down under load. Viewing itself must write nothing,
      // so the baseline is taken once the viewer is showing.
      const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
      const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
      await expect(slider).toBeEnabled();
      await slider.press('End');
      await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
      expect((await readMatch(page))?.localPlayerId).toBeNull();
      await slider.press('Home');
      await expect.poll(async () => (await readMatch(page))?.tick).toBe(0);
      const opening = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
      await page.locator('canvas').click();
      await page.keyboard.press('Space');
      await page.keyboard.press('ShiftRight');
      expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(opening);
      await page.getByRole('button', { name: '4x speed', exact: true }).click();
      await page.getByRole('button', { name: 'Restart replay', exact: true }).click();
      await expect(page.getByRole('button', { name: '4x speed', exact: true })).toHaveAttribute('aria-pressed', 'true');
      // A time-up run is longer; seek instead of waiting out its playback.
      if (scenario.mode === 'time-up') {
        await expect(slider).toBeEnabled();
        await slider.press('End');
      }
      await expect(page.getByText('Replay finished', { exact: true })).toBeVisible({ timeout: 15000 });
      expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
      await expectCanvasPixels(page);
      const controls = (await page.getByRole('group', { name: 'Replay controls', exact: true }).boundingBox())!;
      expect(controls.y + controls.height).toBeLessThanOrEqual(scenario.height);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
      expect(requests).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath(`local-replay-${scenario.mode}.png`) });
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      // Back returns to this game's results, over its final boards, with Replay focused.
      const again = page.getByRole('button', { name: 'Replay', exact: true });
      await expect(again).toBeFocused();
      await expect(page.getByRole('button', { name: 'Play again', exact: true })).toBeEnabled();
      await expect.poll(() => page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
      await expectCanvasPixels(page);
      await page.screenshot({ path: testInfo.outputPath(`local-results-again-${scenario.mode}.png`) });
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      if (scenario.mode === 'one-player') {
        // Back returns to where the game started, with its setup kept.
        await expect(page.getByRole('heading', { name: 'Local Play', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: '1', exact: true })).toHaveAttribute('aria-pressed', 'true');
      } else {
        await expect(page.getByRole('heading', { name: 'Single Player', exact: true })).toBeVisible();
        const focus = scenario.mode === 'time-up' ? 'blitz' : scenario.mode.toLowerCase();
        await expect(page.locator(`[data-solo-mode="${focus}"]`)).toBeFocused();
      }
      await expect(page.getByRole('button', { name: 'Replay', exact: true })).toHaveCount(0);
      expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
    });
  }

  for (const viewport of [{ width: 320, height: 640 }, { width: 390, height: 844 }, { width: 844, height: 390 }, { width: 1440, height: 900 }]) {
    test(`local Versus War against a CPU replays every board exactly and returns to its results at ${viewport.width}x${viewport.height}`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      await page.addInitScript(() => {
        localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false } }));
      });
      const requests: string[] = [];
      page.on('request', (request) => {
        if (/\/(scores|replay)$/.test(new URL(request.url()).pathname)) requests.push(request.url());
      });
      await page.goto('/?e2e=1');
      await startLocalVersus(page, { cpu: true, war: true });
      await finishLocalPlayer(page, { playerId: 'p1', key: 'Space' });
      await expect(page.getByRole('heading', { name: 'Match over', exact: true })).toBeVisible();
      const replay = page.getByRole('button', { name: 'Replay', exact: true });
      await expect(replay).toBeEnabled();
      const terminal = await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot));
      await replay.click();
      await expect(page.getByLabel('Local replay viewer', { exact: true })).toBeVisible();
      // Opening the replay disposes the finished game, which may record its own automatic effect tuning
      // (`learnedEffects`) when the frame governor stepped down under load. Viewing itself must write nothing,
      // so the baseline is taken once the viewer is showing.
      const stored = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
      await expect(page.getByRole('heading', { name: /Versus War Marathon/ })).toBeVisible();
      const slider = page.getByRole('slider', { name: 'Replay position', exact: true });
      await expect(slider).toBeEnabled();
      await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(0);
      await page.getByRole('button', { name: 'Pause replay', exact: true }).click();
      await expectCanvasPixels(page);
      const quarter = page.getByRole('button', { name: '0.25x speed', exact: true });
      await quarter.click();
      await expect(quarter).toHaveAttribute('aria-pressed', 'true');
      for (const name of ['0.25x speed', '0.5x speed', '1x speed', '2x speed', '4x speed']) {
        const button = page.getByRole('button', { name, exact: true });
        await expect(button).toBeInViewport();
        expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        expect((await button.boundingBox())!.width).toBeGreaterThanOrEqual(44);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`local-versus-replay-${viewport.width}x${viewport.height}.png`) });
      // A quarter speed plays 15 ticks a second: six ticks take at least about 400ms, against 100ms at 1x.
      const from = (await readMatch(page))!.tick;
      const started = Date.now();
      await page.getByRole('button', { name: 'Resume replay', exact: true }).click();
      await expect.poll(async () => (await readMatch(page))!.tick, { intervals: [20] }).toBeGreaterThanOrEqual(from + 6);
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
      await slider.press('End');
      await expect(page.getByText('Replay finished', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Match over', exact: true })).toBeVisible();
      await expect(replay).toBeFocused();
      await expect(replay).toBeInViewport();
      await expect.poll(() => page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminal);
      await expectCanvasPixels(page);
      await page.screenshot({ path: testInfo.outputPath(`local-versus-results-again-${viewport.width}x${viewport.height}.png`) });
      // Play again still starts a fresh match from the results reached through the replay.
      await page.getByRole('button', { name: 'Play again', exact: true }).click();
      await waitForPiece(page);
      expect((await readMatch(page))?.finished).toBe(false);
      expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(stored);
      expect(requests).toEqual([]);
    });
  }
});

test.describe('Cosmic solo', () => {
  async function checkpoint(page: Page, ticks: number) {
    return page.evaluate(async (ticks) => {
      const driver = window.__neonfallE2E!;
      await driver.ready();
      let result = await driver.advance(Math.min(ticks, 600));
      for (let remaining = ticks - 600; remaining > 0; remaining -= 600) {
        result = await driver.advance(Math.min(remaining, 600));
      }
      await driver.painted(result);
      return result;
    }, ticks);
  }

  async function settledImpact(page: Page) {
    const probe = await page.evaluateHandle(async () => {
      const path = '/src/render/canvas2d/effects.ts';
      const { EffectState } = await import(path) as typeof CosmicEffectsModule;
      const update = EffectState.prototype.update;
      const observation = { pending: 0, restore: () => { EffectState.prototype.update = update; } };
      EffectState.prototype.update = function (delta: number) {
        update.call(this, delta);
        observation.pending = this.cosmicImpacts.length + this.particles.length + this.trails.length;
      };
      return observation;
    });
    try {
      const result = await checkpoint(page, 1);
      await expect.poll(() => probe.evaluate((observation) => observation.pending)).toBe(0);
      await page.evaluate(async (result) => {
        const driver = window.__neonfallE2E!;
        const frame = await driver.painted(result);
        await driver.painted(result, frame.frame);
      }, result);
      return result;
    } finally {
      await probe.evaluate((observation) => observation.restore()).catch(() => {});
      await probe.dispose();
    }
  }

  for (const viewport of [{ width: 320, height: 640 }, { width: 390, height: 844 }, { width: 1440, height: 900 }, { width: 844, height: 390 }]) {
    for (const kind of ['laser', 'splash'] as const) {
      test(`Cosmic paints ${kind} warning and impact at ${viewport.width}x${viewport.height}`, { tag: '@real-countdown' }, async ({ page }, testInfo) => {
        const seed = Array.from({ length: 32 }, (_, index) => index + 1).find((value) =>
          nextInt(createCosmicState(value).rng, 2) === (kind === 'laser' ? 0 : 1))!;
        await page.setViewportSize(viewport);
        await page.addInitScript((seed) => {
          Math.random = () => (seed + 0.25) / 0x7fffffff;
          localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false } }));
        }, seed);
        await page.goto('/?e2e=1&testClock=manual');
        await expect.poll(() => page.evaluate(() => window.__neonfallE2E !== undefined)).toBe(true);
        await page.getByRole('button', { name: /Single Player/ }).click();
        const choice = page.locator('button[aria-describedby="solo-cosmic-eligibility"]');
        await expect(choice).toHaveAccessibleDescription('Unranked: Online mode is required before starting.');
        await choice.click();
        await checkpoint(page, 1);
        const simulation = new Match(soloMatchConfig({ gameMode: 'cosmic', seed }));
        simulation.step();
        const mark = await page.evaluate(() => window.__neonfallE2E!.markInput());
        await page.keyboard.press('Space');
        await page.evaluate((mark) => window.__neonfallE2E!.input(mark, 'p1', 'hardDrop'), mark);
        simulation.enqueue('p1', ['hardDrop']);
        simulation.step();
        await checkpoint(page, 1);
        await checkpoint(page, 898);
        for (let tick = 2; tick < 900; tick++) simulation.step();
        const snapshot = await page.evaluate(() => window.__neonfall!.snapshot!);
        expect(snapshot.gameMode).toBe('cosmic');
        expect(snapshot.boards[0].cosmicWarning?.kind).toBe(kind);
        expect(Array.from(snapshot.boards[0].cells)).toEqual(Array.from(simulation.snapshot().boards[0].cells));
        expect(snapshot.boards[0].cosmicWarning).toEqual(simulation.snapshot().boards[0].cosmicWarning);
        if (kind === 'splash') {
          const planned = simulation.snapshot().boards[0];
          const { width, visibleTop, visibleHeight } = planned.dimensions;
          const occupied = Array.from(planned.cells).findIndex((cell) => cell !== 0);
          const peak = occupied === -1 ? planned.dimensions.height : Math.floor(occupied / width);
          const ceiling = visibleTop + Math.floor(visibleHeight / 4);
          for (const cell of snapshot.boards[0].cosmicWarning!.cells) {
            expect(cell.y, JSON.stringify({ cell, peak })).toBeLessThan(peak);
            expect(cell.y, JSON.stringify({ cell, peak })).toBeGreaterThanOrEqual(Math.max(ceiling, peak - 5));
          }
        }
        await expectCanvasPixels(page);
        await page.screenshot({ path: testInfo.outputPath(`cosmic-${kind}-warning-${viewport.width}.png`) });
        await checkpoint(page, 44);
        for (let tick = 900; tick < 944; tick++) simulation.step();
        const before = simulation.snapshot().boards[0];
        simulation.step();
        const after = simulation.snapshot().boards[0];
        const changed = Array.from(before.cells).flatMap((value, index) => value !== after.cells[index] ? [{
          x: index % before.dimensions.width, y: Math.floor(index / before.dimensions.width) - before.dimensions.visibleTop,
        }] : []);
        expect(changed.length).toBeGreaterThan(0);
        expect(changed.length).toBeLessThanOrEqual(4);
        const pixels = () => page.evaluate(({ cells, kind }) => {
          const canvas = document.querySelector('canvas')!;
          const context = canvas.getContext('2d')!;
          const scale = canvas.width / canvas.getBoundingClientRect().width;
          const { well, columnPixels } = window.__neonfall!;
          return cells.map((cell) => Array.from(context.getImageData(
            Math.floor((well.x + (cell.x + (kind === 'laser' ? 0.5 : 0.65)) * columnPixels) * scale),
            Math.floor((well.y + (cell.y + (kind === 'laser' ? 0.15 : 0.65)) * columnPixels) * scale), 1, 1,
          ).data).slice(0, 3));
        }, { cells: changed, kind });
        const beforePixels = await pixels();
        await page.screenshot({ path: testInfo.outputPath(`cosmic-${kind}-incoming-${viewport.width}.png`) });
        const impact = await settledImpact(page);
        expect(impact.tick).toBe(945);
        const actual = await page.evaluate(() => window.__neonfall!.snapshot!.boards[0]);
        expect(Array.from(actual.cells)).toEqual(Array.from(after.cells));
        expect(actual.stats).toEqual({ ...before.stats, elapsedTicks: 945 });
        expect(actual.cosmicWarning).toBeNull();
        const afterPixels = await pixels();
        for (let index = 0; index < changed.length; index++) {
          const prior = Math.max(...beforePixels[index]);
          const current = Math.max(...afterPixels[index]);
          const detail = JSON.stringify({ cell: changed[index], before: beforePixels[index], after: afterPixels[index] });
          if (kind === 'laser') expect(current, detail).toBeLessThan(prior * 0.8);
          else expect(current, detail).toBeGreaterThan(prior + 30);
        }
        await page.screenshot({ path: testInfo.outputPath(`cosmic-${kind}-impact-${viewport.width}.png`) });
        await page.keyboard.press('Escape');
        await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription('Unranked: Online mode is required before starting.');
      });
    }
  }

  for (const viewport of [{ width: 320, height: 640 }, { width: 390, height: 844 }, { width: 1440, height: 900 }, { width: 844, height: 390 }]) {
  test(`Cosmic keeps local records, restart and review without uploads at ${viewport.width}x${viewport.height}`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => {
      localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false },
        bests: { marathon: { score: 1234, lines: 10, elapsedTicks: 600 } } }));
    });
    const scoreRequests: string[] = [];
    // Only backend calls count: dev-server module URLs such as /src/app/scores/ also contain these words.
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.origin === new URL(BACKEND_URL).origin && /\/(scores|leaderboard)(?:[/?]|$)/.test(url.pathname)) scoreRequests.push(request.url());
    });
    await page.goto('/?e2e=1');
    await startSolo(page, 'Cosmic');
    await dropPiece(page);
    await expectGameplayHeader(page);
    await page.screenshot({ path: testInfo.outputPath(`cosmic-solo-game-${viewport.width}.png`) });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription('Unranked: Online mode is required before starting.');
    await resumeMatch(page);
    await restartLocalMatch(page, () => page.keyboard.press('KeyR'));
    expect(await page.evaluate(() => window.__neonfall!.snapshot!.gameMode)).toBe('cosmic');
    await finishSeededRun(page);
    await expect(page.getByRole('heading', { name: 'Game over', exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).history?.cosmic?.length)).toBe(1);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!));
    expect(saved.bests.cosmic.score).toBeGreaterThan(0);
    expect(saved.bests.marathon).toEqual({ score: 1234, lines: 10, elapsedTicks: 600 });
    await page.getByRole('button', { name: 'See the board', exact: true }).click();
    await expectCanvasPixels(page);
    await page.getByRole('button', { name: 'Results', exact: true }).click();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Single Player', exact: true })).toBeVisible();
    await expect(page.locator('button[aria-describedby="solo-cosmic-eligibility"]')).toContainText('Best');
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Local/ }).click();
    await expect(page.getByRole('button', { name: /^Cosmic/ })).toBeVisible();
    expect(scoreRequests).toEqual([]);
  });
  }
});

for (const labels of [
  { language: 'fr', settings: 'Paramètres', done: 'Terminé', solo: 'Solo', mode: 'Marathon', menu: 'Menu', paused: 'Pause', resume: 'Reprendre', over: 'Partie terminée', review: 'Voir le plateau', results: 'Résultats' },
  { language: 'ja', settings: '設定', done: '完了', solo: 'シングルプレイ', mode: 'マラソン', menu: 'メニュー', paused: '一時停止', resume: '再開', over: 'ゲーム終了', review: '盤面を見る', results: '結果' },
  { language: 'ru', settings: 'Настройки', done: 'Готово', solo: 'Одиночная игра', mode: 'Марафон', menu: 'Меню', paused: 'Пауза', resume: 'Продолжить', over: 'Игра окончена', review: 'Посмотреть поле', results: 'Итоги' },
]) {
  for (const width of [320, 390, 1440]) {
    test(`localized solo flow ${labels.language} at ${width}px`, { tag: '@real-countdown' }, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width === 320 ? 740 : 900 });
      await page.addInitScript((language) => {
        localStorage.setItem('neonfall.v1', JSON.stringify({ language, settingsVersion: 2, settings: { music: false, sound: false } }));
        Math.random = () => 0.4242;
      }, labels.language);
      const uploads: string[] = [];
      page.on('request', (request) => { if (request.method() === 'POST' && request.url().includes('/scores')) uploads.push(request.url()); });
      await page.goto('/?e2e=1');
      await expect(page.locator('html')).toHaveAttribute('lang', labels.language);
      await page.getByRole('button', { name: labels.settings, exact: true }).click();
      await expect(page.getByRole('heading', { name: labels.settings, exact: true })).toBeVisible();
      expect(await page.locator('button:visible').evaluateAll((buttons) => buttons.filter((button) => button.scrollWidth > button.clientWidth + 1).map((button) => button.textContent))).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath(`settings-${labels.language}-${width}.png`) });
      await page.getByRole('button', { name: labels.done, exact: true }).click();
      await page.getByRole('button', { name: new RegExp(`^${labels.solo}`) }).click();
      const marathon = page.locator('button[aria-describedby="solo-marathon-eligibility"]');
      await expect(marathon).toHaveAccessibleName(new RegExp(`^${labels.mode}`));
      await marathon.click();
      await waitForPiece(page);
      await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(0);
      await page.keyboard.press('ArrowLeft');
      await dropPiece(page);
      await expectCanvasPixels(page);
      await page.getByRole('button', { name: labels.menu, exact: true }).click();
      await expect(page.getByRole('heading', { name: labels.paused, exact: true })).toBeVisible();
      const paused = await match(page);
      await page.screenshot({ path: testInfo.outputPath(`paused-${labels.language}-${width}.png`) });
      await page.getByRole('button', { name: labels.resume, exact: true }).click();
      await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(paused.tick);
      await finishSeededRun(page);
      await expect(page.getByRole('heading', { name: labels.over, exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`results-${labels.language}-${width}.png`) });
      await page.getByRole('button', { name: labels.review, exact: true }).click();
      await expectCanvasPixels(page);
      await expect(page.getByRole('button', { name: labels.results, exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`board-${labels.language}-${width}.png`) });
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!));
      expect(saved.language).toBe(labels.language);
      expect(saved.history.marathon).toHaveLength(1);
      expect(uploads).toEqual([]);
    });
  }
}

test.describe('Practice', () => {
  test('keeps one-player Local Play labels and records consistent', async ({ page }) => {
    await openApp(page, { seed: true });
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Local/ }).click();
    await page.getByRole('button', { name: '1', exact: true }).click();
    await page.getByRole('button', { name: /^Chill/ }).click();
    const slider = page.getByRole('slider', { name: 'Chill level', exact: true });
    await slider.press('Home');
    for (let step = 0; step < 4; step++) await slider.press('ArrowRight');
    await expect(page.getByRole('button', { name: 'Start', exact: true })).toHaveAccessibleDescription('Unranked: Practice has device-local records only.');
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await waitForPiece(page);
    await expect(page.locator('[data-leaderboard]')).toHaveCount(0);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toHaveAccessibleDescription('Unranked: Practice has device-local records only.');
    await expect(page.getByText('Practice | Level 5', { exact: true })).toBeVisible();
    await resumeMatch(page);
    await finishSeededRun(page);
    await expect(page.getByText('Practice | Level 5', { exact: true })).toBeVisible();
    await expect(page.getByRole('status')).toContainText('Solo local best');
    await expect(page.locator('[data-leaderboard]')).toHaveAttribute('data-leaderboard', 'unranked');
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).chillStats as ChillStats);
    expect(saved.history.solo).toHaveLength(1);
    expect(saved.history.solo![0]).toMatchObject({ category: 'solo', playerCount: 1, level: 5 });
  });

  for (const width of [320, 390, 1440]) {
    test(`keeps the chosen level and local records through restart at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width === 320 ? 640 : 900 });
      await page.clock.install();
      await page.addInitScript(() => {
        Math.random = () => 0.4242;
        localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false },
          bests: { marathon: { score: 1234, lines: 10, elapsedTicks: 600 } } }));
      });
      const posts: string[] = [];
      page.on('request', (request) => { if (request.method() === 'POST' && request.url().includes('/scores')) posts.push(request.url()); });
      await page.goto('/?e2e=1');
      await startSolo(page, 'Chill', { chillLevel: 5, fastCountdown: true });
      expect(await page.evaluate(() => window.__neonfall?.snapshot?.gameMode)).toBe('chill');
      await expect.poll(() => page.evaluate(() => window.__neonfall?.snapshot?.boards[0].stats.level)).toBe(5);
      await dropPiece(page);
      const layout = await expectGameplayHeader(page);
      const well = layout.boards[0];
      const pixels = await page.locator('canvas').evaluate((element, board) => {
        const canvas = element as HTMLCanvasElement;
        const scale = canvas.width / canvas.getBoundingClientRect().width;
        const colors = canvas.getContext('2d')!.getImageData(Math.ceil((board.well.x + board.cell) * scale),
          Math.ceil((board.well.y + board.cell) * scale), Math.floor((board.well.width - 2 * board.cell) * scale),
          Math.floor((board.well.height - 2 * board.cell) * scale)).data;
        let bright = 0;
        for (let offset = 0; offset < colors.length; offset += 4) if (Math.max(colors[offset], colors[offset + 1], colors[offset + 2]) > 160) bright++;
        return bright;
      }, well);
      expect(pixels).toBeGreaterThan(20);
      await page.screenshot({ path: testInfo.outputPath(`chill-game-${width}.png`) });
      await finishSeededRun(page);
      await expect(page.getByRole('status')).toContainText('Solo local best');
      await expect(page.getByText('Practice | Level 5', { exact: true })).toBeVisible();
      const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).chillStats as ChillStats);
      await expect.poll(async () => (await saved()).history.solo?.length).toBe(1);
      const first = (await saved()).history.solo![0];
      expect(first.level).toBe(5);
      await page.getByRole('button', { name: 'See the board', exact: true }).click();
      await page.getByRole('button', { name: 'Results', exact: true }).click();
      expect((await saved()).history.solo).toHaveLength(1);
      await restartLocalMatch(page, () => page.getByRole('button', { name: 'Play again', exact: true }).click());
      await expect.poll(() => page.evaluate(() => window.__neonfall?.snapshot?.boards[0].stats.level)).toBe(5);
      await finishSeededRun(page);
      await expect.poll(async () => (await saved()).history.solo?.length).toBe(2);
      expect((await saved()).history.solo![0].id).not.toBe(first.id);
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Single Player', exact: true })).toBeVisible();
      const practice = page.getByRole('button', { name: /^Practice/ });
      await expect(page.getByRole('button', { name: /^Chill/ })).toHaveCount(0);
      await expect(practice).toContainText('Best');
      await practice.click();
      await expect(page.getByRole('slider', { name: 'Practice level' })).toHaveValue('1');
      await page.getByRole('dialog').getByRole('button', { name: 'Local records', exact: true }).click();
      await expect(page.getByRole('list', { name: 'Recent Practice games' }).getByRole('listitem')).toHaveCount(2);
      const dialog = page.getByRole('dialog', { name: 'Practice records', exact: true });
      const bounds = (await dialog.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(page.viewportSize()!.height);
      expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`chill-records-${width}.png`) });
      await dialog.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(page.getByRole('dialog').getByRole('button', { name: 'Local records', exact: true })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(practice).toBeFocused();
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).bests)).toEqual({ marathon: { score: 1234, lines: 10, elapsedTicks: 600 } });
      expect(posts).toEqual([]);
    });
  }
});

async function pieceQueue(page: Page) {
  return page.evaluate(() => {
    const pilot = window.__neonfall?.snapshot?.boards[0]?.pilots[0];
    return [pilot?.active?.type, ...pilot?.next.map(piece => piece.type) ?? []];
  });
}

test.describe('core gameplay', () => {
  for (const width of [320, 390, 1440]) {
    test(`regular Marathon pause and results fit at ${width}px`, async ({ page }, testInfo) => {
      const height = width === 390 ? 568 : 900;
      await page.setViewportSize({ width, height });
      await page.addInitScript(() => { Math.random = () => 1 - Number.EPSILON; });
      await page.goto('/?e2e=1');
      await startSolo(page);
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
      await expect(page.getByRole('switch', { name: 'Music', exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('regular-pause.png') });
      await resumeMatch(page);
      await finishSeededRun(page);
      await expect(page.getByText('Best', { exact: true })).toBeVisible();
      for (const control of [page.getByRole('button', { name: 'Play again', exact: true }), page.getByRole('button', { name: 'Back', exact: true })]) {
        await control.scrollIntoViewIfNeeded();
        const bounds = await control.boundingBox();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
        expect(bounds!.y).toBeGreaterThanOrEqual(0);
        expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(height);
        expect(await control.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const bright = await page.locator('canvas').evaluate(canvas => {
        const surface = canvas as HTMLCanvasElement;
        const pixels = surface.getContext('2d')!.getImageData(0, 0, surface.width, surface.height).data;
        let count = 0;
        for (let offset = 0; offset < pixels.length; offset += 4) {
          if (pixels[offset] + pixels[offset + 1] + pixels[offset + 2] > 200) count++;
        }
        return count;
      });
      expect(bright).toBeGreaterThan(100);
      await page.screenshot({ path: testInfo.outputPath('regular-result.png') });
    });
  }

  test('regular Marathon restarts deal fresh pieces and shows clean results', async ({ page }) => {
    await page.addInitScript(() => {
      Math.random = () => 0;
    });
    await openApp(page);
    await startSolo(page);
    const first = await pieceQueue(page);
    await page.evaluate(() => { Math.random = () => 1 - Number.EPSILON; });
    await restartLocalMatch(page, () => page.keyboard.press('KeyR'));
    // A restart draws a new seed, so the deal changes instead of repeating the last game.
    expect(await pieceQueue(page)).not.toEqual(first);
    await finishSeededRun(page);
    await expect(page.getByRole('button', { name: /copy/i })).toHaveCount(0);
    await expect(page.getByText(/build/i)).toHaveCount(0);
    await expect(page.getByText('Offline game. No score submitted.', { exact: true })).toBeVisible();
    await expect(page.getByText('Best', { exact: true })).toBeVisible();
  });

  test('a regular Marathon keeps normal records and never shows its seed', async ({ page }) => {
    await page.addInitScript(() => {
      Math.random = () => 0;
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function(message: unknown, options?: StructuredSerializeOptions | Transferable[]) {
        const command = message as { type?: string; config?: { seed: number } };
        if (command.type === 'start') sessionStorage.setItem('actualSeed', String(command.config?.seed));
        Reflect.apply(post, this, options === undefined ? [message] : [message, options]);
      };
    });
    await openApp(page);
    await startSolo(page);
    expect(await page.evaluate(() => sessionStorage.getItem('actualSeed'))).toBe('1');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
    await expect(page.getByText(/match code/i)).toHaveCount(0);
    await resumeMatch(page);
    await finishSeededRun(page);
    await expect(page.getByText(/match code/i)).toHaveCount(0);
    await expect(page.locator('p').filter({ hasText: /^Marathon/ })).toBeVisible();
    await expect(page.getByText('Best', { exact: true })).toBeVisible();
    await expect(page.getByRole('status')).toHaveText('Offline game. No score submitted.');
  });

  test('stacks pieces on the floor, one after another', async ({ page }) => {
    await openApp(page, { seed: true });
    await startSolo(page);

    for (let i = 0; i < 3; i++) await dropPiece(page);

    const view = await match(page);
    expect(view.filled).toBe(12);
    expect(view.lowestRow).toBe(view.height - 1);
    expect(view.lines).toBe(0);
    expect(view.status).toBe('playing');
  });

  test('keeps the score and clock moving in the HUD', async ({ page }) => {
    await openApp(page);
    await startSolo(page);

    await expect(page.getByText('Score', { exact: false }).first()).toBeVisible();

    await page.keyboard.press('Space');
    await expect.poll(async () => (await readMatch(page))?.score ?? 0).toBeGreaterThan(0);
  });

  test('ends the match when the stack tops out', async ({ page }) => {
    await openApp(page, { seed: true });
    await startSolo(page);

    // Everything in one column, so the stack reaches the ceiling quickly.
    for (let piece = 0; piece < 40; piece++) {
      if ((await match(page)).finished) break;
      for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft');
      await dropPiece(page);
    }

    await expect.poll(async () => (await readMatch(page))?.finished, { timeout: 20_000 }).toBe(
      true,
    );
    await expect(page.getByText(/Game Over|Match Over|KO/i).first()).toBeVisible();
  });

  test('the browser Back button pauses, resumes, closes board review and leaves results', async ({ page }) => {
    await openApp(page, { seed: true });
    await startSolo(page);
    const paused = page.getByRole('heading', { name: 'Paused', exact: true });
    await pressSystemBack(page);
    await expect(paused).toBeVisible();
    const pausedTick = (await match(page)).tick;
    await pressSystemBack(page);
    await expect(paused).toHaveCount(0);
    await expect.poll(async () => (await match(page)).tick).toBeGreaterThan(pausedTick);

    await finishSeededRun(page);
    const statistics = page.getByRole('region', { name: 'Player statistics', exact: true });
    await expect(statistics).toBeVisible();
    await page.getByRole('button', { name: 'See the board', exact: true }).click();
    await expect(statistics).toHaveCount(0);
    await pressSystemBack(page);
    await expect(statistics).toBeVisible();
    await pressSystemBack(page);
    await expect(page.getByRole('heading', { name: 'Single Player', exact: true })).toBeVisible();
    await expect(page.locator('[data-solo-mode="marathon"]')).toBeFocused();
    await pressSystemBack(page);
    await expect(page.getByRole('button', { name: /Single Player/ })).toBeVisible();
    await expect(page.locator('body')).not.toHaveAttribute('data-gamepad', 'true');
  });
});

test.describe('graphics settings', () => {
  test.use({ realCountdown: true });

  async function advance(page: Page, ticks: number) {
    await page.evaluate(async (ticks) => {
      const driver = window.__neonfallE2E!;
      await driver.ready();
      const checkpoint = await driver.advance(ticks);
      await driver.painted(checkpoint);
    }, ticks);
  }

  /** Canvas checksums over consecutive frames, skipping the first few while interpolation settles. */
  const frameHashes = (page: Page, frames: number) => page.locator('canvas').evaluate((canvas, frames) =>
    new Promise<number[]>((resolve) => {
      const surface = canvas as HTMLCanvasElement;
      const context = surface.getContext('2d')!;
      const hashes: number[] = [];
      let skipped = 0;
      const sample = () => {
        if (skipped++ >= 6) {
          const pixels = context.getImageData(0, 0, surface.width, surface.height).data;
          let hash = 0;
          for (let offset = 0; offset < pixels.length; offset += 8) {
            hash = (Math.imul(hash, 31) + pixels[offset] + pixels[offset + 1] * 3 + pixels[offset + 2] * 7) >>> 0;
          }
          hashes.push(hash);
        }
        if (hashes.length < frames) requestAnimationFrame(sample);
        else resolve(hashes);
      };
      requestAnimationFrame(sample);
    }), frames);

  async function setGraphics(page: Page, background: 'On' | 'Off', effects: 'On' | 'Off') {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await openSettingsSection(page, 'graphics');
    for (const [label, value] of [['Background animation', background], ['Well effects', effects]] as const) {
      const group = page.locator('section').filter({ has: page.getByText(label, { exact: true }) });
      await group.getByRole('button', { name: value, exact: true }).click();
      await expect(group.getByRole('button', { name: value, exact: true })).toHaveAttribute('aria-pressed', 'true');
    }
    await leaveSettings(page);
  }

  async function startHeld(page: Page) {
    await page.getByRole('button', { name: /^Single Player/ }).click();
    await page.locator('[data-solo-mode="marathon"]').click();
    await expect.poll(() => page.evaluate(() => window.__neonfallE2E !== undefined)).toBe(true);
    await advance(page, 1);
    await expectCanvasPixels(page);
  }

  async function hardDrop(page: Page) {
    const placed = (await match(page)).piecesPlaced;
    const mark = await page.evaluate(() => window.__neonfallE2E!.markInput());
    await page.keyboard.press('Space');
    await page.evaluate(({ mark }) => window.__neonfallE2E!.input(mark, 'p1', 'hardDrop'), { mark });
    await advance(page, 1);
    expect((await match(page)).piecesPlaced).toBe(placed + 1);
  }

  for (const viewport of [{ width: 320, height: 640 }, { width: 1440, height: 900 }]) {
    test(`background pieces and well effects follow their switches at ${viewport.width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      await page.addInitScript(() => {
        if (localStorage.getItem('neonfall.v1')) return;
        localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false } }));
      });
      await page.goto('/?e2e=1&testClock=manual');

      // Defaults: with the simulation held, only the drifting background changes the canvas.
      await startHeld(page);
      expect(new Set(await frameHashes(page, 30)).size).toBeGreaterThan(1);
      await page.screenshot({ path: testInfo.outputPath(`graphics-default-${viewport.width}.png`) });

      // Background off leaves a still canvas until a hard drop's effects play out.
      await page.goto('/?e2e=1&testClock=manual');
      await setGraphics(page, 'Off', 'On');
      await startHeld(page);
      expect(new Set(await frameHashes(page, 30)).size).toBe(1);
      await page.screenshot({ path: testInfo.outputPath(`graphics-still-${viewport.width}.png`) });
      await hardDrop(page);
      expect(new Set(await frameHashes(page, 12)).size).toBeGreaterThan(1);

      // With well effects off too, the same hard drop leaves the canvas still.
      await page.goto('/?e2e=1&testClock=manual');
      await setGraphics(page, 'Off', 'Off');
      await startHeld(page);
      await hardDrop(page);
      expect(new Set(await frameHashes(page, 30)).size).toBe(1);
      await expectCanvasPixels(page);
      await page.screenshot({ path: testInfo.outputPath(`graphics-no-effects-${viewport.width}.png`) });
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').settings);
      expect(saved).toMatchObject({ backgroundAnimation: false, wellEffects: false });
    });
  }

  async function setReduceMotion(page: Page, value: 'System' | 'On' | 'Off', screenshot?: string) {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await openSettingsSection(page, 'graphics');
    const group = page.getByRole('group', { name: 'Reduce motion', exact: true });
    await group.getByRole('button', { name: value, exact: true }).click();
    await expect(group.getByRole('button', { name: value, exact: true })).toHaveAttribute('aria-pressed', 'true');
    for (const button of await group.getByRole('button').all()) {
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    if (screenshot) await page.screenshot({ path: screenshot, fullPage: true });
    await leaveSettings(page);
  }

  for (const viewport of [{ width: 320, height: 640 }, { width: 1440, height: 900 }]) {
    test(`reduce motion overrides the system preference at ${viewport.width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      await page.addInitScript(() => {
        if (localStorage.getItem('neonfall.v1')) return;
        localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false } }));
      });

      // System (the default) follows the device, which asks for reduced motion here.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto('/?e2e=1&testClock=manual');
      await startHeld(page);
      expect(new Set(await frameHashes(page, 30)).size).toBe(1);

      await page.goto('/?e2e=1&testClock=manual');
      await setReduceMotion(page, 'Off', testInfo.outputPath(`reduce-motion-settings-${viewport.width}.png`));
      await startHeld(page);
      expect(new Set(await frameHashes(page, 30)).size).toBeGreaterThan(1);
      await page.screenshot({ path: testInfo.outputPath(`reduce-motion-off-${viewport.width}.png`) });

      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.goto('/?e2e=1&testClock=manual');
      await setReduceMotion(page, 'On');
      await startHeld(page);
      expect(new Set(await frameHashes(page, 30)).size).toBe(1);
      await expectCanvasPixels(page);
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').settings);
      expect(saved).toMatchObject({ reduceMotion: 'on' });
    });
  }
});
