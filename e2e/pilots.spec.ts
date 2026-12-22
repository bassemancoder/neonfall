import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import { dropPiece, expectArchitectWells, expectCanvasPixels, expectGameplayHeader, leaveSettings, openSettingsSection, readMatch, startLocalCoop, startLocalVersus, startSolo, waitForPiece } from './harness';
import { localMatchConfig, Match } from '@neonfall/core/game';
import { DEFAULT_ARR_TICKS, DEFAULT_DAS_TICKS } from '@neonfall/core/engine/timing';
import { DEFAULT_PLAYER_BINDINGS } from '../packages/web/src/input/bindings';
import { getLanguage, setLanguage, translate } from '../packages/web/src/i18n';

for (const playerCount of [5, 6]) for (const variant of [
  { name: 'War', label: /^Versus War One board/, wells: playerCount },
  { name: 'Co-op', label: /^Co-op One standard/, wells: 1 },
  { name: 'Co-op Wide', label: /^Co-op Wide/, wells: 1 },
]) test(`${playerCount}-player ${variant.name} keeps rebound P${playerCount} controls and visible wells`, async ({ page }, testInfo) => {
  const playerId = `p${playerCount}`;
  await page.addInitScript(() => {
    if (!localStorage.getItem('neonfall.v1')) localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2,
      settings: { music: false, sound: false, focusLocalBoard: true } }));
  });
  await page.goto('/?e2e=1&testClock=manual');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await openSettingsSection(page, 'controls');
  await page.getByRole('button', { name: `P${playerCount}`, exact: true }).click();
  for (const [label, key] of [['Move left', 'KeyB'], ['Hard drop', 'KeyV'], ['Hold', 'KeyM']]) {
    const row = page.getByText(label!, { exact: true }).locator('..');
    await row.getByRole('button', { name: 'Unbound', exact: true }).click();
    await page.keyboard.press(key!);
  }
  await leaveSettings(page);
  await page.reload();
  await page.getByRole('button', { name: /^Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
  await page.getByRole('button', { name: String(playerCount), exact: true }).click();
  await page.getByRole('button', { name: variant.label }).click();
  await page.getByRole('button', { name: /^Architect/ }).click();
  for (let seat = 1; seat < playerCount; seat++) await page.getByRole('button', { name: `P${seat} CPU Easy`, exact: true }).click();
  const position = variant.wells > 1 ? 'Board' : 'Lane';
  await page.getByRole('button', { name: `${position} 3: CPU 3`, exact: true }).click();
  await page.getByRole('button', { name: `${position} ${playerCount}: Player ${playerCount}`, exact: true }).click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__neonfallE2E !== undefined)).toBe(true);
  const advance = () => page.evaluate(async () => {
    const driver = window.__neonfallE2E!;
    await driver.ready();
    await driver.painted(await driver.advance(1));
  });
  await advance();
  expect(await page.evaluate(() => window.__neonfall!.localPlayerId)).toBe(playerId);
  expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards.flatMap(board => board.pilots).map(pilot => pilot.playerId)))
    .toEqual(playerCount === 5 ? ['p1', 'p2', 'p5', 'p4', 'p3'] : ['p1', 'p2', 'p6', 'p4', 'p5', 'p3']);
  const before = await readMatch(page, playerId);
  const command = async (key: string, action: 'moveLeft' | 'hold' | 'hardDrop') => {
    const mark = await page.evaluate(() => window.__neonfallE2E!.markInput());
    await page.keyboard.press(key);
    await page.evaluate(({ mark, action, playerId }) => window.__neonfallE2E!.input(mark, playerId, action), { mark, action, playerId });
    await advance();
  };
  await command('KeyB', 'moveLeft');
  expect((await readMatch(page, playerId))!.active!.x).toBe(before!.active!.x - 1);
  await command('KeyM', 'hold');
  expect((await readMatch(page, playerId))!.hold).toBe(before!.active!.type);
  await command('KeyV', 'hardDrop');
  expect((await readMatch(page, playerId))!.piecesPlaced).toBe(1);
  const pilots = await page.evaluate(() => window.__neonfall!.snapshot!.boards.flatMap(board => board.pilots));
  expect(pilots.filter(pilot => pilot.playerId !== playerId).map(pilot => pilot.stats.piecesPlaced))
    .toEqual(Array.from({ length: playerCount - 1 }, () => 0));
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  for (const viewport of [
    { width: 320, height: 640 }, { width: 390, height: 700 }, { width: 1440, height: 900 }, { width: 480, height: 320 },
    { width: 844, height: 390 },
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(async () => {
      const driver = window.__neonfallE2E!;
      const checkpoint = await driver.ready();
      const frame = await driver.painted(checkpoint);
      await driver.painted(checkpoint, frame.frame);
    });
    const geometry = await expectArchitectWells(page);
    expect(geometry.boards).toHaveLength(variant.wells);
    await expectCanvasPixels(page);
    await page.screenshot({ path: testInfo.outputPath(`${playerCount}-${variant.name.replaceAll(' ', '-')}-${viewport.width}.png`) });
  }
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
  await expect(page.getByTestId('architect-details')).toHaveCount(variant.wells);
});

