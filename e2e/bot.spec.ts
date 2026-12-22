import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import { leaveSettings, openApp, openSettingsSection, resumeMatch, streakGlow, waitForPiece } from './harness';
import { BotDirector } from '@neonfall/core/bot';
import { Match, versusMatchConfig } from '@neonfall/core/game';
import { pieceCells } from '@neonfall/core/engine/pieces';
import { NEON_THEME } from '../packages/web/src/render/theme';
import { computeMatchLayout } from '../packages/web/src/render/layout';
import type * as EffectsModule from '../packages/web/src/render/canvas2d/effects';

for (const width of [320, 1440]) {
  test(`three Ace boards keep playing on the four-line-clear tick at ${width}px`, { tag: '@real-countdown' }, async ({ page }, testInfo) => {
    const config = versusMatchConfig({
      gameMode: 'marathon', seed: 4242, playerCount: 3,
      bots: Array.from({ length: 3 }, () => ({ difficulty: 'ace' })),
    });
    const simulation = new Match(config);
    const bots = new BotDirector(config);
    let expected = simulation.snapshot();
    let clearedBoard = '';
    for (let tick = 0; tick < 600 && !clearedBoard; tick++) {
      for (const input of bots.observe(expected)) simulation.enqueue(input.playerId, input.actions);
      const result = simulation.advance();
      expected = result.snapshot;
      clearedBoard = result.events.find((entry) => entry.events.some((event) =>
        event.kind === 'lineClear' && event.rows.length === 4))?.boardId ?? '';
    }
    expect(clearedBoard).not.toBe('');
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(() => {
      Math.random = () => 4242.25 / 0x7fffffff;
      localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false } }));
    });
    await page.goto('/?e2e=1&testClock=manual');
    // The main entry finishes the coordinator import before rendering the menu.
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    expect(await page.evaluate(() => window.__neonfallE2E !== undefined)).toBe(true);
    const observation = await page.evaluateHandle(async () => {
      const path = '/src/render/canvas2d/effects.ts';
      const { EffectState }: typeof EffectsModule = await import(path);
      const ingest = EffectState.prototype.ingest;
      const flashes: Array<{ tick: number; rows: number; life: number; particles: number }> = [];
      EffectState.prototype.ingest = function (events, color, reducedMotion) {
        ingest.call(this, events, color, reducedMotion);
        for (const event of events) if (event.kind === 'lineFlash') {
          flashes.push({ tick: window.__neonfall!.snapshot!.tick, rows: event.rows.length,
            life: this.flashes.at(-1)!.maxLife, particles: this.particles.length });
        }
      };
      return { flashes, restore: () => { EffectState.prototype.ingest = ingest; } };
    });
    try {
      await page.getByRole('button', { name: /^Local/ }).click();
      await page.getByRole('button', { name: '3', exact: true }).click();
      await page.getByRole('button', { name: /^Versus One board/ }).click();
      for (let seat = 1; seat <= 3; seat++) await page.getByRole('button', { name: `P${seat} CPU Ace`, exact: true }).click();
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      await page.evaluate(async (tick) => {
        const driver = window.__neonfallE2E!;
        await driver.ready();
        await driver.advance(tick - 1);
        const checkpoint = await driver.advance(1);
        await driver.painted(checkpoint);
      }, expected.tick);
      const actual = await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => ({
        cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots,
        clearDelay: board.clearDelay, pendingClearRows: board.pendingClearRows,
      })));
      expect(actual).toEqual(expected.boards.map((board) => ({
        cells: Array.from(board.cells), stats: board.stats, pilots: board.pilots,
        clearDelay: 0, pendingClearRows: [],
      })));
      const flashes = await observation.evaluate(({ flashes }) => flashes);
      expect(flashes).toContainEqual({ tick: expected.tick, rows: 4, life: 0.3, particles: expect.any(Number) });
      expect(flashes.every((flash) => flash.particles > 0)).toBe(true);
      // A held worker checkpoint does not force the normally throttled HUD to publish.
      const size = await page.locator('canvas').evaluate((canvas) => {
        const rect = canvas.getBoundingClientRect();
        return { width: Math.floor(rect.width), height: Math.floor(rect.height) };
      });
      const layout = computeMatchLayout(size.width, size.height, expected.boards.map((board) => ({
        dimensions: board.dimensions, pilotCount: board.pilots.length, gutter: false,
      })), 2, null);
      const index = expected.boards.findIndex((board) => board.boardId === clearedBoard);
      const board = expected.boards[index];
      const active = board.pilots[0].active!;
      const cells = pieceCells(active.type, active.rotation).map((cell) => ({
        x: layout.boards[index].well.x + (active.x + cell.x + 0.5) * layout.boards[index].cell,
        y: layout.boards[index].well.y + (active.y + cell.y - board.dimensions.visibleTop + 0.55) * layout.boards[index].cell,
      }));
      const pixels = await page.locator('canvas').evaluate((canvas, cells) => {
        const surface = canvas as HTMLCanvasElement;
        const scale = surface.width / surface.getBoundingClientRect().width;
        return cells.map(({ x, y }) => Array.from(surface.getContext('2d')!.getImageData(
          Math.floor(x * scale), Math.floor(y * scale), 1, 1,
        ).data).slice(0, 3));
      }, cells);
      const color = Number.parseInt(NEON_THEME.pieceColors[active.type].slice(1), 16);
      const rgb = [color >> 16, (color >> 8) & 255, color & 255];
      expect(pixels).toHaveLength(4);
      for (const pixel of pixels) for (let channel = 0; channel < 3; channel++) {
        expect(Math.abs(pixel[channel] - rgb[channel]), `spawn pixel ${pixel}, expected ${rgb}`).toBeLessThan(55);
      }
      await page.screenshot({ path: testInfo.outputPath(`immediate-clear-${width}.png`) });
      expect(await page.evaluate(() => window.__neonfall!.snapshot!.tick)).toBe(expected.tick);
      for (const input of bots.observe(expected)) simulation.enqueue(input.playerId, input.actions);
      const next = simulation.advance().snapshot;
      await page.evaluate(async () => {
        const checkpoint = await window.__neonfallE2E!.advance(1);
        await window.__neonfallE2E!.painted(checkpoint);
      });
      expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards.map((board) => board.pilots)))
        .toEqual(next.boards.map((board) => board.pilots));
    } finally {
      await observation.evaluate((probe) => probe.restore());
      await observation.dispose();
    }
  });
}

