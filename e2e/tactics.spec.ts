import { expect } from '@playwright/test';
import { absoluteCells } from '@neonfall/core/engine/board';
import {
  applyTacticsTurn, createTacticsState, tacticsBlowPreview, tacticsCurrentPlayer, tacticsPlacements, TACTICS_SPEED_BONUS,
  type TacticsPlacement, type TacticsTurn,
} from '@neonfall/core/engine/tactics';
import { test } from './fixtures';
import { openApp, pressSystemBack, startLocalTactics, tacticsBoardDigest, tacticsStatus } from './harness';

test.describe('local Tactics', () => {
  for (const players of [2, 5, 6]) test(`${players}-player pass-the-phone game steers, hands over and finishes on the statistics at 320px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/?e2e=1');
    await startLocalTactics(page, { players });

    const handoff = page.getByRole('dialog');
    const opener = handoff.getByRole('heading', { name: /^Pass to P[1-6]$/ });
    await expect(opener).toBeVisible();
    const first = (await opener.textContent())!.slice('Pass to '.length);
    const firstSeat = Number(first.slice(1)) - 1;
    const totalTurns = players === 6 ? 24 : players === 5 ? 25 : 20;
    await expect(handoff.getByRole('button', { name: 'Start turn', exact: true })).toBeFocused();
    await handoff.getByRole('button', { name: 'Start turn', exact: true }).click();
    await expect(tacticsStatus(page)).toHaveText(`${first}'s turn`);
    await expect(page.getByRole('timer')).toBeVisible();
    // Every hold stays in seat order; only the current player's is lit and pressable.
    const holds = page.getByRole('list', { name: 'Holds', exact: true }).getByRole('listitem');
    await expect(holds).toHaveCount(players);
    for (let seat = 0; seat < players; seat++) {
      await expect(holds.nth(seat)).toHaveAccessibleName(new RegExp(`^P${seat + 1} holds [IJLOSTZ]$`));
      await expect(holds.nth(seat)).toHaveAttribute('data-tactics-hold', String(seat));
    }
    await expect(page.locator('[data-tactics-hold][aria-current="step"]')).toHaveAttribute('data-tactics-hold', String(firstSeat));
    await expect(holds.nth(firstSeat).getByRole('button', { name: /^Hold: / })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Hold: / })).toHaveCount(1);
    const sideOrder = await page.evaluate(() => {
      const action = document.querySelector('[data-tactics-action]')!.getBoundingClientRect().top;
      const list = document.querySelector('[data-tactics-hold]')!.getBoundingClientRect().top;
      return list > action;
    });
    expect(sideOrder).toBe(true);

    // The spawned draft is painted, and each accepted step repaints it.
    await expect.poll(async () => (await tacticsBoardDigest(page)).bright).toBeGreaterThan(100);
    const spawned = await tacticsBoardDigest(page);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(spawned.hash);
    if (players === 2) {
      // A held key keeps sliding with the shared auto shift settings; the browser sends no key repeats here.
      const left = (await tacticsBoardDigest(page)).hash;
      const step = async (key: string, expected?: number) => {
        const before = (await tacticsBoardDigest(page)).hash;
        await page.keyboard.press(key);
        if (expected === undefined) await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(before);
        else await expect.poll(async () => (await tacticsBoardDigest(page)).hash).toBe(expected);
        return (await tacticsBoardDigest(page)).hash;
      };
      await step('ArrowRight', spawned.hash);
      const oneRight = await step('ArrowRight');
      await step('ArrowLeft', spawned.hash);
      await step('ArrowLeft', left);
      // Without repeats a held key stops one column right of where it started.
      await page.keyboard.down('ArrowRight');
      await expect.poll(async () => [left, spawned.hash, oneRight].includes((await tacticsBoardDigest(page)).hash)).toBe(false);
      await page.keyboard.up('ArrowRight');
    }
    const fit = await page.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      menu: [...document.querySelectorAll('button')].find((button) => button.textContent === 'Menu')!.getBoundingClientRect(),
      board: document.querySelector('[data-tactics-board]')!.getBoundingClientRect(),
    }));
    expect(fit.width).toBeLessThanOrEqual(320);
    expect(fit.menu.height).toBeGreaterThanOrEqual(44);
    expect(fit.menu.width).toBe(76);
    expect(fit.board.width).toBeGreaterThan(100);
    await page.screenshot({ path: testInfo.outputPath('tactics-local-320.png') });

    // Either of the first two market pieces is playable; the third is only a preview.
    const market = page.getByRole('button', { name: /^Market piece / });
    const upcoming = page.getByRole('list', { name: 'Next pieces', exact: true }).getByRole('listitem');
    await expect(market).toHaveCount(2);
    await expect(upcoming).toHaveCount(1);
    await expect(market.first()).toHaveAttribute('aria-pressed', 'true');
    const front = await tacticsBoardDigest(page);
    const [frontType, secondType] = await market.evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')!.slice(-1)));
    await page.keyboard.press('Digit2');
    await expect(market.nth(1)).toHaveAttribute('aria-pressed', 'true');
    // A new bag can deal the same shape twice in a row, which paints identically.
    if (frontType !== secondType) await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(front.hash);
    await page.keyboard.press('Digit1');
    await expect(market.first()).toHaveAttribute('aria-pressed', 'true');

    // Once the whole piece is below the danger line, Hold and the market are locked.
    const hold = page.getByRole('button', { name: /^Hold: / });
    await expect(hold).toBeEnabled();
    for (let step = 0; step < 12 && await hold.isEnabled(); step++) await page.keyboard.press('ArrowDown');
    await expect(hold).toBeDisabled();
    await expect(market.first()).toBeDisabled();
    const lowered = await tacticsBoardDigest(page);
    const heldName = (await hold.getAttribute('aria-label'))!;
    await page.keyboard.press('Digit2');
    await page.keyboard.press('KeyC');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(lowered.hash);
    await expect(hold).toHaveAccessibleName(heldName);
    await expect(market.first()).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Space');

    for (let turn = 1; turn < totalTurns; turn++) {
      const next = `P${(firstSeat + turn) % players + 1}`;
      await expect(handoff.getByRole('heading', { name: `Pass to ${next}`, exact: true })).toBeVisible();
      await handoff.getByRole('button', { name: 'Start turn', exact: true }).click();
      await expect(tacticsStatus(page)).toContainText(`${next}'s turn`);
      if (turn === 1) {
        // The highlight moves to the next seat; the list itself keeps its order.
        await expect(page.locator('[data-tactics-hold][aria-current="step"]')).toHaveAttribute('data-tactics-hold', String((firstSeat + 1) % players));
        await expect(holds.first()).toHaveAttribute('data-tactics-hold', '0');
        // Burn repaints the ghost with a flame outline, and dropping it makes the piece vanish.
        const action = page.locator('[data-tactics-action]');
        await expect(action).toHaveAttribute('data-tactics-action', 'build');
        const building = await tacticsBoardDigest(page);
        await page.keyboard.press('KeyB');
        await page.keyboard.press('KeyB');
        await expect(action).toHaveAttribute('data-tactics-action', 'burn');
        await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(building.hash);
        await page.screenshot({ path: testInfo.outputPath('tactics-burn-320.png') });
        await page.keyboard.press('Space');
        await expect(tacticsStatus(page)).toContainText(`${next} burned`);
        // The burn plays out on the board, repainting on its own, before the next hand-over.
        await expect(handoff).toBeHidden();
        const flame = await tacticsBoardDigest(page);
        await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(flame.hash);
        await page.screenshot({ path: testInfo.outputPath('tactics-burn-animation-320.png') });
        continue;
      }
      if (turn === 2) {
        // One press selects Blow, which repaints the ghost with its own outline.
        const action = page.locator('[data-tactics-action]');
        const building = await tacticsBoardDigest(page);
        await page.keyboard.press('KeyB');
        await expect(action).toHaveAttribute('data-tactics-action', 'blow');
        await expect(action).toHaveAccessibleName(/^Action: Blow\./);
        await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(building.hash);
        await page.screenshot({ path: testInfo.outputPath('tactics-blow-320.png') });
        await page.keyboard.press('Space');
        continue;
      }
      await page.keyboard.press('Space');
    }

    const results = page.getByRole('dialog');
    await expect(results.getByRole('heading', { name: 'Final scores', exact: true })).toBeVisible();
    const stats = page.getByRole('region', { name: 'Player statistics', exact: true });
    await expect(stats).toBeFocused();
    await expect(stats).toContainText('Danger line');
    await expect(stats).toContainText('Blows');
    await expect(stats).toContainText('Blocks burned');
    await expect(results.getByRole('listitem')).toHaveCount(players);
    await page.screenshot({ path: testInfo.outputPath('tactics-results-320.png') });

    await results.getByRole('button', { name: 'See the board', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // The last turn's points leave the chips shortly after it lands; compare the totals alone.
    await expect(page.locator('[data-tactics-landed]')).toHaveCount(0);
    const finalScores = (await page.getByRole('list', { name: 'Scores', exact: true }).textContent())!;
    await page.getByRole('button', { name: 'Results', exact: true }).click();
    await expect(stats).toBeFocused();

    // Playback rebuilds the finished game from its turn log, turn by turn.
    await results.getByRole('button', { name: 'Replay', exact: true }).click();
    const controls = page.getByRole('group', { name: 'Replay controls', exact: true });
    const position = page.getByRole('slider', { name: 'Replay position', exact: true });
    await expect(controls).toBeVisible();
    await expect(position).toHaveAttribute('max', String(totalTurns));
    await expect.poll(async () => Number(await position.inputValue())).toBeGreaterThan(0);
    await controls.getByRole('button', { name: 'Pause replay', exact: true }).click();
    await expect(controls.getByRole('button', { name: 'Resume replay', exact: true })).toBeVisible();
    await position.focus();
    await page.keyboard.press('Home');
    await expect(controls).toContainText('Start of the game');
    await page.keyboard.press('ArrowRight');
    await expect(position).toHaveValue('1');
    const earlier = await tacticsBoardDigest(page);
    await controls.getByRole('button', { name: 'Next turn', exact: true }).click();
    await expect(position).toHaveValue('2');
    await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(earlier.hash);
    await controls.getByRole('button', { name: 'Previous turn', exact: true }).click();
    await expect(position).toHaveValue('1');
    await position.focus();
    await page.keyboard.press('End');
    await expect(position).toHaveValue(String(totalTurns));
    await expect(controls).toContainText(`Turn ${totalTurns} of ${totalTurns}`);
    await expect(page.getByRole('list', { name: 'Scores', exact: true })).toHaveText(finalScores);
    const fitsPlayback = await page.evaluate(() => [...document.querySelectorAll('[aria-label="Replay controls"] button, [aria-label="Replay controls"] input')]
      .every((element) => {
        const bounds = element.getBoundingClientRect();
        return bounds.height >= 44 && bounds.left >= 0 && bounds.right <= innerWidth;
      }));
    expect(fitsPlayback).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('tactics-playback-320.png') });
    // Escape leaves playback even from the focused slider; the online case covers the Results button.
    await expect(position).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(controls).toHaveCount(0);
    await expect(stats).toBeFocused();

    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Local Play', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Tactics One shared well/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Resume saved game', exact: true })).toHaveCount(0);
  });

  for (const size of [{ width: 320, height: 640 }, { width: 1280, height: 800 }]) test(`a blow previews and shoves the touching blocks at ${size.width}px`, async ({ page }, testInfo) => {
    // A saved game whose two opening pieces sit against each wall, so the third can land between and touch one.
    const config = { seed: 2024, players: 2, piecesPerPlayer: 5, firstPlayer: 0 };
    let state = createTacticsState(config);
    const turns: TacticsTurn[] = [];
    const sideways = (placement: TacticsPlacement) => placement.path.every((step) => step === 'left' || step === 'right');
    const cellsOf = (placement: TacticsPlacement) =>
      absoluteCells(placement.piece.type, placement.piece.rotation, placement.piece.x, placement.piece.y);
    for (const wall of ['left', 'right'] as const) {
      const placement = tacticsPlacements(state.grid, state.market[0]!).filter(sideways).find((option) =>
        cellsOf(option).some(({ x }) => (wall === 'left' ? x === 0 : x === state.grid.dimensions.width - 1)))!;
      const turn = { turn: state.turn, pick: 0, fromHold: false, path: placement.path };
      const result = applyTacticsTurn(state, turn);
      if (!result.ok) throw new Error(result.reason);
      turns.push(turn);
      state = result.state;
    }
    const preview = (placement: TacticsPlacement) =>
      tacticsBlowPreview(state.grid, { piece: placement.piece.type, cells: cellsOf(placement), player: tacticsCurrentPlayer(state) });
    const moves = (placement: TacticsPlacement) => preview(placement).left.length + preview(placement).right.length;
    const aimed = tacticsPlacements(state.grid, state.market[0]!).filter(sideways)
      .sort((a, b) => moves(b) - moves(a) || a.path.length - b.path.length)[0]!;
    expect(moves(aimed)).toBeGreaterThan(0);
    const blown = applyTacticsTurn(state, { turn: state.turn, pick: 0, fromHold: false, path: aimed.path, blow: true });
    if (!blown.ok) throw new Error(blown.reason);

    await page.setViewportSize(size);
    await page.addInitScript((saved) => {
      if (!localStorage.getItem('neonfall.tactics.local')) localStorage.setItem('neonfall.tactics.local', saved);
    }, JSON.stringify({ config, bots: [null, null], turns }));
    await page.goto('/?e2e=1');
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Local/ }).click();
    await page.getByRole('button', { name: /^Tactics One shared well/ }).click();
    await page.getByRole('button', { name: 'Resume saved game', exact: true }).click();
    const handoff = page.getByRole('dialog');
    await handoff.getByRole('button', { name: 'Start turn', exact: true }).click();
    await expect(tacticsStatus(page)).toContainText("P1's turn");

    for (const step of aimed.path) await page.keyboard.press(step === 'left' ? 'ArrowLeft' : 'ArrowRight');
    await expect.poll(async () => (await tacticsBoardDigest(page)).bright).toBeGreaterThan(100);
    const building = await tacticsBoardDigest(page);
    const action = page.locator('[data-tactics-action]');
    await page.keyboard.press('KeyB');
    await expect(action).toHaveAttribute('data-tactics-action', 'blow');
    // The cyan outline and the side arrows repaint the board.
    await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(building.hash);
    const blowColour = await page.locator('[data-tactics-board]').evaluate((canvas) => {
      const surface = canvas as HTMLCanvasElement;
      const pixels = surface.getContext('2d')!.getImageData(0, 0, surface.width, surface.height).data;
      let cyan = 0;
      for (let offset = 0; offset < pixels.length; offset += 4) {
        if (pixels[offset]! < 130 && pixels[offset + 1]! > 200 && pixels[offset + 2]! > 230) cyan++;
      }
      return cyan;
    });
    expect(blowColour).toBeGreaterThan(20);
    await page.screenshot({ path: testInfo.outputPath(`tactics-blow-preview-${size.width}.png`) });

    await page.keyboard.press('Space');
    await expect(tacticsStatus(page)).toContainText(`P1 blew ${blown.outcome.pushed} block`);
    await page.screenshot({ path: testInfo.outputPath(`tactics-blow-animation-${size.width}.png`) });
    await expect(handoff.getByRole('heading', { name: 'Pass to P2', exact: true })).toBeVisible();
  });

  test('Advanced hides the points and blow previews, then shows each player\'s points once the piece locks at 320px', async ({ page }, testInfo) => {
    // The same saved blow position as above, played once in standard play and once in Advanced.
    const config = { seed: 2024, players: 2, piecesPerPlayer: 5, firstPlayer: 0 };
    let state = createTacticsState(config);
    const turns: TacticsTurn[] = [];
    const sideways = (placement: TacticsPlacement) => placement.path.every((step) => step === 'left' || step === 'right');
    const cellsOf = (placement: TacticsPlacement) =>
      absoluteCells(placement.piece.type, placement.piece.rotation, placement.piece.x, placement.piece.y);
    for (const wall of ['left', 'right'] as const) {
      const placement = tacticsPlacements(state.grid, state.market[0]!).filter(sideways).find((option) =>
        cellsOf(option).some(({ x }) => (wall === 'left' ? x === 0 : x === state.grid.dimensions.width - 1)))!;
      const turn = { turn: state.turn, pick: 0, fromHold: false, path: placement.path };
      const result = applyTacticsTurn(state, turn);
      if (!result.ok) throw new Error(result.reason);
      turns.push(turn);
      state = result.state;
    }
    const preview = (placement: TacticsPlacement) =>
      tacticsBlowPreview(state.grid, { piece: placement.piece.type, cells: cellsOf(placement), player: tacticsCurrentPlayer(state) });
    const moves = (placement: TacticsPlacement) => preview(placement).left.length + preview(placement).right.length;
    const aimed = tacticsPlacements(state.grid, state.market[0]!).filter(sideways)
      .sort((a, b) => moves(b) - moves(a) || a.path.length - b.path.length)[0]!;
    const blown = applyTacticsTurn(state, { turn: state.turn, pick: 0, fromHold: false, path: aimed.path, blow: true });
    if (!blown.ok) throw new Error(blown.reason);
    // A quick timed drop also earns the speed bonus, which the landed points include.
    const landed = blown.outcome.awards.map((points, seat) => points + (seat === 0 ? TACTICS_SPEED_BONUS : 0));

    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/?e2e=1');
    const cyanPixels = () => page.locator('[data-tactics-board]').evaluate((canvas) => {
      const surface = canvas as HTMLCanvasElement;
      const pixels = surface.getContext('2d')!.getImageData(0, 0, surface.width, surface.height).data;
      let cyan = 0;
      for (let offset = 0; offset < pixels.length; offset += 4) {
        if (pixels[offset]! < 130 && pixels[offset + 1]! > 200 && pixels[offset + 2]! > 230) cyan++;
      }
      return cyan;
    });
    const counts: Record<'standard' | 'advanced', number> = { standard: 0, advanced: 0 };
    const yellowPixels = () => page.locator('[data-tactics-board]').evaluate((canvas) => {
      const surface = canvas as HTMLCanvasElement;
      const pixels = surface.getContext('2d')!.getImageData(0, 0, surface.width, surface.height).data;
      let yellow = 0;
      // Close to the fall arrow's own colour, so the orange blocks' highlights do not count.
      for (let offset = 0; offset < pixels.length; offset += 4) {
        if (Math.abs(pixels[offset]! - 255) < 20 && Math.abs(pixels[offset + 1]! - 233) < 20 && Math.abs(pixels[offset + 2]! - 75) < 35) yellow++;
      }
      return yellow;
    });
    for (const mode of ['standard', 'advanced'] as const) {
      await page.evaluate((saved) => localStorage.setItem('neonfall.tactics.local', saved),
        JSON.stringify({ config, bots: [null, null], turns, ...(mode === 'advanced' ? { advanced: true } : {}) }));
      await page.goto('/?e2e=1');
      await page.getByRole('button', { name: /Multiplayer/ }).click();
      await page.getByRole('button', { name: /^Local/ }).click();
      await page.getByRole('button', { name: /^Tactics One shared well/ }).click();
      // The setup offers the choice for new games; the saved game keeps its own.
      const previews = page.locator('[data-tactics-previews]');
      await expect(previews.getByRole('button')).toHaveCount(2);
      for (const option of await previews.getByRole('button').all()) {
        expect((await option.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      await expect(previews.locator('[data-tactics-advanced="false"]')).toHaveAttribute('aria-pressed', 'true');
      if (mode === 'advanced') {
        await previews.locator('[data-tactics-advanced="true"]').click();
        await expect(previews.locator('[data-tactics-advanced="true"]')).toHaveAttribute('aria-pressed', 'true');
        await page.screenshot({ path: testInfo.outputPath('tactics-setup-advanced-320.png'), fullPage: true });
      }
      await page.getByRole('button', { name: 'Resume saved game', exact: true }).click();
      const handoff = page.getByRole('dialog');
      await handoff.getByRole('button', { name: 'Start turn', exact: true }).click();
      await expect(tacticsStatus(page)).toContainText("P1's turn");

      for (const step of aimed.path) await page.keyboard.press(step === 'left' ? 'ArrowLeft' : 'ArrowRight');
      await expect.poll(async () => (await tacticsBoardDigest(page)).bright).toBeGreaterThan(100);
      const building = await tacticsBoardDigest(page);
      await page.keyboard.press('KeyB');
      await expect(page.locator('[data-tactics-action]')).toHaveAttribute('data-tactics-action', 'blow');
      await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(building.hash);
      // Advanced keeps the dashed cyan ghost but draws no push arrows or knock-out crosses.
      await expect.poll(cyanPixels).toBeGreaterThan(20);
      counts[mode] = await cyanPixels();
      if (mode === 'advanced') await expect(page.locator('[data-tactics-delta]')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`tactics-${mode}-blow-320.png`) });

      await page.keyboard.press('Space');
      await expect(tacticsStatus(page)).toContainText(`P1 blew ${blown.outcome.pushed} block`);
      // Once dropped, every moving block carries its arrow while the physics plays out, in Advanced too:
      // the block the blow leaves without support shows a yellow fall arrow until the board settles.
      let physics = 0;
      for (let sample = 0; sample < 12; sample++) physics = Math.max(physics, await yellowPixels());
      await page.screenshot({ path: testInfo.outputPath(`tactics-${mode}-physics-320.png`) });
      // Once the piece locks, every game shows what the turn gave each player.
      for (const [seat, points] of landed.entries()) {
        const chip = page.getByRole('list', { name: 'Scores' }).getByRole('listitem').nth(seat).locator('[data-tactics-landed]');
        if (points === 0) await expect(chip).toHaveCount(0);
        else await expect(chip).toHaveAttribute('data-tactics-landed', String(points));
      }
      await expect(page.locator('[data-tactics-delta]')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`tactics-${mode}-landed-320.png`) });
      await expect(handoff.getByRole('heading', { name: 'Pass to P2', exact: true })).toBeVisible();
      expect(physics).toBeGreaterThan(await yellowPixels() + 10);
      await handoff.getByRole('button', { name: 'Start turn', exact: true }).click();
      await expect(tacticsStatus(page)).toContainText("P2's turn");
      if (mode === 'advanced') {
        await expect(page.locator('[data-tactics-landed]')).toHaveCount(0);
        await page.keyboard.press('ArrowLeft');
        await expect(page.locator('[data-tactics-delta]')).toHaveCount(0);
      }
    }
    expect(counts.advanced).toBeLessThan(counts.standard);
  });

  test('an I rotated at spawn is drawn whole above the well on a short iPad landscape', async ({ page }, testInfo) => {
    // A vertical I from the spawn box reaches one hidden row above the well's top.
    let seed = 1;
    while (createTacticsState({ seed, players: 2, piecesPerPlayer: 5, firstPlayer: 0 }).market[0] !== 'I') seed++;
    const config = { seed, players: 2, piecesPerPlayer: 5, firstPlayer: 0 };
    await page.setViewportSize({ width: 1180, height: 820 });
    await page.addInitScript((saved) => {
      if (!localStorage.getItem('neonfall.tactics.local')) localStorage.setItem('neonfall.tactics.local', saved);
    }, JSON.stringify({ config, bots: [null, null], turns: [] }));
    await page.goto('/?e2e=1');
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Local/ }).click();
    await page.getByRole('button', { name: /^Tactics One shared well/ }).click();
    await page.getByRole('button', { name: 'Resume saved game', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Start turn', exact: true }).click();
    await expect(tacticsStatus(page)).toContainText("P1's turn");

    const board = page.locator('[data-tactics-board]');
    // The extent of opaque bright cyan block fill: faint glow, the ghost's outline and the white numbers stay out.
    const extent = () => board.evaluate((canvas) => {
      const surface = canvas as HTMLCanvasElement;
      const pixels = surface.getContext('2d')!.getImageData(0, 0, surface.width, surface.height).data;
      let [left, right, top, bottom] = [Infinity, -1, Infinity, -1];
      for (let offset = 0; offset < pixels.length; offset += 4) {
        if (pixels[offset + 3]! < 240 || pixels[offset]! >= 120 || pixels[offset + 1]! <= 210 || pixels[offset + 2]! <= 210) continue;
        const x = (offset / 4) % surface.width;
        const y = Math.floor(offset / 4 / surface.width);
        [left, right, top, bottom] = [Math.min(left, x), Math.max(right, x), Math.min(top, y), Math.max(bottom, y)];
      }
      return { width: right - left + 1, height: bottom - top + 1 };
    });
    await expect.poll(async () => (await extent()).width).toBeGreaterThan(100);
    const flat = await extent();
    const before = await tacticsBoardDigest(page);
    await page.keyboard.press('ArrowUp');
    await expect.poll(async () => (await tacticsBoardDigest(page)).hash).not.toBe(before.hash);
    const standing = await extent();
    expect(standing.height / flat.width).toBeGreaterThan(0.9);
    expect(standing.width / flat.height).toBeLessThan(1.1);
    await page.screenshot({ path: testInfo.outputPath('tactics-i-rotated-1180.png') });
  });

  test('turn clock auto-drops, a CPU replies, and the game resumes after a reload', async ({ page }) => {
    // An odd draw makes the CPU (seat two) open, proving P1 is not always first.
    await page.addInitScript(() => {
      const original = crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues = ((array: ArrayBufferView | null) => {
        if (array instanceof Uint32Array && array.length === 1) {
          array[0] = 1;
          return array;
        }
        return original(array as Uint8Array<ArrayBuffer>);
      }) as typeof crypto.getRandomValues;
    });
    await openApp(page);
    await startLocalTactics(page, { cpu: true });
    // One human means nobody to hand the phone to.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // The CPU's opening drop stays in the status once the turn reaches P1.
    await expect(tacticsStatus(page)).toHaveText("CPU 2 +1 speed bonus. P1's turn");
    await expect(page.getByText('Turns left', { exact: true }).locator('xpath=following-sibling::*[1]')).toHaveText('10');
    const scores = page.getByRole('list', { name: 'Scores', exact: true });
    await expect(scores.getByRole('listitem').first()).toContainText('0');

    await page.clock.fastForward(61_000);
    // Forty seconds past the free time costs eight points, then the CPU takes its turn.
    await expect(scores.getByRole('listitem').first()).toContainText('-8');
    await expect(tacticsStatus(page)).toContainText("P1's turn");
    await expect(page.getByText('Turns left', { exact: true }).locator('xpath=following-sibling::*[1]')).toHaveText('9');

    await page.reload();
    await page.getByRole('button', { name: /Multiplayer/ }).click();
    await page.getByRole('button', { name: /^Local/ }).click();
    await page.getByRole('button', { name: /^Tactics One shared well/ }).click();
    await page.getByRole('button', { name: 'Resume saved game', exact: true }).click();
    await expect(scores.getByRole('listitem').first()).toContainText('-8');
    await expect(tacticsStatus(page)).toHaveText("P1's turn");

    await page.keyboard.press('Escape');
    // The shared pause card, with the same music and sound switches as the real-time game.
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
    await expect(page.getByText('Your game is saved on this device.', { exact: true })).toBeVisible();
    await expect(page.getByRole('switch', { name: 'Music', exact: true })).toBeVisible();
    const sound = page.getByRole('switch', { name: 'Sound effects', exact: true });
    await expect(sound).toBeChecked();
    await sound.click();
    await expect(sound).not.toBeChecked();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).settings.sound)).toBe(false);
    await page.getByRole('button', { name: 'Quit to menu', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Local Play', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Resume saved game', exact: true })).toBeVisible();
  });

  test('the browser Back button pauses from the hand-over and the turn, then returns to each', async ({ page }) => {
    await openApp(page);
    await startLocalTactics(page);
    const handoff = page.getByRole('heading', { name: /^Pass to P[12]$/ });
    const paused = page.getByRole('heading', { name: 'Paused', exact: true });
    await expect(handoff).toBeVisible();
    await pressSystemBack(page);
    await expect(paused).toBeVisible();
    await pressSystemBack(page);
    await expect(paused).toHaveCount(0);
    await expect(handoff).toBeVisible();

    await page.getByRole('button', { name: 'Start turn', exact: true }).click();
    await expect(tacticsStatus(page)).toHaveText(/^P[12]'s turn$/);
    await pressSystemBack(page);
    await expect(paused).toBeVisible();
    await pressSystemBack(page);
    await expect(paused).toHaveCount(0);
    await expect(tacticsStatus(page)).toHaveText(/^P[12]'s turn$/);
    await expect(page.locator('body')).not.toHaveAttribute('data-gamepad', 'true');
  });
});