for (const width of [320, 390, 1440]) test(`local setup positions stay inside the card for five and six players at ${width}px`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 800 });
  await page.goto('/?e2e=1');
  await page.getByRole('button', { name: /^Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
  for (const playerCount of [4, 5, 6]) for (const [label, position] of [[/^Versus War One board/, 'Board'], [/^Co-op One standard/, 'Lane']] as const) {
    await page.getByRole('button', { name: String(playerCount), exact: true }).click();
    await page.getByRole('button', { name: label }).click();
    const slots = page.getByRole('button', { name: new RegExp(`^${position} \\d: `) });
    await expect(slots).toHaveCount(playerCount);
    const layout = await slots.evaluateAll((buttons) => {
      const section = buttons[0]!.parentElement!.parentElement!;
      const card = section.getBoundingClientRect();
      return buttons.map((button) => {
        const box = button.getBoundingClientRect();
        return { left: box.left, right: box.right, top: box.top, height: box.height, overflow: button.scrollWidth - button.clientWidth,
          cardLeft: card.left, cardRight: card.right, cardOverflow: section.scrollWidth - section.clientWidth };
      });
    });
    for (const [index, slot] of layout.entries()) {
      expect(slot.left).toBeGreaterThanOrEqual(slot.cardLeft);
      expect(slot.right).toBeLessThanOrEqual(slot.cardRight + 0.5);
      expect(slot.right).toBeLessThanOrEqual(width);
      expect(slot.height).toBeGreaterThanOrEqual(44);
      expect(slot.overflow).toBeLessThanOrEqual(0);
      expect(slot.cardOverflow).toBeLessThanOrEqual(0);
      const next = layout[index + 1];
      if (next && Math.round(next.top) === Math.round(slot.top)) expect(slot.right).toBeLessThanOrEqual(next.left);
    }
    const rows = new Set(layout.map((slot) => Math.round(slot.top))).size;
    expect(rows).toBe(playerCount > 4 ? 2 : 1);
    if (playerCount === 6) await slots.first().locator('xpath=../..').screenshot({ path: testInfo.outputPath(`positions-${position}-${width}.png`) });
  }
});