interface SeatView {
  playerId: string;
  piecesPlaced: number;
}

/** Every pilot on every board, which is the only way to watch a CPU seat specifically. */
async function seats(page: Page): Promise<SeatView[]> {
  return page.evaluate(() => {
    const snapshot = window.__neonfall?.snapshot;
    if (!snapshot) return [];
    return snapshot.boards.flatMap((board) =>
      board.pilots.map((pilot) => ({
        playerId: pilot.playerId,
        piecesPlaced: pilot.stats.piecesPlaced,
      })),
    );
  });
}

const placed = (list: SeatView[], playerId: string) =>
  list.find((seat) => seat.playerId === playerId)?.piecesPlaced ?? 0;

async function openLocalSetup(page: Page): Promise<void> {
  await openApp(page);
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
}

test.describe('streak effects', () => {
  const heatGlow = streakGlow;

  async function startAces(page: Page) {
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Local/ }).click();
    await page.getByRole('button', { name: '2', exact: true }).click();
    await page.getByRole('button', { name: /^Versus One board/ }).click();
    for (const seat of [1, 2]) await page.getByRole('button', { name: `P${seat} CPU Ace`, exact: true }).click();
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    await waitForPiece(page);
  }

  for (const width of [390, 1440]) {
    test(`Ace boards heat up, glow and show a flame, until the switch turns it off at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => {
        if (localStorage.getItem('neonfall.v1')) return;
        localStorage.setItem('neonfall.v1', JSON.stringify({
          settingsVersion: 2, settings: { music: false, sound: false, reduceMotion: 'off' },
        }));
      });
      await page.goto('/?e2e=1');
      await startAces(page);

      const chips = page.locator('[data-streak-tier]');
      const hot = page.locator('[data-streak-tier="2"], [data-streak-tier="3"]').first();
      await expect(hot).toBeVisible({ timeout: 30_000 });
      await expect(hot).toHaveAttribute('aria-label', /^(Hot|On fire)$/);
      // The steady innermost outline fills 2 of the strip's 5 columns; passing sparks can only add more.
      await expect.poll(async () => Math.max(...await heatGlow(page)), { timeout: 10_000 }).toBeGreaterThanOrEqual(0.35);
      await page.screenshot({ path: testInfo.outputPath(`streak-on-${width}.png`) });

      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Quit to menu', exact: true }).click();
      await page.goto('/?e2e=1');
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await openSettingsSection(page, 'graphics');
      const group = page.locator('section').filter({ has: page.getByText('Streak effects', { exact: true }) });
      await group.getByRole('button', { name: 'Off', exact: true }).click();
      await expect(group.getByRole('button', { name: 'Off', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await leaveSettings(page);
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).settings.streakEffects)).toBe(false);

      await startAces(page);
      await expect.poll(async () => Math.min(...(await seats(page)).map((seat) => seat.piecesPlaced)), { timeout: 30_000 })
        .toBeGreaterThan(40);
      await expect(chips).toHaveCount(0);
      expect(Math.max(...await heatGlow(page))).toBeLessThan(0.1);
      await page.screenshot({ path: testInfo.outputPath(`streak-off-${width}.png`) });
    });
  }
});

test.describe('playing against the computer', () => {
  for (const difficulty of ['Easy', 'Normal', 'Hard', 'Ace']) {
    test(`Architect ${difficulty} CPU uses normal legal controls and stays unranked`, { tag: '@real-countdown' }, async ({ page }) => {
      await page.addInitScript(() => { Math.random = () => 19.25 / 0x7fffffff; });
      await openLocalSetup(page);
      await page.getByRole('button', { name: /^Architect/ }).click();
      await page.getByRole('button', { name: `P2 CPU ${difficulty}`, exact: true }).click();
      await expect(page.getByRole('button', { name: 'Start', exact: true }))
        .toHaveAccessibleDescription('Unranked: games with CPUs do not submit scores.');
      const posts: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/scores')) posts.push(request.url());
      });
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      await waitForPiece(page);
      const opening = await page.evaluate(() => window.__neonfall!.snapshot!);
      const [human, cpu] = opening.boards.map((board) => board.architect!);
      expect(human.current).toBe('lowProfile');
      expect(human.completed).toBe(0);
      // Both wells deal one shared sequence. A goal-chasing CPU can finish the opening goal before
      // this read, and then shows exactly the goal the idle well still previews.
      expect(cpu.completed).toBeLessThanOrEqual(1);
      expect(cpu.current).toBe(cpu.completed === 0 ? human.current : human.next);
      await expect.poll(async () => placed(await seats(page), 'p2'), { timeout: 20000 }).toBeGreaterThan(0);
      const current = await page.evaluate(() => window.__neonfall!.snapshot!);
      expect(current.boards[1].pilots[0].stats.piecesPlaced).toBeGreaterThan(current.boards[0].pilots[0].stats.piecesPlaced);
      expect(current.gameMode).toBe('architect');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('heading', { name: 'Paused', exact: true }))
        .toHaveAccessibleDescription('Unranked: games with CPUs do not submit scores.');
      expect(posts).toEqual([]);
    });
  }

  for (const width of [320, 1440]) {
    test(`starts reassigned Team War teams at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await openLocalSetup(page);
      await page.getByRole('button', { name: /^Team War 2v2/ }).click();
      await expect(page.getByRole('button', { name: '4', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('button', { name: '2', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: /^Sprint 40/ })).toHaveCount(0);
      await page.getByRole('button', { name: 'Team A, lane 2: Player 2', exact: true }).click();
      await page.getByRole('button', { name: 'Team B, lane 1: Player 3', exact: true }).click();
      for (const seat of [2, 3, 4]) await page.getByRole('button', { name: `P${seat} CPU Normal`, exact: true }).click();
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      await waitForPiece(page);
      const shape = await page.evaluate(() => window.__neonfall?.snapshot?.boards.map((board) => ({
        width: board.dimensions.width, players: board.pilots.map((pilot) => pilot.playerId),
      })));
      expect(shape).toEqual([{ width: 10, players: ['p1', 'p3'] }, { width: 10, players: ['p2', 'p4'] }]);
      expect(await page.evaluate(() => window.__neonfall?.snapshot?.matchMode)).toBe('teamWar');
      const before = await page.evaluate(() => window.__neonfall!.snapshot!.boards[0].pilots[0].active!.x);
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => page.evaluate(() => window.__neonfall!.snapshot!.boards[0].pilots[0].active!.x)).toBe(before + 1);
      await page.keyboard.press('ArrowLeft');
      await expect.poll(() => page.evaluate(() => window.__neonfall!.snapshot!.boards[0].pilots[0].active!.x)).toBe(before);
      await expect.poll(async () => placed(await seats(page), 'p3'), { timeout: 20_000 }).toBeGreaterThan(1);
    });
  }

  test('a CPU seat plays itself while the empty seat sits still', async ({ page }) => {
    await openLocalSetup(page);
    await page.getByRole('button', { name: 'P2 CPU Hard' }).click();
    await page.getByRole('button', { name: /^Start$/ }).click();
    await waitForPiece(page);

    await expect.poll(async () => placed(await seats(page), 'p2'), { timeout: 20_000 })
      .toBeGreaterThan(3);

    const list = await seats(page);
    // P1 is nobody's hands here, so it only drops what gravity gives it.
    expect(placed(list, 'p2')).toBeGreaterThan(placed(list, 'p1'));
  });

  test('leaves the keyboard to the human seat', async ({ page }) => {
    await openLocalSetup(page);
    await page.getByRole('button', { name: 'P2 CPU Normal' }).click();
    await page.getByRole('button', { name: /^Start$/ }).click();
    await waitForPiece(page);

    const before = await page.evaluate(
      () => window.__neonfall?.snapshot?.boards[0]?.pilots[0]?.active?.x ?? null,
    );
    await page.keyboard.press('ArrowLeft');

    await expect
      .poll(async () =>
        page.evaluate(() => window.__neonfall?.snapshot?.boards[0]?.pilots[0]?.active?.x ?? null),
      )
      .not.toBe(before);
  });

  test('shares the wide co-op well with a CPU', async ({ page }) => {
    await openLocalSetup(page);
    await page.getByRole('button', { name: /^Co-op Wide A double-width/ }).click();
    await page.getByRole('button', { name: 'P2 CPU Ace' }).click();
    await page.getByRole('button', { name: /^Start$/ }).click();
    await waitForPiece(page);

    await expect.poll(async () => placed(await seats(page), 'p2'), { timeout: 20_000 })
      .toBeGreaterThan(3);

    expect(await page.evaluate(() => window.__neonfall?.snapshot?.boards[0]?.dimensions.width)).toBe(
      20,
    );
    expect(await seats(page)).toHaveLength(2);
  });

  for (const mode of ['versus', 'coop', 'coopWide', 'teamWar'] as const) {
    test(`plays ${mode} without human seats`, { tag: '@real-countdown' }, async ({ page }) => {
      await openLocalSetup(page);
      const playerCount = mode === 'versus' ? 2 : 4;
      const playerIds = Array.from({ length: playerCount }, (_, seat) => `p${seat + 1}`);
      await page.getByRole('button', { name: String(playerCount), exact: true }).click();
      if (mode === 'coop') {
        await page.getByRole('button', { name: /^Co-op One standard board/ }).click();
      } else if (mode === 'coopWide') {
        await page.getByRole('button', { name: /^Co-op Wide A double-width/ }).click();
      } else if (mode === 'teamWar') {
        await page.getByRole('button', { name: /^Team War 2v2/ }).click();
      }
      for (let seat = playerCount; seat > 0; seat--) {
        await page.getByRole('button', { name: `P${seat} CPU Hard` }).click();
      }
      await page.getByRole('button', { name: /^Start$/ }).click();
      await waitForPiece(page);

      await expect.poll(async () => {
        const list = await seats(page);
        return playerIds.every((playerId) => placed(list, playerId) > 3);
      }, { timeout: 20_000 }).toBe(true);

      expect(await seats(page)).toHaveLength(playerCount);
      expect(await page.evaluate(() => window.__neonfall?.snapshot?.boards.length)).toBe(
        mode === 'versus' || mode === 'teamWar' ? 2 : 1,
      );
      expect(await page.evaluate(() => window.__neonfall?.localPlayerId)).toBeNull();

      await page.keyboard.press('Escape');
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
      const tick = await page.evaluate(() => window.__neonfall?.snapshot?.tick ?? 0);
      await page.getByRole('button', { name: 'Resume', exact: true }).click();
      await expect(page.getByRole('status').filter({ hasText: /^Play begins in / })).toBeVisible();
      // Restart while the count holds the board: the next CPU placement can end co-op,
      // at which point Game Over deliberately disables the keyboard.
      await page.keyboard.press('KeyR');
      // The hook is cleared while the next match starts, so keep polling until it reports.
      await expect
        .poll(async () =>
          page.evaluate(() => window.__neonfall?.snapshot?.tick ?? Number.MAX_SAFE_INTEGER),
        )
        .toBeLessThan(tick);

      // Check pause/resume on the fresh board, before the CPUs can fill the narrow well.
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
      const pausedSeats = await seats(page);
      await resumeMatch(page);
      await expect.poll(async () => placed(await seats(page), 'p1')).toBeGreaterThan(
        placed(pausedSeats, 'p1'),
      );
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await page.getByRole('button', { name: 'Quit to menu', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Local Play', exact: true })).toBeVisible();
      // Local Play reopens on the setup that was just played.
      const matchType = { versus: /^Versus(?! War)/, coop: /^Co-op One standard board/, coopWide: /^Co-op Wide A double-width/, teamWar: /^Team War 2v2/ }[mode];
      await expect(page.getByRole('button', { name: matchType })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByRole('button', { name: String(playerCount), exact: true })).toHaveAttribute('aria-pressed', 'true');
      for (let seat = 1; seat <= playerCount; seat++) {
        await expect(page.getByRole('button', { name: `P${seat} CPU Hard` })).toHaveAttribute('aria-pressed', 'true');
      }
    });
  }
});