for (const language of ['en', 'fr', 'ja', 'ru'] as const) for (const matchMode of ['versus', 'versusWar'] as const) {
  for (const focusIndex of [0, 1, 2, 3, 4, 5]) {
    test(`Architect narrow focused rails ${matchMode} P${focusIndex + 1} ${language}`, { tag: '@real-countdown' }, async ({ page }, testInfo) => {
      const playerCount = Math.max(4, focusIndex + 1);
      const bindings = DEFAULT_PLAYER_BINDINGS.map((binding, seat) => seat >= 4 && seat === focusIndex
        ? { held: { KeyB: 'left' as const }, tap: { KeyV: 'hardDrop' as const }, control: {}, local: {} }
        : binding);
      const previousLanguage = getLanguage();
      setLanguage(language);
      const labels = {
        multiplayer: translate('Multiplayer'),
        local: translate('Local'),
        variant: translate(matchMode === 'versus' ? 'Versus' : 'Versus War'),
        architect: translate('Architect'),
        start: translate('Start'),
        menu: translate('Menu'),
        paused: translate('Paused'),
        resume: translate('Resume'),
        quit: translate('Quit to menu'),
        bots: Array.from({ length: playerCount }, (_, seat) => translate('P{{seat}} CPU {{difficulty}}', {
          seat: seat + 1, difficulty: translate('Easy'),
        })),
      };
      setLanguage(previousLanguage);
      const bots = Array.from({ length: playerCount }, (_, index) => index === focusIndex ? null : { difficulty: 'easy' as const });
      const playerId = `p${focusIndex + 1}`;
      await page.setViewportSize({ width: 568, height: 320 });
      await page.addInitScript(({ language, bindings }) => {
        Math.random = () => 19.25 / 0x7fffffff;
        localStorage.setItem('neonfall.v1', JSON.stringify({ language, settingsVersion: 2,
          settings: { music: false, sound: false, focusLocalBoard: true, playerBindings: bindings },
          bests: { marathon: { score: 1234, lines: 10, elapsedTicks: 600 } } }));
      }, { language, bindings });
      const uploads: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/scores')) uploads.push(request.url());
      });
      await page.goto('/?e2e=1&testClock=manual');
      await expect(page.locator('html')).toHaveAttribute('lang', language);
      await expect.poll(() => page.evaluate(() => window.__neonfallE2E !== undefined)).toBe(true);
      const records = () => page.evaluate(() => {
        const { bests, history } = JSON.parse(localStorage.getItem('neonfall.v1')!);
        return { bests, history };
      });
      const saved = await records();
      const choice = (name: string) => page.getByRole('button').filter({ has: page.getByText(name, { exact: true }) });
      await choice(labels.multiplayer).click();
      await choice(labels.local).click();
      await page.getByRole('button', { name: String(playerCount), exact: true }).click();
      await choice(labels.variant).click();
      await choice(labels.architect).click();
      for (const seat of Array.from({ length: playerCount }, (_, seat) => seat).filter((seat) => seat !== focusIndex)) {
        await page.getByRole('button', { name: labels.bots[seat], exact: true }).click();
      }
      await page.getByRole('button', { name: labels.start, exact: true }).click();
      const advance = () => page.evaluate(async () => {
        const driver = window.__neonfallE2E!;
        await driver.ready();
        await driver.painted(await driver.advance(1));
      });
      const paint = () => page.evaluate(async () => {
        const driver = window.__neonfallE2E!;
        const checkpoint = await driver.ready();
        const frame = await driver.painted(checkpoint);
        await driver.painted(checkpoint, frame.frame);
      });
      for (const viewport of [{ width: 568, height: 320 }, { width: 480, height: 320 }]) {
        await page.setViewportSize(viewport);
        await paint();
        await expect(page.getByTestId('architect-panel')).toHaveCount(playerCount);
        await expect(page.locator('[data-architect-value="bonus"]')).toHaveText(Array.from({ length: playerCount }, () => '+500'));
        await expect(page.locator('[data-architect-value="progress"]')).toHaveText(Array.from({ length: playerCount }, () => '0/3'));
        const numeric = await page.locator('[data-architect-value="progress"], [data-architect-value="bonus"]').evaluateAll((elements) =>
          elements.map((element) => {
            const style = getComputedStyle(element);
            const bounds = element.getBoundingClientRect();
            const panel = element.closest('[data-testid="architect-panel"]')!.getBoundingClientRect();
            return {
              font: Number.parseFloat(style.fontSize),
              visible: bounds.width > 0 && bounds.height > 0 && style.visibility === 'visible' && style.clipPath === 'none',
              fits: bounds.left >= panel.left - 1 && bounds.right <= panel.right + 1 &&
                bounds.top >= panel.top - 1 && bounds.bottom <= panel.bottom + 1 &&
                element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1,
            };
          }));
        expect(numeric).toHaveLength(playerCount * 2);
        for (const value of numeric) {
          expect(value.font).toBeGreaterThanOrEqual(11);
          expect(value.visible).toBe(true);
          expect(value.fits, 'Opening +500 and the entire fraction remain visible').toBe(true);
        }
        expect((await readMatch(page, playerId))!.tick).toBe(0);
      }
      await advance();
      expect(await page.evaluate(() => window.__neonfall!.localPlayerId)).toBe(playerId);
      const simulation = new Match(localMatchConfig({ gameMode: 'architect', matchMode, playerCount, seed: 19, bots }));
      simulation.step();
      const mark = await page.evaluate(() => window.__neonfallE2E!.markInput());
      const key = Object.entries(bindings[focusIndex]!.tap).find(([, action]) => action === 'hardDrop')![0];
      await page.keyboard.press(key);
      await page.evaluate(({ mark, playerId }) => window.__neonfallE2E!.input(mark, playerId, 'hardDrop'), { mark, playerId });
      await advance();
      simulation.enqueue(playerId, ['hardDrop']);
      simulation.step();
      expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => ({
        cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots, architect: board.architect,
      })))).toEqual(simulation.snapshot().boards.map((board) => ({
        cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots, architect: board.architect,
      })));
      await page.getByRole('button', { name: labels.menu, exact: true }).click();
      await expect(page.getByRole('heading', { name: labels.paused, exact: true })).toBeVisible();
      await expect(page.getByTestId('architect-details')).toHaveCount(playerCount);
      await page.getByRole('button', { name: labels.resume, exact: true }).click();
      await page.evaluate(async () => {
        const driver = window.__neonfallE2E!;
        await driver.painted(await driver.ready());
      });
      for (const viewport of [{ width: 568, height: 320 }, { width: 480, height: 320 }]) {
        await page.setViewportSize(viewport);
        await paint();
        const geometry = await expectArchitectWells(page);
        for (const [index, board] of geometry.boards.entries()) {
          if (index !== focusIndex) expect(geometry.boards[focusIndex]!.well.width).toBeGreaterThan(board.well.width);
          expect(board.garbage.width > 0).toBe(matchMode === 'versusWar');
        }
        expect((await readMatch(page, playerId))!.tick).toBe(2);
        await page.screenshot({ path: testInfo.outputPath(`architect-rails-${matchMode}-p${focusIndex + 1}-${language}-${viewport.width}x${viewport.height}.png`) });
      }
      const leftKey = Object.entries(bindings[focusIndex]!.held).find(([, action]) => action === 'left')![0];
      const heldMark = await page.evaluate(() => window.__neonfallE2E!.markInput());
      await page.keyboard.down(leftKey);
      try {
        await page.evaluate(({ mark, playerId }) => window.__neonfallE2E!.input(mark, playerId, 'moveLeft'), { mark: heldMark, playerId });
        await advance();
        const firstMove = (await readMatch(page, playerId))!.active!.x;
        await page.setViewportSize({ width: 568, height: 320 });
        for (let tick = 0; tick < DEFAULT_DAS_TICKS + DEFAULT_ARR_TICKS + 2; tick++) await advance();
        expect((await readMatch(page, playerId))!.active!.x).toBeLessThan(firstMove);
        expect(await page.evaluate((index) => window.__neonfall!.snapshot!.boards[index]!.architect!.progress, focusIndex)).toBe(1);
        await expectArchitectWells(page);
      } finally { await page.keyboard.up(leftKey); }
      await page.getByRole('button', { name: labels.menu, exact: true }).click();
      await expect(page.getByRole('heading', { name: labels.paused, exact: true })).toBeVisible();
      await page.getByRole('button', { name: labels.quit, exact: true }).click();
      await expect(page.locator('canvas:not([data-backdrop])')).toHaveCount(0);
      expect(await records()).toEqual(saved);
      expect(uploads).toEqual([]);
    });
  }
}

for (const variant of [
  { name: 'Co-op', label: /^Co-op One standard/, matchMode: 'coop', extended: false, powers: false, playerCount: 2 },
  { name: 'Co-op Wide', label: /^Co-op Wide/, matchMode: 'coop', extended: true, powers: false, playerCount: 2 },
  { name: 'four-well Versus', label: /^Versus One board/, matchMode: 'versus', extended: false, powers: false, playerCount: 4 },
  { name: 'focused four-well Versus', label: /^Versus One board/, matchMode: 'versus', extended: false, powers: false, playerCount: 4, focused: true },
  { name: 'War', label: /^Versus War One board/, matchMode: 'versusWar', extended: false, powers: false, playerCount: 2 },
  { name: 'Powers', label: /^Versus War: Powers/, matchMode: 'versusWar', extended: false, powers: true, playerCount: 2 },
  { name: 'Team War', label: /^Team War 2v2/, matchMode: 'teamWar', extended: false, powers: false, playerCount: 4 },
] as const) {
  const focused = 'focused' in variant && variant.focused;
  test(`Architect local ${variant.name} preserves ordinary pits, per-well progress and ${focused ? 'CPU exclusion' : 'multiplayer results policy'}`,
    { tag: '@real-countdown' }, async ({ page }, testInfo) => {
      // Four wells, a real countdown and per-well inspection have measured above 50s under parallel shards.
      test.setTimeout(90_000);
      await page.addInitScript((focused) => {
        Math.random = () => 19.25 / 0x7fffffff;
        localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2,
          settings: { music: false, sound: false, focusLocalBoard: focused },
          bests: { marathon: { score: 1234, lines: 10, elapsedTicks: 600 } } }));
      }, focused);
      await page.goto('/?e2e=1&testClock=manual');
      await expect.poll(() => page.evaluate(() => window.__neonfallE2E !== undefined)).toBe(true);
      const saved = await page.evaluate(() => {
        const { bests, history } = JSON.parse(localStorage.getItem('neonfall.v1')!);
        return { bests, history };
      });
      const uploads: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/scores')) uploads.push(request.url());
      });
      await page.getByRole('button', { name: /^Multiplayer/ }).click();
      await page.getByRole('button', { name: /^Local/ }).click();
      await page.getByRole('button', { name: /^Architect/ }).click();
      await page.getByRole('button', { name: variant.label }).click();
      await page.getByRole('button', { name: String(variant.playerCount), exact: true }).click();
      if (focused) {
        for (const seat of [2, 3, 4]) await page.getByRole('button', { name: `P${seat} CPU Easy`, exact: true }).click();
        await expect(page.getByRole('button', { name: 'Start', exact: true }))
          .toHaveAccessibleDescription('Unranked: games with CPUs do not submit scores.');
      }
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      const advance = (ticks = 1) => page.evaluate(async (ticks) => {
        const driver = window.__neonfallE2E!;
        await driver.ready();
        const checkpoint = await driver.advance(ticks);
        await driver.painted(checkpoint);
      }, ticks);
      await advance();
      const participants = focused
        ? { bots: [null, { difficulty: 'easy' }, { difficulty: 'easy' }, { difficulty: 'easy' }] as const }
        : {};
      const simulation = new Match(localMatchConfig({ ...variant, ...participants, seed: 19, gameMode: 'architect' }));
      const ordinary = new Match(localMatchConfig({ ...variant, ...participants, seed: 19, gameMode: 'marathon' }));
      simulation.step();
      ordinary.step();
      const initial = await page.evaluate(() => window.__neonfall!.snapshot!);
      if (focused) expect(await page.evaluate(() => window.__neonfall!.localPlayerId)).toBe('p1');
      expect(initial.boards.map((board) => board.architect)).toEqual(simulation.snapshot().boards.map((board) => board.architect));
      expect(new Set(initial.boards.map((board) => JSON.stringify(board.architect))).size).toBe(1);
      for (let seat = 0; seat < (focused ? 1 : variant.playerCount); seat++) {
        const mark = await page.evaluate(() => window.__neonfallE2E!.markInput());
        const key = Object.entries(DEFAULT_PLAYER_BINDINGS[seat].tap).find(([, action]) => action === 'hardDrop')![0];
        await page.keyboard.press(key);
        await page.evaluate(({ mark, seat }) => window.__neonfallE2E!.input(mark, `p${seat + 1}`, 'hardDrop'), { mark, seat });
        simulation.enqueue(`p${seat + 1}`, ['hardDrop']);
        ordinary.enqueue(`p${seat + 1}`, ['hardDrop']);
        await advance();
        simulation.step();
        ordinary.step();
        const actual = await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => ({
          cells: Array.from(board.cells), stats: board.stats, architect: board.architect, pilots: board.pilots,
        })));
        expect(actual).toEqual(simulation.snapshot().boards.map((board) => ({
          cells: Array.from(board.cells), stats: board.stats, architect: board.architect, pilots: board.pilots,
        })));
        expect(actual.map((board) => board.cells)).toEqual(ordinary.snapshot().boards.map((board) => Array.from(board.cells)));
        for (const board of actual) expect(board.stats.score).toBe(board.pilots.reduce((sum, pilot) => sum + pilot.stats.score, 0));
      }
      await page.keyboard.press('Escape');
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Resume', exact: true }).click();
      await page.evaluate(async () => {
        const driver = window.__neonfallE2E!;
        await driver.painted(await driver.ready());
      });
      const viewports = [{ width: 320, height: 640 }, { width: 320, height: 700 }, { width: 390, height: 700 },
        { width: 390, height: 844 }, { width: 1440, height: 900 }, { width: 844, height: 390 },
        ...(focused ? [{ width: 320, height: 568 }, { width: 375, height: 667 }, { width: 414, height: 736 },
          { width: 667, height: 375 }, { width: 375, height: 656 }] : [])];
      for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        const geometry = await expectArchitectWells(page);
        if (focused) {
          for (const opponent of geometry.boards.slice(1)) expect(geometry.boards[0]!.well.width).toBeGreaterThan(opponent.well.width);
          if (viewport.width === 320 && viewport.height === 640) {
            expect(await page.locator('[data-testid="architect-panel"][data-architect-layout="inline"]').count()).toBeGreaterThan(0);
          }
        }
        await page.screenshot({ path: testInfo.outputPath(`architect-${variant.matchMode}-${variant.extended}-${viewport.width}x${viewport.height}.png`) });
      }
      await page.keyboard.press('Escape');
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
      await expect(page.getByTestId('architect-details')).toHaveCount(initial.boards.length);
      const paused = await page.evaluate(() => window.__neonfall!.snapshot!);
      await expect(page.evaluate(() => window.__neonfallE2E!.advance(1))).rejects.toThrow('E2E clock is not ready');
      expect(await page.evaluate(() => window.__neonfall!.snapshot!)).toEqual(paused);
      if (focused) {
        await page.getByRole('button', { name: 'Quit to menu', exact: true }).click();
        await expect(page.locator('canvas:not([data-backdrop])')).toHaveCount(0);
      } else {
        await page.getByRole('button', { name: 'Resume', exact: true }).click();
        await advance();
        for (let count = 0; count < 40 && !(await readMatch(page))!.finished; count++) {
          for (let seat = 0; seat < variant.playerCount; seat++) {
            const pilot = await readMatch(page, `p${seat + 1}`);
            if (!pilot?.active) continue;
            const mark = await page.evaluate(() => window.__neonfallE2E!.markInput());
            const key = Object.entries(DEFAULT_PLAYER_BINDINGS[seat].tap).find(([, action]) => action === 'hardDrop')![0];
            await page.keyboard.press(key);
            await page.evaluate(({ mark, seat }) => window.__neonfallE2E!.input(mark, `p${seat + 1}`, 'hardDrop'), { mark, seat });
          }
          await advance(15);
        }
        await expect(page.getByRole('button', { name: 'Play again', exact: true })).toBeVisible();
        // Every local game can be watched again, CPUs and shared wells included.
        await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeEnabled();
        await expect(page.getByTestId('architect-summary').getByTestId('architect-details')).toHaveCount(initial.boards.length);
      }
      expect(await page.evaluate(() => {
        const { bests, history } = JSON.parse(localStorage.getItem('neonfall.v1')!);
        return { bests, history };
      })).toEqual(saved);
      expect(uploads).toEqual([]);
    });
}

for (const variant of [
  { name: 'Co-op', label: /^Co-op One standard/, matchMode: 'coop', extended: false, powers: false, playerCount: 2 },
  { name: 'Co-op Wide', label: /^Co-op Wide/, matchMode: 'coop', extended: true, powers: false, playerCount: 2 },
  { name: 'Versus', label: /^Versus One board/, matchMode: 'versus', extended: false, powers: false, playerCount: 2 },
  { name: 'War', label: /^Versus War One board/, matchMode: 'versusWar', extended: false, powers: false, playerCount: 2 },
  { name: 'Powers', label: /^Versus War: Powers/, matchMode: 'versusWar', extended: false, powers: true, playerCount: 2 },
  { name: 'Team War', label: /^Team War 2v2/, matchMode: 'teamWar', extended: false, powers: false, playerCount: 4 },
] as const) for (const width of [320, 1440]) {
  test(`Cosmic local ${variant.name} paints independent warnings and exact impacts at ${width}px`, { tag: '@real-countdown' }, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width === 320 ? 700 : 900 });
    await page.addInitScript(() => {
      Math.random = () => 7.25 / 0x7fffffff;
      localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false } }));
    });
    await page.goto('/?e2e=1&testClock=manual');
    await expect.poll(() => page.evaluate(() => window.__neonfallE2E !== undefined)).toBe(true);
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Local/ }).click();
    await page.getByRole('button', { name: /^Cosmic/ }).click();
    await page.getByRole('button', { name: variant.label }).click();
    await expect(page.getByRole('button', { name: /^Cosmic/ })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    const advance = (ticks: number) => page.evaluate(async (ticks) => {
      const driver = window.__neonfallE2E!;
      await driver.ready();
      let checkpoint = await driver.advance(Math.min(ticks, 600));
      for (let remaining = ticks - 600; remaining > 0; remaining -= 600) checkpoint = await driver.advance(Math.min(remaining, 600));
      await driver.painted(checkpoint);
      return checkpoint;
    }, ticks);
    await advance(1);
    const layout = await expectGameplayHeader(page);
    const simulation = new Match(localMatchConfig({ ...variant, gameMode: 'cosmic', seed: 7 }));
    simulation.step();
    const mark = await page.evaluate(() => window.__neonfallE2E!.markInput());
    for (let seat = 0; seat < variant.playerCount; seat++) {
      const key = Object.entries(DEFAULT_PLAYER_BINDINGS[seat].tap).find(([, action]) => action === 'hardDrop')![0];
      await page.keyboard.press(key);
      await page.evaluate(({ mark, seat }) => window.__neonfallE2E!.input(mark, `p${seat + 1}`, 'hardDrop'), { mark, seat });
      simulation.enqueue(`p${seat + 1}`, ['hardDrop']);
    }
    await advance(1);
    simulation.step();
    await advance(897);
    for (let tick = 2; tick < 900; tick++) simulation.step();
    const expectedWarning = simulation.snapshot();
    const markers = expectedWarning.boards.map((board, index) => {
      const shot = board.cosmicWarning!;
      expect(shot).not.toBeNull();
      const cell = shot.cells[0];
      const geometry = layout.boards[index];
      return { x: geometry.well.x + (cell.x + (shot.kind === 'laser' ? 0.35 : 0.2)) * geometry.cell,
        y: geometry.well.y + (cell.y - board.dimensions.visibleTop + (shot.kind === 'laser' ? 0.35 : 0.45)) * geometry.cell };
    });
    const sample = () => page.locator('canvas').evaluate((element, markers) => {
      const canvas = element as HTMLCanvasElement;
      const scale = canvas.width / canvas.getBoundingClientRect().width;
      const context = canvas.getContext('2d')!;
      return markers.map((marker) => Array.from(context.getImageData(Math.floor(marker.x * scale) - 1,
        Math.floor(marker.y * scale) - 1, 3, 3).data));
    }, markers);
    const before = await sample();
    await advance(1);
    const actualWarning = await page.evaluate(() => window.__neonfall!.snapshot!);
    expect(actualWarning.boards.map((board) => board.cosmicWarning)).toEqual(expectedWarning.boards.map((board) => board.cosmicWarning));
    expect(new Set(actualWarning.boards.map((board) => JSON.stringify(board.cosmicWarning))).size).toBe(actualWarning.boards.length);
    const after = await sample();
    for (let index = 0; index < markers.length; index++) {
      expect(after[index].reduce((sum, value, channel) => sum + Math.abs(value - before[index][channel]), 0), `well ${index + 1} warning pixels`).toBeGreaterThan(60);
    }
    await page.screenshot({ path: testInfo.outputPath(`cosmic-${variant.matchMode}-${width}-warning.png`) });
    await advance(45);
    for (let tick = 900; tick < 945; tick++) simulation.step();
    const actual = await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => ({
      cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots, warning: board.cosmicWarning,
    })));
    expect(actual).toEqual(simulation.snapshot().boards.map((board) => ({
      cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots, warning: board.cosmicWarning,
    })));
    await expectCanvasPixels(page);
    await page.screenshot({ path: testInfo.outputPath(`cosmic-${variant.matchMode}-${width}-impact.png`) });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
  });
}

/** Pilot two's identity colour, which no piece in the palette shares. */
const PILOT_TWO = { r: 0xff, g: 0x2f, b: 0xb9 };

/**
 * Counts pixels close to a colour anywhere on the surface. The board is a canvas, so a
 * screenshot proves nothing in headless Chromium: only the pixels themselves do.
 */
async function countColor(page: Page, target: typeof PILOT_TWO, boardIndex: number | null = null): Promise<number> {
  return page.evaluate(({ want, boardIndex }) => {
    const canvas = document.querySelector('canvas');
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return -1;
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let hits = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (boardIndex !== null && Math.floor(((i / 4) % canvas.width) / (canvas.width / 2)) !== boardIndex) continue;
      if (data[i + 3] < 200) continue;
      const brightness = boardIndex === null ? 1 : (data[i] ?? 0) / want.r;
      if (brightness < 0.5) continue;
      if (
        Math.abs((data[i] ?? 0) - want.r * brightness) < 12 &&
        Math.abs((data[i + 1] ?? 0) - want.g * brightness) < 12 &&
        Math.abs((data[i + 2] ?? 0) - want.b * brightness) < 12
      ) {
        hits++;
      }
    }
    return hits;
  }, { want: target, boardIndex });
}

async function startCoop(page: Page): Promise<void> {
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
  await page.getByRole('button', { name: '2', exact: true }).click();
  await page.getByRole('button', { name: /^Co-op/ }).first().click();
  await page.getByRole('button', { name: 'Start' }).click();
  await expect
    .poll(async () => (await readMatch(page))?.active != null, { timeout: 15_000 })
    .toBe(true);
}

test.describe('telling pilots apart', () => {
  for (const { width, chill } of [
    { width: 320, chill: false }, { width: 1155, chill: false }, { width: 1440, chill: false },
    { width: 320, chill: true }, { width: 1440, chill: true },
  ]) {
    test(`${chill ? 'Chill ' : ''}Team War paints two shared wells and moving pieces at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width === 320 ? 640 : width === 1155 ? 768 : 900 });
      await page.goto('/?e2e=1');
      await page.getByRole('button', { name: /Multiplayer/ }).click();
      await page.getByRole('button', { name: /^Local/ }).click();
      await page.getByRole('button', { name: /^Team War 2v2/ }).click();
      if (chill) {
        await page.getByRole('button', { name: /^Chill/ }).click();
        for (let step = 0; step < 4; step++) await page.getByRole('slider', { name: 'Chill level' }).press('ArrowRight');
      }
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      await waitForPiece(page);
      for (const boardIndex of [0, 1]) {
        await expect.poll(() => countColor(page, PILOT_TWO, boardIndex)).toBeGreaterThan(100);
      }
      const before = (await readMatch(page))!;
      await page.keyboard.press('ArrowRight');
      await expect.poll(async () => (await readMatch(page))?.active?.x).toBe(before.active!.x + 1);
      await dropPiece(page);
      await expectGameplayHeader(page);
      if (chill) expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards.every((board) => board.stats.level === 5))).toBe(true);
      await expect(page.getByText(/^Team [AB]$/)).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`team-local-${width}.png`) });
    });
  }

  for (const mode of ['solo', 'coop', 'versus', 'war'] as const) {
    test(`shared gameplay header preserves ${mode} totals across viewport sizes`, async ({ page }, testInfo) => {
      await page.goto('/?e2e=1');
      if (mode === 'solo') await startSolo(page);
      else if (mode === 'coop') await startLocalCoop(page);
      else await startLocalVersus(page, { playerCount: 4, war: mode === 'war' });
      await dropPiece(page);
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 320, height: 640 },
        { width: 390, height: 844 },
        { width: 844, height: 390 },
      ]) {
        await page.setViewportSize(viewport);
        await expectGameplayHeader(page);
        await page.screenshot({ path: testInfo.outputPath(`header-${mode}-${viewport.width}.png`) });
      }
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
    });
  }

  test('batched gameplay header checks reject shifted clocks and duplicate names', async ({ page }) => {
    await page.goto('/?e2e=1');
    await startLocalCoop(page);
    await expectGameplayHeader(page);
    const clock = page.getByRole('group', { name: 'Match time', exact: true });
    const transform = await clock.evaluate((element) => {
      if (!(element instanceof HTMLElement)) throw new Error('Expected the DOM clock');
      const previous = element.style.transform;
      element.style.transform = 'translateX(20px)';
      return previous;
    });
    try {
      await expect(expectGameplayHeader(page)).rejects.toThrow('clock should remain centered');
    } finally {
      await clock.evaluate((element, previous) => {
        if (!(element instanceof HTMLElement)) throw new Error('Expected the DOM clock');
        element.style.transform = previous;
      }, transform);
    }
    const name = await page.evaluate(() => window.__neonfall!.snapshot!.boards[0].players[0].name);
    await page.getByText(name, { exact: true }).evaluate((element) => {
      const duplicate = element.cloneNode(true);
      if (!(duplicate instanceof HTMLElement)) throw new Error('Expected a DOM player label');
      duplicate.dataset.headerDuplicate = 'true';
      element.after(duplicate);
    });
    try {
      await expect(expectGameplayHeader(page)).rejects.toThrow('player label should be unique');
    } finally {
      await page.locator('[data-header-duplicate]').evaluateAll((elements) => elements.forEach((element) => element.remove()));
    }
    await expectGameplayHeader(page);
    await expectCanvasPixels(page);
  });

  test('shared gameplay header retains focused opponents and their identities', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/?e2e=1');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await openSettingsSection(page, 'gameplay');
    const focus = page.locator('section').filter({ has: page.getByText('Focus my board', { exact: true }) });
    await focus.getByRole('button', { name: 'On', exact: true }).click();
    await leaveSettings(page);
    await startLocalVersus(page, { cpu: true, war: true });
    const layout = await expectGameplayHeader(page);
    expect(layout.boards[0]!.cell).toBeGreaterThan(layout.boards[1]!.cell);
    expect(layout.boards[1]!.chrome).toBe(false);
    await page.screenshot({ path: testInfo.outputPath('header-focused-320.png') });
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
  });

  test('a shared well paints each pilot their own colour', async ({ page }) => {
    // The null renderer draws nothing, so this suite needs the real one.
    await page.goto('/?e2e=1');
    await startCoop(page);

    /*
     * The pilot badge is already this colour and accounts for roughly a dozen pixels, so
     * the bar sits well above it. A tinted piece measures a couple of hundred.
     */
    await expect
      .poll(async () => countColor(page, PILOT_TWO), { timeout: 10_000 })
      .toBeGreaterThan(100);
  });

  test('a well of one leaves the piece colours alone', async ({ page }) => {
    await page.goto('/?e2e=1');
    await startSolo(page);
    await expect
      .poll(async () => (await readMatch(page))?.active != null, { timeout: 15_000 })
      .toBe(true);

    // Solo has nobody to distinguish, so the pilot palette must never appear.
    await page.waitForTimeout(1000);
    expect(await countColor(page, PILOT_TWO)).toBe(0);
  });
});
