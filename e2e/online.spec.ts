import { expect, type JSHandle, type Page } from '@playwright/test';
import { test } from './fixtures';
import { pieceCells } from '../packages/core/src/engine/pieces';
import { DEFAULT_ARR_TICKS, DEFAULT_DAS_TICKS } from '@neonfall/core/engine/timing';
import { NETWORK_PROTOCOL_VERSION, type ClientMessage, type LeaderboardPage, type PublicRoomSummary, type ServerMessage } from '@neonfall/core/net';
import { anonTagFor, BACKEND_URL, climbToMainMenu, dropPiece, enableOnline, expectArchitectWells, expectCanvasPixels, expectGameplayHeader, expectLobbyFeedbackChoices, expectMenuBack, finishLocalPlayer, finishMatch, guestTag, hostRoom as host, joinRoom as join, LOBBY_FEEDBACK_PHRASES, match, observeMusic, openApp, openOnlineRoomSetup as openOnline, openSettingsSection, leaveSettings, playingMusic, playingTracks, pressSystemBack, readMatch, readyPlayer, setGuestGamerTag, startRoom, streakGlow, tacticsBoardDigest, Touch, waitForPiece } from './harness';
import { accountHeaders, signIn } from './authHarness';
import type * as CanvasModule from '../packages/web/src/render/canvas2d/Canvas2DRenderer';
import type * as EffectsModule from '../packages/web/src/render/canvas2d/effects';
import type { ChillStats } from '../packages/web/src/app/chill/chillStats';
import { observeClientFrames, observeServerFrames } from './harness';

async function closeOnlineParticipants(pages: Page[]): Promise<void> {
  const contexts = [...new Set(pages.map((participant) => participant.context()))];
  const failures: unknown[] = [];
  try {
    const results = await test.step('Close online participant pages', () =>
      Promise.allSettled(pages.map((participant) => participant.close())));
    for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
  } finally {
    const results = await test.step('Close online participant contexts', () =>
      Promise.allSettled(contexts.map((context) => context.close())));
    for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Failed to close online participants.');
}

test('online host block geometry reaches peers and the started match', async ({ page, browser }) => {
  const guest = await browser.newPage({ serviceWorkers: 'block' });
  try {
    const code = await host(page, 'GeoHost');
    const hostBlocks = page.getByRole('group', { name: 'Blocks', exact: true });
    await hostBlocks.getByRole('button', { name: 'Projected 3D', exact: true }).click();
    await expect(hostBlocks.getByRole('button', { name: 'Projected 3D', exact: true })).toHaveAttribute('aria-pressed', 'true');
    // Configured CPUs are supported in projected rooms; they play planar orientations only.
    await expect(page.getByRole('button', { name: 'Add Easy bot', exact: true })).toBeEnabled();

    await join(guest, 'GeoGuest', code);
    const guestBlocks = guest.getByRole('group', { name: 'Blocks', exact: true });
    await expect(guestBlocks.getByRole('button', { name: 'Projected 3D', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(guestBlocks.getByRole('button', { name: 'Projected 3D', exact: true })).toBeDisabled();

    await startRoom(page, [guest]);
    await Promise.all([waitForPiece(page), waitForPiece(guest)]);
    expect((await match(page)).blockGeometry).toBe('projected3d');
    expect((await match(guest)).blockGeometry).toBe('projected3d');
  } finally {
    await guest.close();
  }
});

test('six-player online room preserves human P6 input through reconnect and rematch', { tag: '@real-countdown' }, async ({ page, browser }, testInfo) => {
  const sixth = await (await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 700 } })).newPage();
  const watcher = await (await browser.newContext({ serviceWorkers: 'block', viewport: { width: 320, height: 700 } })).newPage();
  let joined = 0;
  let terminalFrame: Extract<ServerMessage, { type: 'snapshot' }> | undefined;
  observeServerFrames(page, (message) => {
    if (message.type === 'snapshot' && message.snapshot.finished) terminalFrame = message;
  });
  await sixth.addInitScript(() => {
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        window.__rotationSocket = this;
      }
    };
  });
  observeServerFrames(sixth, (message) => {
    if (message.type === 'joined') joined++;
  });
  try {
    const code = await host(page, 'SixHost', true);
    await page.getByRole('button', { name: 'Co-op Wide', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Co-op Wide', exact: true })).toHaveAttribute('aria-pressed', 'true');
    for (let count = 2; count <= 5; count++) {
      await page.getByRole('button', { name: 'Add Normal bot', exact: true }).click();
      await expect(page.getByText(`Players ${count} / 6`, { exact: true })).toBeVisible();
    }
    await join(sixth, 'SixthHuman', code, true);
    await expect(page.getByText('Players 6 / 6', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Team War 2v2', exact: true })).toBeDisabled();
    await expect(page.getByRole('group', { name: 'Add bot', exact: true })).toHaveCount(0);
    await join(watcher, 'SixWatcher', code, true);
    await expect(watcher.getByText('Watching 1 / 5', { exact: true })).toBeVisible();
    await startRoom(page, [sixth]);
    await waitForPiece(sixth);
    expect((await readMatch(sixth, 'p6'))!.localPlayerId).toBe('p6');
    const round = (await readMatch(sixth, 'p6'))!.matchId;
    await dropPiece(sixth, { playerId: 'p6', key: 'Space' });
    await expect.poll(async () => (await readMatch(page, 'p6'))!.piecesPlaced).toBe(1);
    const previousJoins = joined;
    await sixth.evaluate(() => window.__rotationSocket!.close());
    await expect.poll(() => joined).toBe(previousJoins + 1);
    await waitForPiece(sixth);
    expect((await readMatch(sixth, 'p6'))!.matchId).toBe(round);
    expect((await readMatch(sixth, 'p6'))!.localPlayerId).toBe('p6');
    await dropPiece(sixth, { playerId: 'p6', key: 'Space' });
    await expect.poll(async () => (await readMatch(page, 'p6'))!.piecesPlaced).toBe(2);
    for (const client of [page, sixth, watcher]) {
      await expectGameplayHeader(client);
      await expectCanvasPixels(client);
    }
    expect((await readMatch(watcher))!.localPlayerId).toBeNull();
    await sixth.screenshot({ path: testInfo.outputPath('six-online-p6.png') });
    await finishMatch(page);
    await expect.poll(() => terminalFrame?.snapshot.finished).toBe(true);
    const expectedSnapshot = { ...terminalFrame!.snapshot,
      boards: terminalFrame!.snapshot.boards.map((board) => ({ ...board, cells: Array.from(board.cells) })),
    };
    for (const client of [page, sixth, watcher]) {
      await expect.poll(() => client.evaluate(() => {
        const snapshot = window.__neonfall?.snapshot;
        return snapshot ? { ...snapshot, boards: snapshot.boards.map((board) => ({
          ...board, cells: Array.from(board.cells),
        })) } : null;
      })).toEqual(expectedSnapshot);
    }
    await page.getByRole('button', { name: 'Back to lobby', exact: true }).click();
    await expect(page.getByText('Players 6 / 6', { exact: true })).toBeVisible();
    await startRoom(page, [sixth]);
    await waitForPiece(sixth);
    expect((await readMatch(sixth, 'p6'))!.matchId).not.toBe(round);
    expect((await readMatch(sixth, 'p6'))!.localPlayerId).toBe('p6');
    await dropPiece(sixth, { playerId: 'p6', key: 'Space' });
  } finally {
    await closeOnlineParticipants([sixth, watcher]);
  }
});

test('online Ace clears remain immediate on player and watcher clients', { tag: '@real-countdown' }, async ({ page, browser }) => {
  const watcher = await browser.newPage({ serviceWorkers: 'block' });
  const observe = (client: Page) => {
    const frames = new Map<number, Extract<ServerMessage, { type: 'snapshot' }>>();
    observeServerFrames(client, (message) => {
      if (message.type !== 'snapshot') return;
      frames.set(message.snapshot.tick, message);
      if (frames.size > 128) frames.delete(frames.keys().next().value!);
    });
    return frames;
  };
  const hostFrames = observe(page);
  const watcherFrames = observe(watcher);
  try {
    const code = await host(page, 'ClearHost', true);
    await page.getByRole('button', { name: 'Versus', exact: true }).click();
    await expect(page.getByText('Players 1 / 6', { exact: true })).toBeVisible();
    for (let count = 2; count <= 4; count++) {
      await page.getByRole('button', { name: 'Add Ace bot', exact: true }).click();
      await expect(page.getByText(`Players ${count} / 6`, { exact: true })).toBeVisible();
    }
    await join(watcher, 'ClearWatch', code, true);
    await watcher.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(watcher.getByText('Watching 1 / 5', { exact: true })).toBeVisible();
    await startRoom(page, []);
    const clearFrame = () => [...hostFrames.values()].find(frame =>
      frame.events.some(board => board.events.some(event => event.kind === 'lineClear')));
    await expect.poll(clearFrame, { timeout: 15000 }).toBeDefined();
    const cleared = clearFrame()!;
    await expect.poll(() => watcherFrames.get(cleared.snapshot.tick)).toEqual(cleared);
    for (const board of cleared.snapshot.boards) {
      expect(board.clearDelay).toBe(0);
      expect(board.pendingClearRows).toEqual([]);
      expect(board.pilots[0].active).not.toBeNull();
    }
    await waitForPiece(page);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect.poll(async () => (await readMatch(watcher))?.tick ?? 0).toBeGreaterThan(cleared.snapshot.tick + 30);
    expect([...hostFrames.values()].every(frame => frame.snapshot.boards.every(board => board.clearDelay === 0))).toBe(true);
    expect(await watcher.evaluate(() => window.__neonfall!.localPlayerId)).toBeNull();
    await expectCanvasPixels(watcher);
  } finally {
    await watcher.close();
  }
});

for (const width of [390, 1440]) {
  test(`a rival Ace streak glows quietly with a name alert for players and in full for watchers at ${width}px`,
    { tag: '@real-countdown' }, async ({ page, browser }, testInfo) => {
    const quiet = () => {
      if (localStorage.getItem('neonfall.v1')) return;
      localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false, reduceMotion: 'off' } }));
    };
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(quiet);
    const watcher = await browser.newPage({ serviceWorkers: 'block', viewport: { width, height: 900 } });
    await watcher.addInitScript(quiet);
    try {
      const code = await host(page, 'HeatHost', true);
      await page.getByRole('button', { name: 'Versus', exact: true }).click();
      await page.getByRole('button', { name: 'Add Ace bot', exact: true }).click();
      await expect(page.getByText('Players 2 / 6', { exact: true })).toBeVisible();
      await join(watcher, 'HeatWatch', code, true);
      await watcher.getByRole('button', { name: 'Watch', exact: true }).click();
      await expect(watcher.getByText('Watching 1 / 5', { exact: true })).toBeVisible();
      await startRoom(page, []);
      await waitForPiece(page);

      const alert = page.locator('[data-rival-alert]');
      await expect(alert).toBeAttached({ timeout: 30_000 });
      await expect(alert).toHaveAttribute('aria-hidden', 'true');
      const rivalIndex = await page.evaluate(() => {
        const state = window.__neonfall!;
        return state.snapshot!.boards.findIndex((board) => !board.pilots.some((pilot) => pilot.playerId === state.localPlayerId));
      });
      // The rival keeps its outline glow; the full wash, embers and fireworks stay with the owned board.
      await expect.poll(async () => (await streakGlow(page))[rivalIndex]!, { timeout: 10_000 }).toBeGreaterThanOrEqual(0.35);
      await page.screenshot({ path: testInfo.outputPath(`rival-streak-player-${width}.png`) });

      await expect(watcher.locator('[data-streak-tier]').first()).toBeAttached({ timeout: 10_000 });
      await expect(watcher.locator('[data-rival-alert]')).toHaveCount(0);
      await watcher.screenshot({ path: testInfo.outputPath(`rival-streak-watcher-${width}.png`) });
    } finally {
      await watcher.close();
    }
  });
}

for (const gameMode of ['Cosmic', 'Architect'] as const) for (const [index, mode] of ['Co-op', 'Co-op Wide', 'Versus', 'Versus War', 'Versus War: Powers', 'Team War 2v2'].entries()) {
  // Team War drives four pages at once, so it needs the low-contention serial lane.
  test(`${gameMode} online ${mode} shares authoritative state, reconnects and rematches`,
    { tag: mode === 'Team War 2v2' ? ['@real-countdown', '@serial'] : ['@real-countdown'] }, async ({ page, browser }, testInfo) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: [320, 390, 1440][index % 3], height: 900 });
    const guestContext = await browser.newContext({ serviceWorkers: 'block' });
    const guest = await guestContext.newPage();
    const extraPlayers: Page[] = [];
    let watcher: Page | undefined;
    const uploads: string[] = [];
    const observe = (client: Page) => {
      const snapshots = new Map<number, Extract<ServerMessage, { type: 'snapshot' }>>();
      client.on('request', (request) => { if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/scores')) uploads.push(request.url()); });
      observeServerFrames(client, (message) => {
        if (message.type !== 'snapshot') return;
        snapshots.set(message.snapshot.tick, message);
        if (snapshots.size > 200) snapshots.delete(snapshots.keys().next().value!);
      });
      return snapshots;
    };
    const hostFrames = observe(page);
    const guestFrames = observe(guest);
    try {
      const code = await host(page, `${gameMode.slice(0, 4)}Host`, true, 'public');
      await join(guest, `${gameMode.slice(0, 4)}Guest`, code, true);
      if (mode === 'Team War 2v2') for (const name of ['Third', 'Fourth']) {
        const player = await (await browser.newContext({ serviceWorkers: 'block' })).newPage();
        extraPlayers.push(player);
        await join(player, name, code, true);
      }
      await page.getByRole('button', { name: mode, exact: true }).click();
      await expect(page.getByRole('button', { name: mode, exact: true })).toHaveAttribute('aria-pressed', 'true');
      await page.getByRole('button', { name: gameMode, exact: true }).click();
      await expect(guest.getByRole('button', { name: gameMode, exact: true })).toHaveAttribute('aria-pressed', 'true');
      if (mode === 'Team War 2v2') await page.locator('select[data-team-slot="0"]').selectOption('2');
      if (gameMode === 'Architect' && mode === 'Team War 2v2') {
        watcher = await (await browser.newContext({ serviceWorkers: 'block', viewport: { width: 320, height: 700 } })).newPage();
        observe(watcher);
        await join(watcher, 'ArchWatch', code, true);
        await expect(watcher.getByText('Watching 1 / 5', { exact: true })).toBeVisible();
      }
      const publicPage = await page.request.get(`${BACKEND_URL}/rooms/public`);
      expect(publicPage.status()).toBe(200);
      expect((await publicPage.json() as { rooms: PublicRoomSummary[] }).rooms.find((room) => room.code === code)?.gameMode).toBe(gameMode.toLowerCase());
      await startRoom(page, [guest, ...extraPlayers]);
      if (watcher) {
        await waitForPiece(watcher);
        expect((await readMatch(watcher))!.localPlayerId).toBeNull();
        await expectArchitectWells(watcher);
      }
      if (gameMode === 'Architect') {
        await expect.poll(() => hostFrames.size > 0).toBe(true);
        const opening = [...hostFrames.values()][0]!.snapshot;
        expect(new Set(opening.boards.map((board) => JSON.stringify(board.architect))).size).toBe(1);
        expect(opening.boards.every((board) => board.architect !== null)).toBe(true);
      }
      for (const client of [page, guest, ...extraPlayers]) {
        await waitForPiece(client);
        const playerId = await client.evaluate(() => window.__neonfall!.localPlayerId!);
        await dropPiece(client, { playerId, key: 'Space' });
      }
      const round = (await readMatch(page))!.matchId;
      const returnedPlayer = await guest.evaluate(() => window.__neonfall!.localPlayerId);
      if (gameMode === 'Cosmic') {
      await expect.poll(() => [...hostFrames.values()].some((frame) => frame.snapshot.boards.every((board) => board.cosmicWarning)), {
        timeout: 20000, intervals: [100, 200],
      }).toBe(true);
      const warning = [...hostFrames.values()].find((frame) => frame.snapshot.boards.every((board) => board.cosmicWarning))!;
      await expect.poll(() => guestFrames.get(warning.snapshot.tick)?.snapshot).toEqual(warning.snapshot);
      expect(new Set(warning.snapshot.boards.map((board) => JSON.stringify(board.cosmicWarning))).size).toBe(warning.snapshot.boards.length);
      await expect.poll(() => [...hostFrames.values()].some((frame) => frame.events.some((board) => board.events.some((event) => event.kind === 'cosmicImpact')))).toBe(true);
      const impact = [...hostFrames.values()].find((frame) => frame.events.some((board) => board.events.some((event) => event.kind === 'cosmicImpact')))!;
      await expect.poll(() => guestFrames.get(impact.snapshot.tick)).toEqual(impact);
      } else {
        const frame = [...hostFrames.values()].at(-1)!;
        await expect.poll(() => guestFrames.get(frame.snapshot.tick)?.snapshot).toEqual(frame.snapshot);
        await expectArchitectWells(page);
        await guest.getByRole('button', { name: 'Menu', exact: true }).click();
        await expect(guest.getByTestId('architect-details')).toHaveCount(frame.snapshot.boards.length);
        const beforeMenu = (await readMatch(guest))!.tick;
        await expect.poll(async () => (await readMatch(guest))!.tick).toBeGreaterThan(beforeMenu);
        await guest.getByRole('button', { name: 'Back to match', exact: true }).click();
      }
      await expectGameplayHeader(page);
      await expectCanvasPixels(page);
      await page.screenshot({ path: testInfo.outputPath(`${gameMode.toLowerCase()}-online-${index}.png`) });
      await openOnline(guest, `${gameMode.slice(0, 4)}Guest`, true);
      await guest.getByRole('button', { name: 'Rejoin room', exact: true }).click();
      await waitForPiece(guest);
      expect((await readMatch(guest, returnedPlayer!))!.matchId).toBe(round);
      expect((await readMatch(guest, returnedPlayer!))!.localPlayerId).toBe(returnedPlayer);
      await dropPiece(guest, { playerId: returnedPlayer!, key: 'Space' });
      const hostPlayer = await page.evaluate(() => window.__neonfall!.localPlayerId!);
      await finishLocalPlayer(page, { playerId: hostPlayer, key: 'Space' });
      await page.getByRole('button', { name: 'Back to lobby', exact: true }).click();
      await expect(page.getByRole('button', { name: gameMode, exact: true })).toHaveAttribute('aria-pressed', 'true');
      await startRoom(page, [guest, ...extraPlayers]);
      await waitForPiece(page);
      expect((await readMatch(page))!.matchId).not.toBe(round);
      expect(await page.evaluate(() => window.__neonfall!.snapshot!.gameMode)).toBe(gameMode.toLowerCase());
      if (gameMode === 'Cosmic') {
        expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards.every((board) => board.cosmicWarning === null))).toBe(true);
      }
      if (gameMode === 'Architect') {
        expect(await page.evaluate(() => window.__neonfall!.snapshot!.boards.every((board) =>
          board.architect!.completed === 0 && board.architect!.progress === 0))).toBe(true);
        await expectArchitectWells(page);
      }
      expect(uploads).toEqual([]);
    } finally {
      await closeOnlineParticipants([guest, ...extraPlayers, ...(watcher ? [watcher] : [])]);
    }
  });
}

for (const labels of [
  { language: 'fr', lobby: 'Salon', say: 'Dire', hello: 'Salut !', feedback: `Message de ${guestTag('TransHost')}`, ready: 'Prêt', start: 'Lancer le match', menu: 'Menu' },
  { language: 'ja', lobby: 'ロビー', say: 'ひとこと', hello: 'こんにちは！', feedback: `${guestTag('TransHost')}のメッセージ`, ready: '準備完了', start: '試合開始', menu: 'メニュー' },
  { language: 'ru', lobby: 'Лобби', say: 'Сказать', hello: 'Привет!', feedback: `Сообщение от ${guestTag('TransHost')}`, ready: 'Готов', start: 'Начать матч', menu: 'Меню' },
]) {
  test(`localized lobby ${labels.language} keeps membership and sends a language-neutral preset`, { tag: '@real-countdown' }, async ({ page, browser }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 900 });
    const peer = await browser.newPage({ serviceWorkers: 'block' });
    const settings = await page.context().newPage();
    const sent: ClientMessage[] = [];
    observeClientFrames(page, (message) => sent.push(message));
    try {
      const code = await host(page, 'TransHost', true);
      await join(peer, 'EngPeer', code);
      await settings.goto('/?e2e=1');
      await settings.getByRole('button', { name: 'Settings', exact: true }).click();
      await openSettingsSection(settings, 'general');
      const beforeJoins = sent.filter((message) => message.type === 'join').length;
      await settings.getByRole('combobox', { name: 'Language', exact: true }).selectOption(labels.language);
      await expect(page.locator('html')).toHaveAttribute('lang', labels.language);
      await expect(page.getByRole('heading', { name: labels.lobby, exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: code, exact: true })).toBeVisible();
      await page.bringToFront();
      await page.getByRole('button', { name: labels.say, exact: true }).click();
      const chooser = page.getByRole('dialog', { name: labels.say, exact: true });
      await expect(chooser).toBeVisible();
      expect(await chooser.getByRole('button').evaluateAll((buttons) => buttons.filter((button) => button.scrollWidth > button.clientWidth + 1).map((button) => button.textContent))).toEqual([]);
      for (const button of await chooser.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await page.screenshot({ path: testInfo.outputPath(`lobby-${labels.language}-320.png`) });
      await chooser.getByRole('button', { name: labels.hello, exact: true }).click();
      await expect(page.getByRole('status', { name: labels.feedback, exact: true })).toHaveText(`${guestTag('TransHost')}: ${labels.hello}`);
      await expect(peer.getByRole('status', { name: `${guestTag('TransHost')} feedback`, exact: true })).toHaveText(`${guestTag('TransHost')}: Hi!`);
      const messages = sent.filter((message) => message.type === 'lobbyFeedback');
      expect(messages).toEqual([{ type: 'lobbyFeedback', preset: 'hi', lobbyRevision: expect.any(Number) }]);
      expect(sent.filter((message) => message.type === 'join')).toHaveLength(beforeJoins);
      await page.getByRole('button', { name: labels.ready, exact: true }).click();
      await readyPlayer(peer);
      await page.getByRole('button', { name: labels.start, exact: true }).click();
      await waitForPiece(page);
      await waitForPiece(peer);
      await expect(page.getByRole('button', { name: labels.menu, exact: true })).toBeVisible();
      await dropPiece(page);
      await expectCanvasPixels(page);
      await page.screenshot({ path: testInfo.outputPath(`online-${labels.language}-320.png`) });
    } finally { await Promise.all([settings.close(), peer.close()]); }
  });
}

for (const width of [320, 1440]) for (const withCpu of [false, true]) {
  test(`online start requires two connected humans at ${width}px with CPU=${withCpu}`, { tag: '@real-countdown' }, async ({ page, browser }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    let peer = await browser.newPage({ serviceWorkers: 'block' });
    try {
      const code = await host(page, 'HostGuest', true, withCpu ? 'public' : 'private');
      if (withCpu) {
        await page.getByRole('button', { name: 'Add Normal bot', exact: true }).click();
        await expect(page.getByText('Players 2 / 6', { exact: true })).toBeVisible();
      }
      const start = page.getByRole('button', { name: 'Start match', exact: true });
      await readyPlayer(page);
      await expect(start).toBeDisabled();
      await expect(page.locator('canvas:not([data-backdrop])')).toHaveCount(0);

      await join(peer, 'Observer', code);
      await readyPlayer(page);
      await expect(start).toBeDisabled();
      await readyPlayer(peer);
      await expect(start).toBeEnabled();
      await peer.getByRole('button', { name: 'Not ready', exact: true }).click();
      await expect(start).toBeDisabled();
      await peer.getByRole('button', { name: 'Watch', exact: true }).click();
      await expect(peer.getByText('Watching 1 / 5', { exact: true })).toBeVisible();
      await expect(peer.getByRole('button', { name: 'Ready', exact: true })).toHaveCount(0);
      await readyPlayer(page);
      await expect(start).toBeEnabled();

      await peer.close();
      await expect(page.getByText('Watching 1 / 5', { exact: true })).toHaveCount(0);
      await readyPlayer(page);
      await expect(start).toBeDisabled();
      peer = await browser.newPage({ serviceWorkers: 'block' });
      await join(peer, 'NewWatcher', code);
      await peer.getByRole('button', { name: 'Watch', exact: true }).click();
      await expect(peer.getByText('Watching 1 / 5', { exact: true })).toBeVisible();
      await readyPlayer(page);
      await expect(start).toBeEnabled();
      await start.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`two-humans-${width}-${withCpu}.png`), fullPage: true });
      await start.click();
      await waitForPiece(page);
      await waitForPiece(peer);
      expect(await peer.evaluate(() => window.__neonfall!.localPlayerId)).toBeNull();
      expect(await page.evaluate(() => window.__neonfall!.snapshot!.matchMode)).toBe(withCpu ? 'versus' : 'solo');
      await expectCanvasPixels(page);
    } finally { await peer.close(); }
  });
}

for (const width of [320, 390, 1440]) {
  test(`lobby feedback mouse sends to players and spectators without changing readiness at ${width}px`, { tag: '@real-countdown' }, async ({ page, browser }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const guest = await browser.newPage({ serviceWorkers: 'block' });
    const watcher = await browser.newPage({ serviceWorkers: 'block' });
    // The longest gamer tags still fit beside their feedback.
    const hostName = 'Alexandria';
    const guestName = 'Christophe';
    const watcherName = 'LobbyWatch';
    const hostTag = guestTag(hostName);
    const watcherTag = guestTag(watcherName);
    const feedback: Extract<ClientMessage, { type: 'lobbyFeedback' }>[] = [];
    let revision = 0;
    observeClientFrames(page, (message) => {
      if (message.type === 'lobbyFeedback') feedback.push(message);
    });
    observeServerFrames(page, (message) => {
      if (message.type === 'joined' || message.type === 'room') revision = message.room.lobbyRevision;
    });
    try {
      const code = await host(page, hostName, true, width === 390 ? 'public' : 'private');
      await join(guest, guestName, code);
      await join(watcher, watcherName, code);
      await page.bringToFront();
      await watcher.getByRole('button', { name: 'Watch', exact: true }).click();
      await expect(watcher.getByText('Watching 1 / 5', { exact: true })).toBeVisible();
      await readyPlayer(guest);
      await readyPlayer(page);
      await expect(page.getByRole('button', { name: 'Start match', exact: true })).toBeEnabled();
      const beforeRevision = revision;
      const beforeStorage = await page.evaluate(() => localStorage.getItem('neonfall.v1'));
      const say = page.getByRole('button', { name: 'Say', exact: true });
      await page.bringToFront();
      await say.click();
      const dialog = await expectLobbyFeedbackChoices(page);
      await expect(dialog.getByRole('button', { name: 'Hi!', exact: true })).toBeFocused();
      await page.screenshot({ path: testInfo.outputPath(`lobby-feedback-chooser-${width}.png`) });
      await dialog.getByRole('button', { name: 'Last game for me', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(say).toBeFocused();
      await expect.poll(() => feedback.length).toBe(1);
      expect(feedback[0]).toEqual({ type: 'lobbyFeedback', preset: 'lastGame', lobbyRevision: beforeRevision });
      for (const member of [page, guest, watcher]) {
        await expect(member.getByRole('status', { name: `${hostTag} feedback`, exact: true })).toHaveText(`${hostTag}: Last game for me`);
      }
      await say.click();
      await page.getByRole('dialog', { name: 'Say', exact: true }).getByRole('button', { name: 'Close', exact: true }).click();
      await expect(say).toBeFocused();
      expect(feedback).toHaveLength(1);
      await watcher.bringToFront();
      await watcher.getByRole('button', { name: 'Say', exact: true }).click();
      await watcher.getByRole('dialog', { name: 'Say', exact: true }).getByRole('button', { name: 'Good luck!', exact: true }).click();
      await expect(watcher.getByRole('button', { name: 'Ready', exact: true })).toHaveCount(0);
      await page.bringToFront();
      await expect(page.getByRole('status', { name: `${watcherTag} feedback`, exact: true })).toHaveText(`${watcherTag}: Good luck!`);
      await expect(page.getByRole('status', { name: `${hostTag} feedback`, exact: true })).toHaveText(`${hostTag}: Last game for me`);
      await expect(page.getByRole('button', { name: 'Not ready', exact: true })).toBeVisible();
      await expect(guest.getByRole('button', { name: 'Not ready', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Start match', exact: true })).toBeEnabled();
      expect(revision).toBe(beforeRevision);
      expect(await page.evaluate(() => localStorage.getItem('neonfall.v1'))).toBe(beforeStorage);
      await say.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`lobby-feedback-roster-${width}.png`) });
      await startRoom(page, [guest]);
      await waitForPiece(page);
      await expect(page.getByRole('button', { name: 'Say', exact: true })).toHaveCount(0);
      await expectCanvasPixels(page);
      if (width === 1440) {
        await finishMatch(page);
        await page.getByRole('button', { name: 'Back to lobby', exact: true }).click();
        for (const member of [page, guest, watcher]) {
          await expect(member.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
          await expect(member.getByRole('status', { name: `${hostTag} feedback`, exact: true })).toBeEmpty();
          await expect(member.getByRole('status', { name: `${watcherTag} feedback`, exact: true })).toBeEmpty();
        }
      }
    } finally {
      await Promise.all([guest.close(), watcher.close()]);
    }
  });
}

test('lobby feedback keyboard reaches every phrase, blocks held Enter and restores focus after send or Escape', { tag: '@real-countdown' }, async ({ page, browser }) => {
  const peer = await browser.newPage({ serviceWorkers: 'block' });
  const sent: ClientMessage[] = [];
  observeClientFrames(page, (message) => {
    if (message.type === 'lobbyFeedback') sent.push(message);
  });
  try {
    const code = await host(page, 'KeysHost');
    await join(peer, 'KeysPeer', code);
    await page.bringToFront();
    const say = page.getByRole('button', { name: 'Say', exact: true });
    for (let step = 0; step < 40 && !await say.evaluate((element) => element === document.activeElement); step++) await page.keyboard.press('Tab');
    await expect(say).toBeFocused();
    await page.keyboard.down('Enter');
    const dialog = await expectLobbyFeedbackChoices(page);
    await expect(dialog.getByRole('button', { name: 'Hi!', exact: true })).toBeFocused();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    expect(sent).toEqual([]);
    for (const phrase of LOBBY_FEEDBACK_PHRASES) {
      const choice = dialog.getByRole('button', { name: phrase, exact: true });
      await expect(choice).toBeFocused();
      expect(await choice.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe('none');
      await page.keyboard.press('Tab');
    }
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.getByRole('button', { name: 'Nice one!', exact: true })).toBeFocused();
    await page.keyboard.press('Space');
    await expect(dialog).toHaveCount(0);
    await expect(say).toBeFocused();
    await expect(peer.getByRole('status', { name: `${guestTag('KeysHost')} feedback`, exact: true })).toHaveText(`${guestTag('KeysHost')}: Nice one!`);
    expect(sent).toHaveLength(1);
    await page.keyboard.press('Space');
    await expect(page.getByRole('dialog', { name: 'Say', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(say).toBeFocused();
    await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
    expect(sent).toHaveLength(1);
  } finally {
    await page.keyboard.up('Enter');
    await peer.close();
  }
});

test('lobby feedback replaces and expires messages with a stable roster and a usable cooldown dialog', { tag: '@real-countdown' }, async ({ page, browser }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const peer = await browser.newPage({ serviceWorkers: 'block' });
  const sent: ClientMessage[] = [];
  observeClientFrames(page, (message) => {
    if (message.type === 'lobbyFeedback') sent.push(message);
  });
  try {
    const code = await host(page, 'FeedHost');
    await join(peer, 'FeedPeer', code);
    await page.bringToFront();
    const say = page.getByRole('button', { name: 'Say', exact: true });
    const status = page.getByRole('status', { name: `${guestTag('FeedHost')} feedback`, exact: true });
    const height = (await status.boundingBox())!.height;
    await say.click();
    const dialog = page.getByRole('dialog', { name: 'Say', exact: true });
    await dialog.getByRole('button', { name: 'Hi!', exact: true }).click();
    await expect(status).toHaveText(`${guestTag('FeedHost')}: Hi!`);
    await say.click();
    await expect(dialog.getByRole('button', { name: 'Hi!', exact: true })).toBeDisabled();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
    await expect(dialog.getByRole('button', { name: 'Thanks!', exact: true })).toBeEnabled();
    await dialog.getByRole('button', { name: 'Thanks!', exact: true }).click();
    await expect(status).toHaveText(`${guestTag('FeedHost')}: Thanks!`);
    await expect(peer.getByRole('status', { name: `${guestTag('FeedHost')} feedback`, exact: true })).toHaveText(`${guestTag('FeedHost')}: Thanks!`);
    expect(sent.map((message) => message.type === 'lobbyFeedback' ? message.preset : null)).toEqual(['hi', 'thanks']);
    expect((await status.boundingBox())!.height).toBe(height);
    await expect(say).toBeFocused();
    await expect(status).toBeEmpty({ timeout: 11_000 });
    await expect(peer.getByRole('status', { name: `${guestTag('FeedHost')} feedback`, exact: true })).toBeEmpty();
    expect((await status.boundingBox())!.height).toBe(height);
    await expect(say).toBeFocused();
  } finally {
    await peer.close();
  }
});

test('lobby feedback closes stale choosers and never replays messages after reconnect or leave', { tag: '@real-countdown' }, async ({ page, browser }) => {
  const owner = await browser.newPage({ serviceWorkers: 'block' });
  let joined = 0;
  let sends = 0;
  await page.addInitScript(() => {
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        window.__rotationSocket = this;
      }
    };
  });
  observeClientFrames(page, (message) => {
    if (message.type === 'lobbyFeedback') sends++;
  });
  observeServerFrames(page, (message) => {
    if (message.type === 'joined') joined++;
  });
  try {
    const visitor = `${guestTag('FeedVisit')} feedback`;
    const code = await host(owner, 'FeedOwner');
    await join(page, 'FeedVisit', code);
    const say = page.getByRole('button', { name: 'Say', exact: true });
    await say.click();
    await page.getByRole('dialog', { name: 'Say', exact: true }).getByRole('button', { name: 'One moment', exact: true }).click();
    await expect(owner.getByRole('status', { name: visitor, exact: true })).toHaveText(`${guestTag('FeedVisit')}: One moment`);
    await say.click();
    await owner.bringToFront();
    await owner.getByRole('button', { name: 'Co-op', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(say).toBeFocused();
    await expect(page.getByRole('status', { name: visitor, exact: true })).toBeEmpty();
    await page.bringToFront();
    await say.click();
    const previousJoins = joined;
    await page.evaluate(() => window.__rotationSocket!.close());
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(() => joined).toBe(previousJoins + 1);
    await expect(say).toBeEnabled();
    await expect(page.getByRole('status', { name: visitor, exact: true })).toBeEmpty();
    await expect(owner.getByRole('status', { name: visitor, exact: true })).toBeEmpty();
    expect(sends).toBe(1);
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await join(page, 'FeedVisit', code);
    await expect(page.getByRole('status', { name: visitor, exact: true })).toBeEmpty();
    expect(sends).toBe(1);
  } finally {
    await owner.close();
  }
});

test('lobby feedback fits a full Team War roster and short landscape without overlapping controls', { tag: ['@real-countdown', '@serial'] }, async ({ page, browser }, testInfo) => {
  await page.setViewportSize({ width: 844, height: 390 });
  const peer = await browser.newPage({ serviceWorkers: 'block' });
  let members: JSHandle<WebSocket[]> | null = null;
  let revision = 0;
  observeServerFrames(page, (message) => {
    if (message.type === 'room' || message.type === 'joined') revision = message.room.lobbyRevision;
  });
  try {
    const code = await host(page, 'Alexandria');
    await join(peer, 'Christophe', code);
    await page.bringToFront();
    await page.getByRole('button', { name: 'Team War 2v2', exact: true }).click();
    members = await page.evaluateHandle(async ({ url, code, protocolVersion }) => {
      // Raw sockets bring their own dealt guest tags, as the app would.
      const names = ['Anon-31003', 'Anon-31004', 'Anon-31101', 'Anon-31102', 'Anon-31103', 'Anon-31104', 'Anon-31105'];
      const encode = async (message: unknown) => new Response(new Blob([JSON.stringify(message)]).stream()
        .pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer();
      const decode = async (data: ArrayBuffer) => JSON.parse(await new Response(new Blob([data]).stream()
        .pipeThrough(new DecompressionStream('deflate-raw'))).text()) as ServerMessage;
      const sockets = names.map(() => Object.assign(new WebSocket(url), { binaryType: 'arraybuffer' as const }));
      await Promise.all(sockets.map((socket, index) => new Promise<void>((resolve, reject) => {
        socket.addEventListener('open', async () => socket.send(await encode({
          type: 'join', code, protocolVersion, nickname: names[index], role: index < 2 ? 'player' : 'spectator',
        })));
        socket.addEventListener('error', () => reject(new Error('Roster socket failed.')), { once: true });
        socket.addEventListener('message', async (event) => {
          const message = await decode(event.data as ArrayBuffer);
          if (message.type === 'ping') socket.send(await encode({ type: 'pong', id: message.id }));
          if (message.type === 'joined') resolve();
          if (message.type === 'error') reject(new Error(message.code));
        });
      })));
      return sockets;
    }, { url: BACKEND_URL.replace(/^http/, 'ws'), code, protocolVersion: NETWORK_PROTOCOL_VERSION });
    await expect(page.getByText('Players 4 / 4', { exact: true })).toBeVisible();
    await expect(page.getByText('Watching 5 / 5', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Say', exact: true }).click();
    const dialog = await expectLobbyFeedbackChoices(page);
    await page.screenshot({ path: testInfo.outputPath('lobby-feedback-landscape-844.png') });
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await peer.bringToFront();
    await peer.getByRole('button', { name: 'Say', exact: true }).click();
    await peer.getByRole('dialog', { name: 'Say', exact: true }).getByRole('button', { name: 'Hi!', exact: true }).click();
    await page.bringToFront();
    await page.getByRole('button', { name: 'Say', exact: true }).click();
    await dialog.getByRole('button', { name: 'Last game for me', exact: true }).click();
    await members.evaluate(async (sockets, lobbyRevision) => {
      const frame = await new Response(new Blob([JSON.stringify({ type: 'lobbyFeedback', preset: 'goodLuck', lobbyRevision })]).stream()
        .pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer();
      for (const socket of sockets) socket.send(frame);
    }, revision);
    const statuses = page.getByRole('status', { name: / feedback$/ });
    await expect(statuses).toHaveCount(9);
    await expect.poll(() => statuses.evaluateAll((elements) => elements.every((element) => !!element.textContent?.trim()))).toBe(true);
    const rows = await page.locator('li').evaluateAll((elements) => elements.map((element) => {
      const bounds = element.getBoundingClientRect();
      return { top: bounds.top, bottom: bounds.bottom, fits: element.scrollWidth <= element.clientWidth + 1 };
    }));
    expect(rows).toHaveLength(9);
    for (const [index, row] of rows.entries()) {
      expect(row.fits).toBe(true);
      if (index > 0) expect(row.top).toBeGreaterThanOrEqual(rows[index - 1].bottom);
    }
    await page.getByText('Watching 5 / 5', { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('lobby-feedback-full-roster-844.png') });
    await expect(page.getByRole('button', { name: 'Start match', exact: true })).toBeDisabled();
  } finally {
    try {
      await members?.evaluate((sockets) => { for (const socket of sockets) socket.close(); });
    } finally {
      await Promise.all([members?.dispose(), peer.close()]);
    }
  }
});

for (const [key, action, direction] of [
  ['ArrowLeft', 'moveLeft', -1], ['ArrowRight', 'moveRight', 1],
] as const) {
  test(`online held direction keeps local repeat timing for ${key}`, { tag: ['@real-countdown', '@serial'] }, async ({ page, browser }, testInfo) => {
    const peer = await browser.newPage({ serviceWorkers: 'block' });
    let latestTick = 0;
    let snapshotHz = 0;
    let measuring = false;
    const movementTicks: number[] = [];
    const snapshots: { tick: number; x: number | null }[] = [];
    observeServerFrames(page, (message) => {
      if (message.type === 'started') snapshotHz = message.snapshotHz;
      if (message.type !== 'snapshot') return;
      latestTick = message.snapshot.tick;
      if (measuring && snapshots.length < 128) snapshots.push({
        tick: latestTick, x: message.snapshot.boards[0].pilots[0].active?.x ?? null,
      });
    });
    observeClientFrames(page, (message) => {
      if (!measuring || message.type !== 'input') return;
      for (const input of message.actions) {
        if (input === action && movementTicks.length < 128) movementTicks.push(latestTick);
      }
    });
    try {
      await page.addInitScript((timing) => {
        if (location.hostname !== 'localhost' || localStorage.getItem('neonfall.v1') !== null) return;
        localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2,
          settings: { ...timing, autoShift: true, music: false, sound: false },
        }));
      }, { dasTicks: DEFAULT_DAS_TICKS, arrTicks: DEFAULT_ARR_TICKS });
      const code = await host(page, 'RepHost', true);
      await join(peer, 'RepGuest', code);
      await page.bringToFront();
      await page.getByRole('button', { name: 'Versus', exact: true }).click();
      await startRoom(page, [peer]);
      await waitForPiece(page);
      expect(snapshotHz).toBe(20);
      const before = (await readMatch(page))!;
      measuring = true;
      await page.keyboard.down(key);
      try {
        await expect.poll(() => movementTicks.length).toBeGreaterThanOrEqual(4);
      } finally {
        await page.keyboard.up(key);
      }
      const firstRepeat = movementTicks[1] - movementTicks[0];
      expect(firstRepeat).toBeGreaterThanOrEqual(DEFAULT_DAS_TICKS - 3);
      expect(firstRepeat).toBeLessThanOrEqual(DEFAULT_DAS_TICKS + 6);
      expect(movementTicks[3] - movementTicks[1]).toBeLessThanOrEqual(DEFAULT_ARR_TICKS * 2 + 3);
      const releaseTick = latestTick;
      await expect.poll(() => latestTick).toBeGreaterThanOrEqual(releaseTick + 12);
      const sentAfterRelease = movementTicks.length;
      const stopped = (await readMatch(page))!;
      expect((stopped.active!.x - before.active!.x) * direction).toBeGreaterThanOrEqual(2);
      expect(stopped.piecesPlaced).toBe(before.piecesPlaced);
      await expect.poll(() => latestTick).toBeGreaterThanOrEqual(stopped.tick + 12);
      expect(movementTicks).toHaveLength(sentAfterRelease);
      expect((await readMatch(page))!.active!.x).toBe(stopped.active!.x);
      await expectCanvasPixels(page);
      await page.screenshot({ path: testInfo.outputPath(`online-repeat-${key}.png`) });
    } finally {
      await testInfo.attach('held-direction-timing', {
        body: JSON.stringify({ snapshotHz, movementTicks, snapshots }), contentType: 'application/json',
      });
      await peer.close();
    }
  });
}

test('online Tactics shows the steering ghost, alternates turns and returns to the lobby', async ({ page, browser }, testInfo) => {
  const guest = await browser.newPage({ serviceWorkers: 'block' });
  const turns: ClientMessage[] = [];
  for (const client of [page, guest]) {
    observeClientFrames(client, (message) => {
      if (message.type === 'tacticsTurn' || message.type === 'tacticsDraft') turns.push(message);
    });
  }
  try {
    // Both pages draw for real: either one can end up watching the opener's ghost.
    const code = await host(page, 'TactHost', true);
    await page.getByRole('button', { name: 'Tactics', exact: true }).click();
    await expect(page.locator('[data-leaderboard-anchor]').filter({ hasText: 'Game length' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Marathon', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Quick', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Quick', exact: true })).toHaveAttribute('aria-pressed', 'true');
    // Advanced is the host's room setting: every page then hides the points and dynamics previews.
    await page.locator('[data-tactics-advanced="true"]').click();
    await expect(page.locator('[data-tactics-advanced="true"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Quick', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.locator('[data-tactics-previews]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('tactics-online-lobby-advanced.png') });
    await join(guest, 'TactGuest', code, true);
    await expect(guest.getByRole('button', { name: 'Tactics', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(guest.getByRole('button', { name: 'Quick', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(guest.locator('[data-tactics-advanced="true"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(guest.locator('[data-tactics-advanced="true"]')).toBeDisabled();
    await startRoom(page, [guest]);

    const status = (viewer: Page) => viewer.locator('[data-tactics-status]');
    // The server draws who opens, so the host is not always first.
    await expect(status(page)).toContainText(new RegExp(`Your turn|${guestTag('TactGuest')}'s turn`));
    const hostFirst = (await status(page).textContent())!.includes('Your turn');
    const [opener, watcher] = hostFirst ? [page, guest] : [guest, page];
    await expect(status(opener)).toContainText('Your turn');
    await expect(status(watcher)).toContainText(`${guestTag(hostFirst ? 'TactHost' : 'TactGuest')}'s turn`);
    await expect(watcher.getByRole('timer')).toHaveCount(0);

    // The opener's steering reaches the watcher's canvas as a live ghost before any turn is taken.
    const board = () => watcher.locator('[data-tactics-board]').evaluate((canvas) => {
      const surface = canvas as HTMLCanvasElement;
      const pixels = surface.getContext('2d')!.getImageData(0, 0, surface.width, surface.height).data;
      let hash = 0;
      for (let offset = 0; offset < pixels.length; offset += 4) hash = (Math.imul(hash, 31) + pixels[offset]! + pixels[offset + 1]! * 3) | 0;
      return hash;
    });
    // Before the opener touches anything, the watcher already sees the piece their turn starts with.
    await expect.poll(async () => (await tacticsBoardDigest(watcher)).bright).toBeGreaterThan(100);
    expect(turns).toHaveLength(0);
    const idle = await board();
    await opener.keyboard.press('ArrowLeft');
    await expect.poll(board).not.toBe(idle);
    expect(turns.some((message) => message.type === 'tacticsDraft')).toBe(true);
    await watcher.screenshot({ path: testInfo.outputPath('tactics-online-ghost.png') });

    // Quick two-player Tactics is ten pieces each, alternating from the opener.
    for (let turn = 0; turn < 20; turn++) {
      const [mover, waiting] = turn % 2 === 0 ? [opener, watcher] : [watcher, opener];
      await expect(status(mover)).toContainText('Your turn');
      if (turn === 2) {
        // A blow travels as the draft's and the turn's own flag, and the server applies it like any turn.
        await mover.keyboard.press('KeyB');
        await expect(mover.locator('[data-tactics-action]')).toHaveAttribute('data-tactics-action', 'blow');
        await expect.poll(() => turns.some((message) => message.type === 'tacticsDraft' && message.move.blow === true)).toBe(true);
      }
      // Neither the steering page nor the watcher previews the points in an Advanced room.
      if (turn < 3) for (const viewer of [mover, waiting]) await expect(viewer.locator('[data-tactics-delta]')).toHaveCount(0);
      await mover.keyboard.press('Space');
      if (turn < 19) await expect(status(waiting)).toContainText('Your turn');
    }
    expect(turns.filter((message) => message.type === 'tacticsTurn').every((message) => !('seconds' in message.move))).toBe(true);
    expect(turns.filter((message) => message.type === 'tacticsTurn' && message.move.blow === true)).toHaveLength(1);

    for (const viewer of [page, guest]) {
      await expect(viewer.getByRole('heading', { name: 'Final scores', exact: true })).toBeVisible();
      await expect(viewer.getByRole('region', { name: 'Player statistics', exact: true })).toBeFocused();
    }
    await expect(guest.getByRole('button', { name: 'Waiting for host', exact: true })).toBeDisabled();
    // Any member can play the finished game back from the log the server sends with the results.
    await guest.getByRole('button', { name: 'Replay', exact: true }).click();
    const position = guest.getByRole('slider', { name: 'Replay position', exact: true });
    await expect(position).toHaveAttribute('max', '20');
    await guest.getByRole('button', { name: 'Pause replay', exact: true }).click();
    await position.focus();
    await guest.keyboard.press('End');
    await expect(guest.getByRole('group', { name: 'Replay controls', exact: true })).toContainText('Turn 20 of 20');
    await guest.getByRole('button', { name: 'Results', exact: true }).click();
    await expect(guest.getByRole('region', { name: 'Player statistics', exact: true })).toBeFocused();
    await page.getByRole('button', { name: 'Back to lobby', exact: true }).click();
    for (const viewer of [page, guest]) {
      await expect(viewer.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
      await expect(viewer.getByRole('button', { name: 'Tactics', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect(viewer.locator('[data-tactics-advanced="true"]')).toHaveAttribute('aria-pressed', 'true');
    }
  } finally {
    await guest.close();
  }
});

test('online Tactics Say presets reach every seat from the side panel and the match menu without taking a turn', async ({ page, browser }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const guest = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
  const sent: ClientMessage[] = [];
  for (const client of [page, guest]) {
    observeClientFrames(client, (message) => {
      if (message.type === 'tacticsTurn' || message.type === 'lobbyFeedback') sent.push(message);
    });
  }
  try {
    const code = await host(page, 'SayHost', true);
    await page.getByRole('button', { name: 'Tactics', exact: true }).click();
    await page.getByRole('button', { name: 'Quick', exact: true }).click();
    await join(guest, 'SayGuest', code, true);
    await startRoom(page, [guest]);
    for (const viewer of [page, guest]) await expect(viewer.locator('[data-tactics-status]')).toContainText(/turn/);
    const chip = (viewer: Page, name: string) => viewer.getByRole('list', { name: 'Scores', exact: true })
      .getByRole('listitem').filter({ hasText: guestTag(name) });
    const inside = async (viewer: Page, bubble: ReturnType<Page['locator']>) => {
      const box = (await bubble.boundingBox())!;
      const width = viewer.viewportSize()!.width;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    };

    // A tap on the side panel's Say opens the lobby's presets; the bubble shows under the sender's chip everywhere.
    const say = page.locator('[data-tactics-say]');
    await expect(say).toBeVisible();
    const sayBox = (await say.boundingBox())!;
    expect(sayBox.height).toBeGreaterThanOrEqual(44);
    expect(sayBox.y + sayBox.height).toBeLessThanOrEqual(640);
    await say.click();
    const chooser = page.getByRole('dialog', { name: 'Say', exact: true });
    await expect(chooser.getByRole('button')).toHaveCount(10);
    await chooser.getByRole('button', { name: 'Good luck!', exact: true }).click();
    await expect(chooser).toBeHidden();
    for (const viewer of [page, guest]) {
      const bubble = chip(viewer, 'SayHost').locator('[data-tactics-say-bubble="goodLuck"]');
      await expect(bubble).toHaveText(`${guestTag('SayHost')}: Good luck!`);
      await inside(viewer, bubble);
    }
    await page.screenshot({ path: testInfo.outputPath('tactics-say-320.png') });

    // The match menu reaches the same presets with the keyboard, without steering or dropping the piece.
    await guest.locator('[data-tactics-board]').focus();
    await guest.keyboard.press('Escape');
    const menuSay = guest.locator('[data-online-say]');
    await expect(menuSay).toBeVisible();
    await menuSay.focus();
    await guest.keyboard.press('Enter');
    const guestChooser = guest.getByRole('dialog', { name: 'Say', exact: true });
    await expect(guestChooser.getByRole('button', { name: 'Hi!', exact: true })).toBeFocused();
    for (let step = 0; step < 8; step++) await guest.keyboard.press('Tab');
    await expect(guestChooser.getByRole('button', { name: 'Nice one!', exact: true })).toBeFocused();
    await guest.keyboard.press('Enter');
    await expect(guestChooser).toBeHidden();
    for (const viewer of [page, guest]) {
      const bubble = chip(viewer, 'SayGuest').locator('[data-tactics-say-bubble="niceOne"]');
      await expect(bubble).toHaveText(`${guestTag('SayGuest')}: Nice one!`);
      await inside(viewer, bubble);
    }
    await guest.screenshot({ path: testInfo.outputPath('tactics-say-desktop.png') });

    // The shared cooldown still applies in game.
    await guest.locator('[data-tactics-say]').click();
    await expect(guestChooser.getByRole('button', { name: 'Hi!', exact: true })).toBeDisabled();
    await expect(guestChooser.getByRole('status')).toHaveText('Wait a moment...');
    await guest.keyboard.press('Escape');
    await expect(guestChooser).toBeHidden();

    expect(sent.filter((message) => message.type === 'lobbyFeedback').map((message) => message.preset)).toEqual(['goodLuck', 'niceOne']);
    expect(sent.filter((message) => message.type === 'tacticsTurn')).toHaveLength(0);
  } finally {
    await guest.close();
  }
});

test('Chill lobby commits one level change after a pointer drag', async ({ page }) => {
  const configurations: Extract<ClientMessage, { type: 'configure' }>[] = [];
  observeClientFrames(page, (message) => {
    if (message.type === 'configure') configurations.push(message);
  });
  await host(page, 'SlideHost');
  await page.getByRole('button', { name: 'Chill', exact: true }).click();
  const slider = page.getByRole('slider', { name: 'Chill level', exact: true });
  await expect(slider).toHaveValue('1');
  await readyPlayer(page);
  await slider.scrollIntoViewIfNeeded();
  const before = configurations.length;
  const bounds = (await slider.boundingBox())!;
  const middle = bounds.y + bounds.height / 2;
  await page.mouse.move(bounds.x + 8, middle);
  await page.mouse.down();
  try {
    await page.mouse.move(bounds.x + bounds.width - 8, middle, { steps: 25 });
    await expect(slider).toHaveValue('20');
    expect(configurations).toHaveLength(before);
    await expect(page.getByRole('button', { name: 'Not ready', exact: true })).toBeVisible();
    await page.mouse.move(bounds.x + bounds.width + 40, middle);
  } finally {
    await page.mouse.up();
  }
  await expect.poll(() => configurations.length).toBe(before + 1);
  expect(configurations.at(-1)?.settings.chillLevel).toBe(20);
  await expect(page.getByRole('button', { name: 'Ready', exact: true })).toBeVisible();
  await expect(slider).toHaveValue('20');
  await expect(slider).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => configurations.length).toBe(before + 2);
  expect(configurations.at(-1)?.settings.chillLevel).toBe(19);
  await expect(slider).toHaveValue('19');
  await expect(slider).toBeFocused();
  for (let step = 0; step < 3; step++) await page.keyboard.down('ArrowLeft');
  await expect(slider).toHaveValue('16');
  expect(configurations).toHaveLength(before + 2);
  await page.keyboard.up('ArrowLeft');
  await expect.poll(() => configurations.length).toBe(before + 3);
  expect(configurations.at(-1)?.settings.chillLevel).toBe(16);
  await expect(slider).toHaveValue('16');
  await expect(slider).toBeFocused();
  await page.keyboard.down('ArrowRight');
  await expect(slider).toHaveValue('17');
  await page.getByRole('button', { name: 'Local records', exact: true }).focus();
  await expect.poll(() => configurations.length).toBe(before + 4);
  await page.keyboard.up('ArrowRight');
  expect(configurations.at(-1)?.settings.chillLevel).toBe(17);
  expect(configurations).toHaveLength(before + 4);
});

test('Chill lobby discards canceled and revision-stale slider drafts', async ({ browser }) => {
  const owner = await browser.newPage({ serviceWorkers: 'block' });
  const guest = await browser.newPage({ serviceWorkers: 'block' });
  const levels: number[] = [];
  observeClientFrames(owner, (message) => {
    if (message.type === 'configure' && message.settings.chillLevel !== undefined) levels.push(message.settings.chillLevel);
  });
  try {
    const code = await host(owner, 'DraftHost');
    await owner.getByRole('button', { name: 'Chill', exact: true }).click();
    await openOnline(guest, 'DraftGuest');
    await guest.locator('#code').fill(code);
    await owner.bringToFront();
    const slider = owner.getByRole('slider', { name: 'Chill level', exact: true });
    await expect(slider).toHaveValue('1');
    await slider.scrollIntoViewIfNeeded();
    const originalInput = await slider.elementHandle();
    const bounds = (await slider.boundingBox())!;
    for (const cancel of ['pointer', 'revision']) {
      await owner.mouse.move(bounds.x + 8, bounds.y + bounds.height / 2);
      await owner.mouse.down();
      try {
        await owner.mouse.move(bounds.x + bounds.width - 8, bounds.y + bounds.height / 2, { steps: 20 });
        await expect(slider).toHaveValue('20');
        if (cancel === 'pointer') await slider.dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse', isPrimary: true });
        else {
          await guest.getByRole('button', { name: 'Join', exact: true }).dispatchEvent('click');
          await expect(owner.getByText('Players 2 / 6', { exact: true })).toBeVisible();
          await expect(slider).toBeFocused();
          expect(await originalInput!.evaluate((element) => element.isConnected)).toBe(true);
          await owner.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, { steps: 10 });
        }
        await expect(slider).toHaveValue('1');
      } finally {
        await owner.mouse.up();
      }
      expect(levels).toEqual([1]);
    }
    await expect(slider).toBeFocused();
    await owner.keyboard.press('ArrowRight');
    await expect.poll(() => levels).toEqual([1, 2]);
    await expect(slider).toHaveValue('2');
    await expect(slider).toBeFocused();
    await originalInput!.dispose();
  } finally {
    await Promise.all([owner.close(), guest.close()]);
  }
});

test('Chill lobby touch commits the final drag value once', async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block' });
  const levels: number[] = [];
  observeClientFrames(page, (message) => {
    if (message.type === 'configure' && message.settings.chillLevel !== undefined) levels.push(message.settings.chillLevel);
  });
  try {
    await host(page, 'TouchHost');
    await page.getByRole('button', { name: 'Chill', exact: true }).tap();
    const slider = page.getByRole('slider', { name: 'Chill level', exact: true });
    await expect(slider).toHaveValue('1');
    await slider.scrollIntoViewIfNeeded();
    const bounds = (await slider.boundingBox())!;
    const touch = await Touch.open(page, { browserTiming: true });
    const start = { x: bounds.x + 8, y: bounds.y + bounds.height / 2 };
    await touch.down(start);
    try {
      await touch.stroke(start, { x: bounds.x + bounds.width - 8, y: start.y }, 15, 16);
      await expect(slider).toHaveValue('20');
      expect(levels).toEqual([1]);
    } finally {
      await touch.up();
    }
    await expect.poll(() => levels).toEqual([1, 20]);
    await expect(slider).toHaveValue('20');
  } finally {
    await page.close();
  }
});

for (const scenario of [
  { matchMode: 'coop', width: 390, category: 'coop' },
  { matchMode: 'teamWar', width: 320, category: 'teamWar' },
  { matchMode: 'teamWar', width: 1440, category: 'teamWar' },
] as const) {
  // Team War drives four pages at once, so it needs the low-contention serial lane.
  test(`Chill online ${scenario.matchMode} preserves level and owned records at ${scenario.width}px`,
    { tag: scenario.matchMode === 'teamWar' ? ['@serial'] : [] }, async ({ browser }, testInfo) => {
    const owner = await browser.newPage({ viewport: { width: scenario.width, height: scenario.width === 320 ? 640 : 900 }, serviceWorkers: 'block' });
    const guest = await browser.newPage({ serviceWorkers: 'block' });
    const watcher = await browser.newPage({ serviceWorkers: 'block' });
    const records = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').chillStats as ChillStats | undefined);
    const posts: string[] = [];
    try {
      for (const participant of [owner, guest, watcher]) {
        await participant.addInitScript(() => {
          if (location.hostname !== 'localhost' || localStorage.getItem('neonfall.v1') !== null) return;
          localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { music: false, sound: false } }));
        });
        participant.on('request', (request) => { if (request.method() === 'POST' && request.url().includes('/scores')) posts.push(request.url()); });
      }
      await guest.addInitScript(() => {
        const NativeSocket = window.WebSocket;
        window.WebSocket = class extends NativeSocket {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            window.__rotationSocket = this;
          }
        };
      });
      await owner.goto('/?e2e=1');
      await enableOnline(owner, 'ChillOwner');
      await signIn(owner, `chill-owner-${scenario.matchMode}-${scenario.width}`);
      const code = await host(owner, 'ChillOwner', true, 'public');
      await join(guest, 'ChillGuest', code);
      await owner.bringToFront();
      await owner.getByRole('button', { name: scenario.matchMode === 'teamWar' ? 'Team War 2v2' : 'Co-op', exact: true }).click();
      if (scenario.matchMode === 'teamWar') {
        for (const count of [3, 4]) {
          await owner.getByRole('button', { name: 'Add Easy bot', exact: true }).click();
          await expect(owner.getByText(`Players ${count} / 4`, { exact: true })).toBeVisible();
        }
        await owner.getByRole('combobox', { name: 'Team A, lane 2', exact: true }).selectOption('2');
      }
      await owner.getByRole('button', { name: 'Chill', exact: true }).click();
      const slider = owner.getByRole('slider', { name: 'Chill level', exact: true });
      await expect(slider).toHaveValue('1');
      for (let level = 2; level <= 5; level++) {
        await slider.press('ArrowRight');
        await expect(slider).toHaveValue(String(level));
      }
      await expect(guest.getByRole('slider', { name: 'Chill level' })).toBeDisabled();
      await readyPlayer(guest);
      await readyPlayer(owner);
      await slider.press('ArrowRight');
      await expect(slider).toHaveValue('6');
      for (const participant of [owner, guest]) await expect(participant.getByRole('button', { name: 'Ready', exact: true })).toBeVisible();
      await slider.press('ArrowLeft');
      await expect(slider).toHaveValue('5');
      await browsePublic(watcher, 'ChillWatch');
      await watcher.getByRole('combobox', { name: 'Room type', exact: true }).selectOption(scenario.matchMode);
      const listing = watcher.locator(`[data-room-code="${code}"]`);
      await expect(listing).toContainText('Chill, Level 5');
      await listing.getByRole('button', { name: /^Watch / }).click();
      await expect(watcher.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
      await owner.bringToFront();
      await slider.scrollIntoViewIfNeeded();
      await owner.screenshot({ path: testInfo.outputPath(`chill-lobby-${scenario.width}.png`) });
      await startRoom(owner, [guest]);
      await waitForPiece(owner);
      await waitForPiece(guest);
      await expect.poll(() => owner.evaluate(() => window.__neonfall!.snapshot!.boards.every((board) => board.stats.level === 5))).toBe(true);
      await guest.bringToFront();
      const before = (await readMatch(guest, 'p2'))!.active!;
      const direction = scenario.matchMode === 'teamWar' ? 1 : -1;
      await guest.keyboard.press(direction === 1 ? 'ArrowRight' : 'ArrowLeft');
      await expect.poll(async () => (await readMatch(owner, 'p2'))?.active?.x).toBe(before.x + direction);
      await guest.evaluate(() => window.__rotationSocket!.close());
      await expect.poll(() => guest.evaluate(() => window.__rotationSocket?.readyState)).toBe(1);
      await expect.poll(() => guest.evaluate(() => window.__neonfall?.localPlayerId)).toBe('p2');
      await owner.bringToFront();
      const layout = await expectGameplayHeader(owner);
      const pixels = await owner.locator('canvas').evaluate((element, boards) => {
        const canvas = element as HTMLCanvasElement;
        const scale = canvas.width / canvas.getBoundingClientRect().width;
        return boards.map((board) => {
          const colors = canvas.getContext('2d')!.getImageData(Math.ceil((board.well.x + board.cell) * scale),
            Math.ceil((board.well.y + board.cell) * scale), Math.floor((board.well.width - 2 * board.cell) * scale),
            Math.floor((board.well.height - 2 * board.cell) * scale)).data;
          let bright = 0;
          for (let offset = 0; offset < colors.length; offset += 4) if (Math.max(colors[offset], colors[offset + 1], colors[offset + 2]) > 160) bright++;
          return bright;
        });
      }, layout.boards);
      for (const bright of pixels) expect(bright).toBeGreaterThan(20);
      await owner.screenshot({ path: testInfo.outputPath(`chill-online-${scenario.width}.png`) });
      await finishMatch(owner);
      await expect(owner.getByRole('status')).toContainText('local best');
      await guest.bringToFront();
      await expect(guest.getByRole('status')).toContainText('local best');
      const ownerRecord = (await records(owner))!.history[scenario.category]![0];
      const guestRecord = (await records(guest))!.history[scenario.category]![0];
      const guestBoard = await guest.evaluate(() => window.__neonfall!.snapshot!.boards.find((board) => board.pilots.some((pilot) => pilot.playerId === 'p2'))!.stats);
      expect(ownerRecord).toMatchObject({ seat: 0, source: 'online', level: 5 });
      expect(guestRecord).toMatchObject({ seat: 1, source: 'online', level: 5, score: guestBoard.score });
      expect(guestRecord.team).toBe(scenario.matchMode === 'teamWar' ? 'B' : null);
      await guest.evaluate(() => window.__rotationSocket!.close());
      await expect.poll(() => guest.evaluate(() => window.__rotationSocket?.readyState)).toBe(1);
      await guest.getByRole('button', { name: 'See the board', exact: true }).click();
      await guest.getByRole('button', { name: 'Results', exact: true }).click();
      expect((await records(guest))!.history[scenario.category]).toHaveLength(1);
      await watcher.bringToFront();
      await expect(watcher.getByRole('button', { name: 'See the board', exact: true })).toBeVisible();
      expect(await records(watcher)).toBeUndefined();
      await owner.bringToFront();
      await owner.getByRole('button', { name: 'Back to lobby', exact: true }).click();
      await expect(slider).toHaveValue('5');
      await slider.press('ArrowRight');
      await expect(slider).toHaveValue('6');
      if (scenario.matchMode === 'teamWar') await expect(owner.getByRole('combobox', { name: 'Team A, lane 2', exact: true })).toHaveValue('2');
      await startRoom(owner, [guest]);
      await waitForPiece(owner);
      await finishMatch(owner);
      await expect.poll(async () => (await records(owner))?.history[scenario.category]?.map((record) => record.level)).toEqual([6, 5]);
      await guest.bringToFront();
      await expect.poll(async () => (await records(guest))?.history[scenario.category]?.length).toBe(2);
      expect(posts).toEqual([]);
      await expect(owner.getByText(/in the world|Score saved|Submitting score/)).toHaveCount(0);
    } finally {
      await Promise.all([owner.close(), guest.close(), watcher.close()]);
    }
  });
}

async function browsePublic(page: Page, nickname: string): Promise<void> {
  await openOnline(page, nickname, true);
  await expect(page.getByRole('button', { name: 'Browse public rooms', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Public Rooms', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh rooms', exact: true })).toBeEnabled();
}

async function refreshPublic(page: Page): Promise<void> {
  await page.bringToFront();
  const response = page.waitForResponse((result) => new URL(result.url()).pathname === '/rooms/public');
  await page.getByRole('button', { name: 'Refresh rooms', exact: true }).click();
  await response;
  await expect(page.getByRole('button', { name: 'Refresh rooms', exact: true })).toBeEnabled();
}

test.describe('online presentation recovery', () => {
  for (const width of [320, 1440]) {
    test(`drops stale hidden-tab effects and resumes canvas at ${width}px`, async ({ browser }, testInfo) => {
      const owner = await browser.newPage({ viewport: { width, height: width === 320 ? 640 : 900 }, serviceWorkers: 'block' });
      const guest = await browser.newPage({ serviceWorkers: 'block' });
      try {
        const code = await host(owner, 'OwnerGuest', true);
        await join(guest, 'PeerGuest', code);
        await startRoom(owner, [guest]);
        await waitForPiece(owner);
        await waitForPiece(guest);
        await owner.evaluate(async () => {
          const path = '/src/render/canvas2d/Canvas2DRenderer.ts';
          const { Canvas2DRenderer }: typeof CanvasModule = await import(path);
          const render = Canvas2DRenderer.prototype.render;
          const request = window.requestAnimationFrame.bind(window);
          const pending: FrameRequestCallback[] = [];
          let hidden = false;
          let captureRecovery = false;
          let visibleEffects = 0;
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
          window.requestAnimationFrame = (callback) => request((time) => {
            if (hidden) {
              pending.push(callback);
              sessionStorage.setItem('fx-render-held', 'true');
            } else callback(time);
          });
          Canvas2DRenderer.prototype.render = function (frame) {
            const effects = frame.boards.reduce((count, board) => count + board.fx.length, 0);
            if (captureRecovery) {
              sessionStorage.setItem('fx-recovered', JSON.stringify({
                effects, tick: Math.max(...frame.boards.map((board) => board.snapshot.tick)),
              }));
              captureRecovery = false;
            }
            if (!hidden) {
              visibleEffects += effects;
              sessionStorage.setItem('fx-visible', String(visibleEffects));
            }
            render.call(this, frame);
          };
          document.addEventListener('test-hide-render', () => {
            hidden = true;
            document.dispatchEvent(new Event('visibilitychange'));
          });
          document.addEventListener('test-show-render', () => {
            hidden = false;
            captureRecovery = true;
            visibleEffects = 0;
            document.dispatchEvent(new Event('visibilitychange'));
            for (const callback of pending.splice(0)) request(callback);
          });
          document.dispatchEvent(new Event('test-hide-render'));
        });
        await expect.poll(() => owner.evaluate(() => sessionStorage.getItem('fx-render-held'))).toBe('true');
        const before = (await readMatch(owner))!;
        await guest.bringToFront();
        for (let drop = 0; drop < 3; drop++) await dropPiece(guest, { playerId: 'p2', key: 'Space' });
        await expect.poll(async () => (await readMatch(owner, 'p2'))?.piecesPlaced).toBeGreaterThanOrEqual(3);
        const latest = (await readMatch(owner))!;
        expect(latest.tick).toBeGreaterThan(before.tick);
        await owner.evaluate(() => document.dispatchEvent(new Event('test-show-render')));
        await owner.bringToFront();
        await expect.poll(() => owner.evaluate(() => sessionStorage.getItem('fx-recovered'))).not.toBeNull();
        const recovered = await owner.evaluate(() => JSON.parse(sessionStorage.getItem('fx-recovered')!) as { effects: number; tick: number });
        expect(recovered.effects).toBe(0);
        expect(recovered.tick).toBeGreaterThanOrEqual(latest.tick);
        const initialX = (await readMatch(owner))!.active!.x;
        await owner.keyboard.press('ArrowRight');
        await expect.poll(async () => (await readMatch(owner))?.active?.x).toBe(initialX + 1);
        await dropPiece(owner);
        await expect.poll(() => owner.evaluate(() => Number(sessionStorage.getItem('fx-visible')))).toBeGreaterThan(0);
        const layout = await expectGameplayHeader(owner);
        const pixels = await owner.locator('canvas').evaluate((element, wells) => {
          const canvas = element as HTMLCanvasElement;
          const context = canvas.getContext('2d')!;
          const scale = canvas.width / canvas.getBoundingClientRect().width;
          return wells.map((well) => {
            const colors = context.getImageData(Math.ceil(well.x * scale), Math.ceil(well.y * scale),
              Math.floor(well.width * scale), Math.floor(well.height * scale)).data;
            let bright = 0;
            for (let offset = 0; offset < colors.length; offset += 4) {
              if (Math.max(colors[offset], colors[offset + 1], colors[offset + 2]) > 160) bright++;
            }
            return bright;
          });
        }, layout.boards.map((board) => board.well));
        expect(pixels).toHaveLength(2);
        for (const bright of pixels) expect(bright).toBeGreaterThan(20);
        await owner.screenshot({ path: testInfo.outputPath(`online-fx-recovery-${width}.png`) });
      } finally {
        await Promise.all([owner.close(), guest.close()]);
      }
    });
  }
});

test.describe('public rooms and lobby moderation', { tag: '@serial' }, () => {
  for (const scenario of [
    { departure: 'leave', visibility: 'public', width: 320 },
    { departure: 'leave', visibility: 'private', width: 1440 },
    { departure: 'rematch', visibility: 'private', width: 390 },
  ] as const) {
    test(`lobby host ${scenario.departure} closes the ${scenario.visibility} room without takeover or rejoin`, { tag: '@real-countdown' }, async ({ browser }, testInfo) => {
      const owner = await browser.newPage({ serviceWorkers: 'block' });
      const player = await browser.newPage({ viewport: { width: scenario.width, height: 900 }, serviceWorkers: 'block' });
      const watcher = await browser.newPage({ serviceWorkers: 'block' });
      const observations = [player, watcher].map((page) => ({ page, closures: 0, promoted: false }));
      for (const observed of observations) {
        observeServerFrames(observed.page, (message) => {
          if (message.type === 'error' && message.code === 'roomNotFound') observed.closures++;
          if (message.type === 'room' || message.type === 'joined') {
            observed.promoted ||= message.room.players.some((member) => member.host && member.name !== anonTagFor('CloseHost'));
          }
        });
      }
      try {
        await owner.addInitScript(() => {
          const NativeSocket = window.WebSocket;
          window.WebSocket = class extends NativeSocket {
            constructor(url: string | URL, protocols?: string | string[]) {
              super(url, protocols);
              window.__rotationSocket = this;
            }
          };
        });
        const code = await host(owner, 'CloseHost', false, scenario.visibility);
        await join(player, 'ClosePlay', code);
        if (scenario.visibility === 'public') {
          await browsePublic(watcher, 'CloseWatch');
          await watcher.locator(`[data-room-code="${code}"]`).getByRole('button', { name: /^Watch / }).click();
        } else {
          await join(watcher, 'CloseWatch', code);
          await watcher.getByRole('button', { name: 'Watch', exact: true }).click();
        }
        await expect(watcher.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
        await expect(watcher.getByRole('button', { name: 'Ready', exact: true })).toHaveCount(0);
        if (scenario.departure === 'rematch') {
          await startRoom(owner, [player]);
          await waitForPiece(owner);
          await finishMatch(owner);
          await owner.getByRole('button', { name: 'Back to lobby', exact: true }).click();
          for (const peer of [owner, player, watcher]) {
            await expect(peer.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
          }
        }
        await player.getByRole('button', { name: 'Say', exact: true }).click();
        await expect(player.getByRole('dialog', { name: 'Say', exact: true })).toBeVisible();
        await owner.getByRole('button', { name: 'Leave', exact: true }).click();

        for (const observed of observations) {
          await expect(observed.page.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
          await expect(observed.page.getByRole('alert')).toHaveText('The host left the lobby. This room is closed.');
          await expect(observed.page.getByRole('dialog')).toHaveCount(0);
          await expect(observed.page.getByRole('button', { name: 'Rejoin room', exact: true })).toHaveCount(0);
          await expect(observed.page.getByRole('heading', { name: 'Lobby', exact: true })).toHaveCount(0);
          expect(observed.closures).toBe(1);
          expect(observed.promoted).toBe(false);
        }
        const alert = player.getByRole('alert');
        expect(await alert.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          return bounds.left >= 0 && bounds.right <= innerWidth && element.scrollWidth <= element.clientWidth;
        })).toBe(true);
        await player.screenshot({ path: testInfo.outputPath(`closed-lobby-${scenario.departure}-${scenario.width}.png`) });
        await expect(watcher.getByRole('heading', { name: 'Public Rooms', exact: true })).toBeVisible();
        await expect(watcher.getByRole('button', { name: 'Refresh rooms', exact: true })).toBeEnabled();
        await expect(watcher.locator(`[data-room-code="${code}"]`)).toHaveCount(0);
        await player.locator('#code').fill(code);
        await player.getByRole('button', { name: 'Join', exact: true }).click();
        await expect(player.getByRole('alert')).toHaveText('No room with that code.');
        await expect(player.getByRole('heading', { name: 'Lobby', exact: true })).toHaveCount(0);
        expect(observations.every((observed) => !observed.promoted)).toBe(true);
      } finally {
        await owner.close();
        await player.close();
        await watcher.close();
      }
    });
  }

  test('a lobby host who loses connection keeps the room and reclaims it', { tag: '@real-countdown' }, async ({ browser }) => {
    const owner = await browser.newPage({ serviceWorkers: 'block' });
    const player = await browser.newPage({ serviceWorkers: 'block' });
    let closures = 0;
    observeServerFrames(player, (message) => {
      if (message.type === 'error' && message.code === 'roomNotFound') closures++;
    });
    try {
      await owner.addInitScript(() => {
        const NativeSocket = window.WebSocket;
        window.WebSocket = class extends NativeSocket {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            window.__rotationSocket = this;
          }
        };
      });
      const code = await host(owner, 'GraceHost', false, 'private');
      await join(player, 'GracePlay', code);
      const hostRow = player.locator('li').filter({ has: player.getByText(guestTag('GraceHost'), { exact: true }) });
      await owner.evaluate(() => window.__rotationSocket!.close());
      await expect.poll(() => owner.evaluate(() => window.__rotationSocket?.readyState)).toBe(1);
      await expect(hostRow.getByText('away', { exact: true })).toHaveCount(0);
      await expect(owner.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
      await expect(owner.getByRole('button', { name: 'Co-op', exact: true })).toBeEnabled();
      await owner.getByRole('button', { name: 'Co-op', exact: true }).click();
      await expect(player.getByRole('button', { name: 'Co-op', exact: true })).toHaveAttribute('aria-pressed', 'true');

      await owner.close();
      await expect(hostRow.getByText('away', { exact: true })).toBeVisible();
      await expect(hostRow.getByText('host', { exact: true })).toBeVisible();
      await expect(player.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
      expect(closures).toBe(0);
    } finally {
      await owner.close();
      await player.close();
    }
  });

  for (const width of [320, 1440]) {
    test(`Team War retains host-assigned teams and spectators through rematch at ${width}px`, async ({ browser }, testInfo) => {
      const owner = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      const guest = await browser.newPage({ serviceWorkers: 'block' });
      const watcher = await browser.newPage({ serviceWorkers: 'block' });
      try {
        await guest.addInitScript(() => {
          const NativeSocket = window.WebSocket;
          window.WebSocket = class extends NativeSocket {
            constructor(url: string | URL, protocols?: string | string[]) {
              super(url, protocols);
              window.__rotationSocket = this;
            }
          };
        });
        const code = await host(owner, 'Alexandria', true, 'public');
        await join(guest, 'Christophe', code);
        await owner.bringToFront();
        await owner.getByRole('button', { name: 'Team War 2v2', exact: true }).click();
        await expect(owner.getByRole('combobox', { name: 'Team A, lane 1', exact: true })).toBeEnabled();
        await expect(owner.getByRole('button', { name: 'Sprint 40', exact: true })).toHaveCount(0);
        await expect(owner.getByRole('button', { name: 'Start match', exact: true })).toBeDisabled();
        for (const count of [3, 4]) {
          await owner.getByRole('button', { name: 'Add Normal bot', exact: true }).click();
          await expect(owner.getByText(`Players ${count} / 4`, { exact: true })).toBeVisible();
        }
        await owner.getByRole('combobox', { name: 'Team A, lane 2', exact: true }).selectOption('2');
        await expect(owner.getByRole('combobox', { name: 'Team B, lane 1', exact: true })).toHaveValue('1');
        await owner.getByRole('region', { name: 'Teams', exact: true }).scrollIntoViewIfNeeded();
        await owner.screenshot({ path: testInfo.outputPath(`team-lobby-${width}.png`) });
        await expect(guest.getByRole('combobox', { name: 'Team A, lane 2', exact: true })).toHaveValue('2');
        await expect(guest.getByRole('combobox', { name: 'Team A, lane 2', exact: true })).toBeDisabled();
        await browsePublic(watcher, 'TeamWatch');
        await watcher.getByRole('combobox', { name: 'Room type', exact: true }).selectOption('teamWar');
        await watcher.locator(`[data-room-code="${code}"]`).getByRole('button', { name: /^Watch / }).click();
        await expect(watcher.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
        await startRoom(owner, [guest]);
        await waitForPiece(owner);
        await waitForPiece(guest);
        const shape = () => owner.evaluate(() => window.__neonfall?.snapshot?.boards.map((board) => board.pilots.map((pilot) => pilot.playerId)));
        await expect.poll(shape).toEqual([['p1', 'p3'], ['p2', 'p4']]);
        await expect.poll(() => watcher.evaluate(() => window.__neonfall?.snapshot?.matchMode)).toBe('teamWar');
        expect(await watcher.evaluate(() => window.__neonfall?.localPlayerId)).toBeNull();
        expect(await guest.evaluate(() => window.__neonfall?.localPlayerId)).toBe('p2');
        await guest.bringToFront();
        const guestX = await guest.evaluate(() => window.__neonfall!.snapshot!.boards[1].pilots[0].active!.x);
        await guest.keyboard.press('ArrowRight');
        await expect.poll(() => owner.evaluate(() => window.__neonfall!.snapshot!.boards[1].pilots[0].active!.x)).toBe(guestX + 1);
        await guest.evaluate(() => window.__rotationSocket!.close());
        await expect.poll(() => guest.evaluate(() => window.__rotationSocket?.readyState)).toBe(1);
        await expect.poll(() => owner.evaluate(() => window.__neonfall?.snapshot?.boards[1].players[0].connected)).toBe(true);
        expect(await guest.evaluate(() => window.__neonfall?.localPlayerId)).toBe('p2');
        await owner.bringToFront();
        const firstId = await owner.evaluate(() => window.__neonfall!.snapshot!.matchId);
        await expectGameplayHeader(owner);
        for (const name of ['Alexandria', 'Christophe']) {
          const identity = owner.getByText(guestTag(name), { exact: true }).locator('..');
          await expect(identity.getByRole('img', { name: /^Ping \d+ milliseconds$/ })).toBeVisible();
        }
        await owner.screenshot({ path: testInfo.outputPath(`team-online-${width}.png`) });
        await finishMatch(owner);
        await expect(owner.getByLabel('Team results', { exact: true })).toBeVisible();
        await owner.screenshot({ path: testInfo.outputPath(`team-results-${width}.png`) });
        await owner.getByRole('button', { name: 'Back to lobby', exact: true }).click();
        for (const page of [owner, guest, watcher]) await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
        await expect(owner.getByRole('combobox', { name: 'Team A, lane 2', exact: true })).toHaveValue('2');
        await startRoom(owner, [guest]);
        await waitForPiece(owner);
        await expect.poll(shape).toEqual([['p1', 'p3'], ['p2', 'p4']]);
        await owner.bringToFront();
        await expectGameplayHeader(owner);
        expect(await owner.evaluate(() => window.__neonfall?.snapshot?.matchId)).not.toBe(firstId);
      } finally {
        await Promise.all([owner.close(), guest.close(), watcher.close()]);
      }
    });
  }

  test('Team War permits an online host to watch four CPU players with another human spectator', async ({ page, browser }) => {
    const watcher = await browser.newPage({ serviceWorkers: 'block' });
    try {
      const code = await host(page, 'CpuHost');
      await page.getByRole('button', { name: 'Team War 2v2', exact: true }).click();
      await page.getByRole('button', { name: 'Watch', exact: true }).click();
      await expect(page.getByText('Players 0 / 4', { exact: true })).toBeVisible();
      for (const count of [1, 2, 3, 4]) {
        await page.getByRole('button', { name: 'Add Normal bot', exact: true }).click();
        await expect(page.getByText(`Players ${count} / 4`, { exact: true })).toBeVisible();
      }
      await expect(page.getByRole('button', { name: 'Ready', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Start match', exact: true })).toBeDisabled();
      await join(watcher, 'CpuWatcher', code);
      await expect(watcher.getByText('Watching 2 / 5', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Start match', exact: true }).click();
      await waitForPiece(page);
      expect(await page.evaluate(() => window.__neonfall?.localPlayerId)).toBeNull();
      await expect.poll(() => page.evaluate(() => window.__neonfall?.snapshot?.boards.every((board) =>
        board.pilots.every((pilot) => pilot.stats.piecesPlaced > 0))), { timeout: 20_000 }).toBe(true);
    } finally { await watcher.close(); }
  });

  for (const viewport of [{ width: 320, height: 640 }, { width: 1440, height: 900 }]) {
    test(`keeps online Back controls consistent at ${viewport.width}px`, async ({ browser }, testInfo) => {
      const page = await browser.newPage({ viewport, hasTouch: true, serviceWorkers: 'block' });
      try {
        let appearance: string[] | undefined;
        const checkBack = async (label = 'Back') => {
          const control = await expectMenuBack(page, label);
          // A tap leaves Chromium's hover on the control under it until a later mouse move lands.
          let current: string[] = [];
          await expect.poll(async () => {
            await page.mouse.move(0, 0);
            const read = await control.evaluate((element) => {
              const style = getComputedStyle(element);
              return {
                hovered: element.matches(':hover'),
                style: [style.color, style.backgroundColor, style.border, style.borderRadius, element.querySelector('svg')!.outerHTML],
              };
            });
            current = read.style;
            return read.hovered;
          }).toBe(false);
          if (appearance) expect(current).toEqual(appearance);
          else appearance = current;
          return control;
        };
        await openOnline(page, 'Navigator', true);
        await checkBack();
        await page.getByRole('button', { name: 'Join', exact: true }).scrollIntoViewIfNeeded();
        const back = await checkBack();
        await page.screenshot({ path: testInfo.outputPath(`online-back-${viewport.width}.png`) });
        await back.tap();
        // Online Play returns to the Multiplayer menu it was opened from.
        await expect(page.getByRole('button', { name: /^Local/ })).toBeVisible();

        await openOnline(page, 'Navigator', true);
        await expect(page.getByRole('heading', { name: 'Public Rooms', exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Refresh rooms', exact: true })).toBeEnabled();
        await checkBack();
        await page.getByRole('table', { name: 'Public rooms', exact: true }).scrollIntoViewIfNeeded();
        await checkBack();
        await page.screenshot({ path: testInfo.outputPath(`public-back-${viewport.width}.png`) });
        await page.getByRole('button', { name: 'Host a room', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Host a room', exact: true })).toBeVisible();
        await expect(page.getByRole('combobox', { name: 'Max players', exact: true })).toHaveCount(0);
        // Public comes first, on the left, and is preselected.
        const visibility = page.getByRole('group', { name: 'Room visibility', exact: true }).getByRole('button');
        await expect(visibility).toHaveText(['Public', 'Private']);
        await expect(visibility.nth(0)).toHaveAttribute('aria-pressed', 'true');
        await expect(visibility.nth(1)).toHaveAttribute('aria-pressed', 'false');
        expect((await visibility.nth(0).boundingBox())!.x).toBeLessThan((await visibility.nth(1).boundingBox())!.x);
        await checkBack();
        await back.tap();
        await expect(page.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
        await checkBack();
        await page.getByRole('button', { name: 'Host a room', exact: true }).click();
        await page.getByRole('button', { name: 'Private', exact: true }).click();
        await page.getByRole('button', { name: 'Create room', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
        const leave = await checkBack('Leave');
        await page.getByRole('button', { name: 'Ready', exact: true }).scrollIntoViewIfNeeded();
        await checkBack('Leave');
        await page.screenshot({ path: testInfo.outputPath(`lobby-back-${viewport.width}.png`) });
        await leave.tap();
        await expect(page.getByRole('heading', { name: 'Host a room', exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Back', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
      } finally {
        await page.close();
      }
    });
  }

  for (const width of [320, 1440]) {
    test(`lobby capacity edits control discovery and survive a rematch at ${width}px`, { tag: '@real-countdown' }, async ({ browser }, testInfo) => {
      const owner = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      const guest = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      try {
        const code = await host(owner, 'CapHost', true, 'public');
        const limit = owner.getByRole('combobox', { name: 'Max players', exact: true });
        await expect(limit).toHaveValue('6');
        await limit.selectOption('2');
        await expect(owner.getByText('Players 1 / 2', { exact: true })).toBeVisible();
        await expect(owner.getByRole('button', { name: 'Team War 2v2', exact: true })).toBeDisabled();
        await browsePublic(guest, 'CapGuest');
        const filter = guest.getByRole('combobox', { name: 'Max players', exact: true });
        const row = guest.locator(`[data-room-code="${code}"]`);
        await filter.selectOption('2');
        await expect(row.getByText('1/2 players', { exact: true })).toBeVisible();
        await filter.selectOption('6');
        await expect(row).toHaveCount(0);
        await filter.selectOption('2');
        await row.getByRole('button', { name: /^Join / }).click();
        await expect(guest.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
        await expect(guest.getByRole('combobox', { name: 'Max players', exact: true })).toBeDisabled();
        await expect(owner.getByText('Players 2 / 2', { exact: true })).toBeVisible();
        await expect(owner.getByRole('group', { name: 'Add bot', exact: true })).toHaveCount(0);
        await owner.getByRole('button', { name: 'Ready', exact: true }).click();
        await guest.getByRole('button', { name: 'Ready', exact: true }).click();
        await limit.selectOption('3');
        await expect(owner.getByText('Players 2 / 3', { exact: true })).toBeVisible();
        for (const member of [owner, guest]) await expect(member.getByRole('button', { name: 'Ready', exact: true })).toBeVisible();
        await owner.getByRole('button', { name: 'Add Normal bot', exact: true }).click();
        await expect(owner.getByText('Players 3 / 3', { exact: true })).toBeVisible();
        await expect(limit.locator('option[value="2"]')).toHaveJSProperty('disabled', true);
        await owner.getByRole('button', { name: 'Co-op', exact: true }).click();
        await expect(owner.getByRole('button', { name: 'Co-op', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await expect(limit).toHaveValue('3');
        await owner.getByRole('button', { name: 'Remove', exact: true }).click();
        await expect(owner.getByText('Players 2 / 3', { exact: true })).toBeVisible();
        await limit.selectOption('2');
        await expect(owner.getByText('Players 2 / 2', { exact: true })).toBeVisible();
        await owner.screenshot({ path: testInfo.outputPath(`capacity-lobby-${width}.png`) });
        await startRoom(owner, [guest]);
        await expectCanvasPixels(owner);
        await expectCanvasPixels(guest);
        await finishMatch(owner);
        await owner.getByRole('button', { name: 'Back to lobby', exact: true }).click();
        await expect(limit).toHaveValue('2');
        await expect(guest.getByText('Players 2 / 2', { exact: true })).toBeVisible();
        await startRoom(owner, [guest]);
        await expectCanvasPixels(owner);
      } finally { await owner.close(); await guest.close(); }
    });
  }

  for (const language of ['en', 'fr', 'ja', 'ru']) {
    test(`public directory compact layout keeps every control and label in ${language}`, async ({ page }, testInfo) => {
      const listed: PublicRoomSummary = { code: 'ABCDEF', name: 'Electromagnetic Constellation', matchMode: 'versus', gameMode: 'marathon', phase: 'lobby', extended: false, powers: false, playerCount: 1, spectatorCount: 3, maxPlayers: 4, maxSpectators: 5 };
      await page.route('**/rooms/public?*', route => route.fulfill({ json: { shard: 0, protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION, rooms: [listed] } }));
      await browsePublic(page, 'LayoutView');
      await page.evaluate((language) => {
        const stored = JSON.parse(localStorage.getItem('neonfall.v1')!);
        localStorage.setItem('neonfall.v1', JSON.stringify({ ...stored, language }));
        window.dispatchEvent(new StorageEvent('storage', { key: 'neonfall.v1' }));
      }, language);
      await expect(page.locator('html')).toHaveAttribute('lang', language);
      const row = page.locator('[data-room-code="ABCDEF"]');
      await expect(row).toBeVisible();
      for (const width of [320, 390, 480, 1440]) {
        await page.setViewportSize({ width, height: width === 480 ? 320 : 900 });
        const layout = await row.evaluate((element) => {
          const table = element.closest('table')!;
          const heading = element.querySelector('h2')!.getBoundingClientRect();
          const actions = [...element.querySelectorAll('button')].map(button => button.getBoundingClientRect());
          const headers = [...table.querySelectorAll<HTMLButtonElement>('thead button')].map(button => {
            const bounds = button.getBoundingClientRect();
            const text = document.createRange();
            text.selectNode(button.firstChild!);
            const label = text.getBoundingClientRect();
            return { height: bounds.height, top: bounds.top, fits: label.left >= bounds.left - 0.5 && label.right <= bounds.right + 0.5 };
          });
          return { overflow: element.scrollWidth > element.clientWidth, cells: element.children.length,
            compactActions: actions.every(bounds => bounds.left >= heading.right - 0.5),
            actionHeights: actions.map(bounds => bounds.height), headers,
            label: element.querySelector('td')!.textContent,
            background: getComputedStyle(table.closest('section')!).backgroundColor,
          };
        });
        expect(layout.overflow, JSON.stringify(layout)).toBe(false);
        expect(layout.cells).toBe(5);
        expect(layout.background).toBe('rgba(18, 8, 48, 0.72)');
        expect(layout.actionHeights).toEqual([44, 44]);
        expect(layout.headers).toHaveLength(4);
        for (const header of layout.headers) { expect(header.height).toBeGreaterThanOrEqual(44); expect(header.fits).toBe(true); }
        if (width <= 560) {
          expect(new Set(layout.headers.map(header => Math.round(header.top))).size).toBe(1);
          expect(layout.compactActions).toBe(true);
        }
        await page.screenshot({ path: testInfo.outputPath(`directory-${language}-${width}.png`) });
      }
    });
  }

  test('sorts room columns in both directions and retains sorting across filters and refresh', async ({ browser }, testInfo) => {
    const page = await browser.newPage({ hasTouch: true, viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    try {
      const summaries: PublicRoomSummary[] = [
        { code: 'ABCDEF', name: 'Solar Arcade', matchMode: 'versus', gameMode: 'marathon', phase: 'lobby', extended: false, powers: false, playerCount: 3, spectatorCount: 0, maxPlayers: 4, maxSpectators: 5 },
        { code: 'BBCDEF', name: 'Neon Station', matchMode: 'versus', gameMode: 'marathon', phase: 'lobby', extended: false, powers: false, playerCount: 1, spectatorCount: 0, maxPlayers: 2, maxSpectators: 5 },
        { code: 'CBCDEF', name: 'Lunar Orbit', matchMode: 'coop', gameMode: 'marathon', phase: 'lobby', extended: true, powers: false, playerCount: 2, spectatorCount: 0, maxPlayers: 6, maxSpectators: 5 },
      ];
      await page.route('**/shards.json', route => route.fulfill({ json: { shards: summaries.map((_room, shard) => ({ id: shard, url: `https://s${shard}.public-rooms.test`, accepting: true })) } }));
      await page.route(/^https:\/\/s\d\.public-rooms\.test\//, route => {
        const url = new URL(route.request().url());
        const shard = Number(url.hostname[1]);
        return route.fulfill({ json: url.pathname === '/health' ? {
          ok: true, shard, version: 'dev', accepting: true, rooms: 0,
          protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION,
        } : {
          shard, protocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: NETWORK_PROTOCOL_VERSION,
          rooms: [summaries[shard]],
        } });
      });
      await browsePublic(page, 'Sorter');
      const codes = () => page.locator('[data-room-code]').evaluateAll(rows => rows.map(row => row.getAttribute('data-room-code')));
      await expect.poll(codes).toEqual(['CBCDEF', 'BBCDEF', 'ABCDEF']);
      const players = page.getByRole('button', { name: 'Sort by Players', exact: true });
      await players.click();
      await expect(players.locator('..')).toHaveAttribute('aria-sort', 'ascending');
      await expect.poll(codes).toEqual(['BBCDEF', 'CBCDEF', 'ABCDEF']);
      await players.press('Enter');
      await expect(players.locator('..')).toHaveAttribute('aria-sort', 'descending');
      await expect.poll(codes).toEqual(['ABCDEF', 'CBCDEF', 'BBCDEF']);
      await page.getByRole('combobox', { name: 'Room type', exact: true }).selectOption('versus');
      await expect.poll(codes).toEqual(['ABCDEF', 'BBCDEF']);
      await refreshPublic(page);
      await expect(players.locator('..')).toHaveAttribute('aria-sort', 'descending');
      await expect.poll(codes).toEqual(['ABCDEF', 'BBCDEF']);
      await page.getByRole('combobox', { name: 'Room type', exact: true }).selectOption('all');
      await expect.poll(codes).toEqual(['ABCDEF', 'CBCDEF', 'BBCDEF']);

      const capacity = page.getByRole('combobox', { name: 'Max players', exact: true });
      await capacity.selectOption('4');
      await expect.poll(codes).toEqual(['ABCDEF']);
      await page.getByRole('combobox', { name: 'Room type', exact: true }).selectOption('coopExtended');
      await expect(page.getByRole('heading', { name: 'No rooms match these filters', exact: true })).toBeVisible();
      await capacity.selectOption('6');
      await expect.poll(codes).toEqual(['CBCDEF']);
      await refreshPublic(page);
      await expect(capacity).toHaveValue('6');
      await expect(players.locator('..')).toHaveAttribute('aria-sort', 'descending');
      await page.getByRole('combobox', { name: 'Room type', exact: true }).selectOption('all');
      await capacity.selectOption('2');
      await expect.poll(codes).toEqual(['BBCDEF']);
      await capacity.selectOption('5');
      await expect(page.locator('[data-room-code]')).toHaveCount(0);
      await capacity.selectOption('all');
      await expect.poll(codes).toEqual(['ABCDEF', 'CBCDEF', 'BBCDEF']);

      const pingValues = () => page.locator('[data-room-code] td:nth-child(4)').allTextContents()
        .then(values => values.map(value => Number(value.trim().split(' ')[0])));
      const ping = page.getByRole('button', { name: 'Sort by Ping', exact: true });
      await ping.click();
      await expect(ping.locator('..')).toHaveAttribute('aria-sort', 'ascending');
      const ascending = await pingValues();
      expect(ascending).toEqual([...ascending].sort((left, right) => left - right));
      await ping.click();
      await expect(ping.locator('..')).toHaveAttribute('aria-sort', 'descending');
      const descending = await pingValues();
      expect(descending).toEqual([...descending].sort((left, right) => right - left));
      await page.screenshot({ path: testInfo.outputPath('public-rooms-sorting-1440.png') });

      for (const width of [768, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(page.getByRole('combobox', { name: 'Sort by', exact: true })).toHaveCount(0);
        for (const column of ['Room', 'Type', 'Players', 'Ping']) {
          const header = page.getByRole('button', { name: `Sort by ${column}`, exact: true });
          await expect(header).toBeInViewport();
          await expect(header).toHaveText(column);
          const bounds = (await header.boundingBox())!;
          expect(bounds.height).toBeGreaterThanOrEqual(44);
          expect(bounds.x).toBeGreaterThanOrEqual(0);
          expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
          expect(await header.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        }
        await players.tap();
        await expect(players.locator('..')).toHaveAttribute('aria-sort', 'ascending');
        await expect.poll(codes).toEqual(['BBCDEF', 'CBCDEF', 'ABCDEF']);
        await players.tap();
        await expect(players.locator('..')).toHaveAttribute('aria-sort', 'descending');
        await expect.poll(codes).toEqual(['ABCDEF', 'CBCDEF', 'BBCDEF']);
        await refreshPublic(page);
        await expect(players.locator('..')).toHaveAttribute('aria-sort', 'descending');
        await expect.poll(codes).toEqual(['ABCDEF', 'CBCDEF', 'BBCDEF']);
        await ping.tap();
        await expect(ping.locator('..')).toHaveAttribute('aria-sort', 'ascending');
        const mobileAscending = await pingValues();
        expect(mobileAscending).toEqual([...mobileAscending].sort((left, right) => left - right));
        await ping.tap();
        await expect(ping.locator('..')).toHaveAttribute('aria-sort', 'descending');
        const mobileDescending = await pingValues();
        expect(mobileDescending).toEqual([...mobileDescending].sort((left, right) => right - left));
        expect(await page.locator('table').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`public-rooms-sorting-${width}.png`) });
      }
    } finally { await page.close(); }
  });

  test('lists named public rooms, filters every room type, and fits desktop and narrow mobile screens', async ({ browser }, testInfo) => {
    const pages: Page[] = [];
    const variants = [
      { label: 'Versus', value: 'versus' },
      { label: 'Versus War', value: 'versusWar' },
      { label: 'Versus War: Powers', value: 'versusWarPowers' },
      { label: 'Co-op', value: 'coop' },
      { label: 'Co-op Wide', value: 'coopExtended' },
      { label: 'Team War 2v2', value: 'teamWar' },
    ];
    try {
      const listings: Array<{ code: string; name: string; type: string }> = [];
      for (const [index, variant] of variants.entries()) {
        const owner = await browser.newPage();
        pages.push(owner);
        const code = await host(owner, `PubHost${index}`, false, 'public');
        await owner.getByRole('button', { name: variant.label, exact: true }).click();
        await expect(owner.getByRole('button', { name: variant.label, exact: true })).toHaveAttribute('aria-pressed', 'true');
        const name = await owner.locator('h2').innerText();
        expect(name).toMatch(/^[A-Za-z]+ [A-Za-z]+(?: \d+)?$/);
        expect(await owner.getByRole('textbox').count()).toBe(0);
        listings.push({ code, name, type: variant.value });
      }
      expect(new Set(listings.map((entry) => entry.name)).size).toBe(listings.length);
      const privateOwner = await browser.newPage();
      pages.push(privateOwner);
      const privateCode = await host(privateOwner, 'PrivHost');
      const viewer = await browser.newPage();
      pages.push(viewer);
      await browsePublic(viewer, 'Browser');
      for (const listing of listings) {
        const row = viewer.locator(`[data-room-code="${listing.code}"]`);
        await expect(row.getByRole('heading', { name: listing.name, exact: true })).toBeVisible();
        await expect(row.getByText(/Shard #|\d+\/\d+ watching|\d+ open/)).toHaveCount(0);
        await expect(row.getByText(/^\d+ ms$/)).toBeVisible();
        await expect(row.getByRole('button', { name: /^Join / })).toBeEnabled();
      }
      await expect(viewer.locator(`[data-room-code="${privateCode}"]`)).toHaveCount(0);
      for (const listing of listings) {
        await viewer.getByLabel('Room type', { exact: true }).selectOption(listing.type);
        await expect(viewer.locator('[data-room-code]')).toHaveCount(1);
        await expect(viewer.locator(`[data-room-code="${listing.code}"]`)).toBeVisible();
      }
      await viewer.getByLabel('Room type', { exact: true }).selectOption('solo');
      await expect(viewer.getByRole('heading', { name: 'No rooms match these filters' })).toBeVisible();
      await viewer.getByLabel('Room type', { exact: true }).selectOption('all');
      for (const width of [1440, 390, 320]) {
        await viewer.setViewportSize({ width, height: 900 });
        await expect.poll(() => viewer.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        for (const row of await viewer.locator('[data-room-code]').all()) {
          expect(await row.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        }
        await viewer.screenshot({ path: testInfo.outputPath(`public-rooms-${width}.png`) });
      }
      await viewer.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(viewer.getByRole('heading', { name: 'Multiplayer', exact: true })).toBeVisible();
      await viewer.getByRole('button', { name: 'Back', exact: true }).click();
      await viewer.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: 'Offline', exact: true }).click();
      await expect(viewer.getByRole('heading', { name: 'Neonfall' })).toBeVisible();
    } finally { for (const page of pages) await page.close(); }
  });

  test('joins or watches explicitly, kicks players and spectators, and blocks manual rejoining', async ({ browser }, testInfo) => {
    const owner = await browser.newPage({ viewport: { width: 320, height: 900 } });
    const player = await browser.newPage();
    const watcher = await browser.newPage();
    try {
      const code = await host(owner, 'KickHost', false, 'public');
      const name = await owner.locator('h2').innerText();
      await browsePublic(player, 'KickPlayer');
      await player.locator(`[data-room-code="${code}"]`).getByRole('button', { name: /^Join / }).click();
      await expect(player.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
      await expect(player.getByRole('button', { name: /^Kick / })).toHaveCount(0);
      await browsePublic(watcher, 'KickWatch');
      await watcher.locator(`[data-room-code="${code}"]`).getByRole('button', { name: /^Watch / }).click();
      await expect(watcher.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
      await expect(watcher.getByRole('button', { name: 'Ready', exact: true })).toHaveCount(0);
      await owner.bringToFront();
      const kick = owner.getByRole('button', { name: `Kick ${guestTag('KickPlayer')}`, exact: true });
      await kick.click();
      await expect(owner.getByRole('dialog').getByRole('button', { name: 'Cancel' })).toBeFocused();
      await owner.keyboard.press('Escape');
      await expect(kick).toBeFocused();
      await kick.click();
      await owner.screenshot({ path: testInfo.outputPath('public-kick-confirmation-320.png') });
      await owner.getByRole('dialog').getByRole('button', { name: 'Kick player', exact: true }).click();
      await expect(player.getByRole('heading', { name: 'Public Rooms', exact: true })).toBeVisible();
      await expect(player.getByRole('alert')).toContainText('cannot rejoin');
      await expect(owner.getByRole('button', { name: `Kick ${guestTag('KickPlayer')}`, exact: true })).toHaveCount(0);
      await owner.getByRole('button', { name: `Kick ${guestTag('KickWatch')}`, exact: true }).click();
      await owner.getByRole('dialog').getByRole('button', { name: 'Kick player', exact: true }).click();
      await expect(watcher.getByRole('heading', { name: 'Public Rooms', exact: true })).toBeVisible();
      await expect(watcher.getByRole('alert')).toContainText('cannot rejoin');
      await player.bringToFront();
      await refreshPublic(player);
      await player.locator(`[data-room-code="${code}"]`).getByRole('button', { name: /^Join / }).click();
      await expect(player.getByRole('alert')).toContainText('cannot rejoin');
      await expect(player.getByRole('heading', { name: 'Lobby', exact: true })).toHaveCount(0);
      await owner.bringToFront();
      await expect(owner.getByRole('heading', { name, exact: true })).toBeVisible();
      await owner.screenshot({ path: testInfo.outputPath('public-lobby-320.png') });
    } finally { await owner.close(); await player.close(); await watcher.close(); }
  });

  test('rejects a stale playing-seat join and still offers Watch for a full or running room', async ({ browser }, testInfo) => {
    const owner = await browser.newPage();
    const viewer = await browser.newPage();
    const observer = await browser.newPage();
    try {
      const code = await host(owner, 'FullHost', false, 'public');
      await browsePublic(viewer, 'Viewer');
      const row = viewer.locator(`[data-room-code="${code}"]`);
      await expect(row.getByRole('button', { name: /^Join / })).toBeEnabled();
      await owner.bringToFront();
      for (let count = 0; count < 5; count++) {
        await owner.getByRole('button', { name: 'Add Normal bot', exact: true }).click();
        await expect(owner.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(count + 1);
      }
      await row.getByRole('button', { name: /^Join / }).dispatchEvent('click');
      await expect(viewer.getByRole('alert')).toContainText('no free playing seats');
      await expect(viewer.getByRole('heading', { name: 'Lobby', exact: true })).toHaveCount(0);
      await readyPlayer(owner);
      await expect(owner.getByRole('button', { name: 'Start match', exact: true })).toBeDisabled();
      await join(observer, 'Observer', code);
      await expect(observer.getByText('Watching 1 / 5', { exact: true })).toBeVisible();
      await expect(observer.getByRole('button', { name: 'Ready', exact: true })).toHaveCount(0);
      await startRoom(owner);
      await waitForPiece(owner);
      await refreshPublic(viewer);
      await expect(row.getByRole('button', { name: /^Join / })).toBeDisabled();
      await expect(row.getByRole('button', { name: /^Watch / })).toBeEnabled();
      await row.getByRole('button', { name: /^Watch / }).click();
      await waitForPiece(viewer);
      await expect(viewer.locator('canvas')).toBeVisible();
      expect((await readMatch(viewer))!.localBoardIndex).toBe(-1);
      await expect.poll(() => viewer.locator('canvas').evaluate((canvas) => {
        if (!(canvas instanceof HTMLCanvasElement)) throw new Error('Expected the gameplay canvas');
        const context = canvas.getContext('2d')!;
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let bright = 0;
        for (let offset = 0; offset < pixels.length; offset += 4) {
          if (pixels[offset + 3] > 0 && Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]) > 160) bright++;
        }
        return bright;
      })).toBeGreaterThan(100);
      await viewer.screenshot({ path: testInfo.outputPath('public-watching-canvas.png') });
      await expect(viewer.getByRole('button', { name: /^Kick / })).toHaveCount(0);
    } finally { await owner.close(); await viewer.close(); await observer.close(); }
  });

  test('private room kicks preserve code-only privacy and block a renamed browser identity', async ({ browser }) => {
    const owner = await browser.newPage();
    const guest = await browser.newPage();
    try {
      const code = await host(owner, 'PrivOwner');
      await join(guest, 'PrivGuest', code);
      await owner.bringToFront();
      await owner.getByRole('button', { name: `Kick ${guestTag('PrivGuest')}`, exact: true }).click();
      await owner.getByRole('dialog').getByRole('button', { name: 'Kick player', exact: true }).click();
      await expect(guest.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
      await expect(guest.getByRole('alert')).toContainText('cannot rejoin');
      await guest.bringToFront();
      await climbToMainMenu(guest);
      await setGuestGamerTag(guest, 'AnotherTag');
      await guest.getByRole('button', { name: /Multiplayer/ }).click();
      await guest.getByRole('button', { name: /^Online/ }).click();
      await guest.locator('#code').fill(code);
      await guest.getByRole('button', { name: 'Join', exact: true }).click();
      await expect(guest.getByRole('alert')).toContainText('cannot rejoin');
      await expect(owner.getByRole('button', { name: /^Kick / })).toHaveCount(0);
    } finally { await owner.close(); await guest.close(); }
  });

  test('shows results from healthy shards when another shard is unavailable', async ({ browser }) => {
    const owner = await browser.newPage();
    const viewer = await browser.newPage();
    try {
      const code = await host(owner, 'ShardHost', false, 'public');
      await viewer.route('**/shards.json', (route) => route.fulfill({ json: { shards: [
        { id: 0, url: BACKEND_URL, accepting: true }, { id: 1, url: 'https://unavailable.example', accepting: false },
      ] } }));
      await viewer.route('https://unavailable.example/**', (route) => route.abort('failed'));
      await browsePublic(viewer, 'Viewer');
      await expect(viewer.locator(`[data-room-code="${code}"]`)).toBeVisible();
      await expect(viewer.getByText('Unavailable shards: #1. Other results are shown.', { exact: true })).toBeVisible();
      await expect(viewer.getByRole('status')).toContainText('1/2 shards');
    } finally { await owner.close(); await viewer.close(); }
  });
});

declare global {
  interface Window {
    __rotationSocket?: WebSocket;
    __roomPresence: {
      dropPongs: boolean;
      holdReconnect: boolean;
      markers: { x: number; y: number }[];
      markerCount: number;
      banners: number;
      effectsPending: number;
      renderedTick: number;
    };
  }
}

async function observeRoomPresence(page: Page): Promise<void> {
  await page.addInitScript((backend) => {
    window.__roomPresence = { dropPongs: false, holdReconnect: false, markers: [], markerCount: 0, banners: 0,
      effectsPending: 0, renderedTick: -1 };
    const socketOrigin = backend.replace(/^http/, 'ws');
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (this.url.startsWith(socketOrigin)) {
          window.__rotationSocket = this;
          this.addEventListener('open', () => {
            if (window.__roomPresence.holdReconnect) this.close();
          });
        }
      }
      override send(data: Parameters<WebSocket['send']>[0]): void {
        if (!this.url.startsWith(socketOrigin) || !window.__roomPresence.dropPongs || !ArrayBuffer.isView(data)) {
          super.send(data);
          return;
        }
        // Frames are deflated, so only an asynchronous inflate can tell a pong apart; nothing else is sent meanwhile.
        void new Response(new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text()
          .then((text) => { if ((JSON.parse(text) as { type?: string }).type !== 'pong') super.send(data); });
      }
    };
    const arc = CanvasRenderingContext2D.prototype.arc;
    CanvasRenderingContext2D.prototype.arc = function (...args) {
      if (args[2] === 0.72 && this.canvas.isConnected) {
        const transform = this.getTransform();
        const probe = window.__roomPresence;
        probe.markerCount++;
        probe.markers.push({
          x: transform.a * 0.5 + transform.c * 0.13 + transform.e,
          y: transform.b * 0.5 + transform.d * 0.13 + transform.f,
        });
        if (probe.markers.length > 16) probe.markers.shift();
      }
      arc.apply(this, args);
    };
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      if (args[0] === 'DISCONNECTED') window.__roomPresence.banners++;
      fillText.apply(this, args);
    };
  }, BACKEND_URL);
}

for (const architect of [false, true]) for (const scenario of [
  { mode: 'Co-op', key: 'coop', width: 320, substitute: true, departure: 'leave', account: 'host' },
  { mode: 'Co-op Wide', key: 'wide', width: 390, substitute: true, departure: 'browser', account: 'guest' },
  { mode: 'Team War 2v2', key: 'team', width: 1440, substitute: true, departure: 'heartbeat', account: null },
  { mode: 'Versus', key: 'versus', width: 320, substitute: false, departure: 'leave', account: null },
  { mode: 'Versus War', key: 'war', width: 390, substitute: false, departure: 'browser', account: null },
  { mode: 'Versus War: Powers', key: 'powers', width: 1440, substitute: false, departure: 'leave', account: null },
] as const) {
  if (architect && !scenario.substitute) continue;
  test(`${architect ? 'Architect ' : ''}online recovery ${scenario.key} preserves the seat and unobstructed pieces at ${scenario.width}px`,
    { tag: '@real-countdown' }, async ({ page, browser }, testInfo) => {
      await page.setViewportSize({ width: scenario.width, height: 900 });
      let guestContext = await browser.newContext({ serviceWorkers: 'block' });
      let guest = await guestContext.newPage();
      const teammates: Page[] = [];
      try {
        await observeRoomPresence(page);
        await observeRoomPresence(guest);
        if (scenario.account) {
          const accountPage = scenario.account === 'host' ? page : guest;
          await openApp(accountPage);
          await enableOnline(accountPage);
          await signIn(accountPage, testInfo.testId);
        }
        const code = await host(page, 'RecHost', true, scenario.key === 'wide' ? 'public' : 'private');
        await join(guest, 'ReturnPil', code, true);
        await page.getByRole('button', { name: scenario.mode, exact: true }).click();
        await expect(page.getByRole('button', { name: scenario.mode, exact: true })).toHaveAttribute('aria-pressed', 'true');
        if (architect || scenario.account !== 'host') {
          const mode = architect ? 'Architect' : 'Chill';
          await page.getByRole('button', { name: mode, exact: true }).click();
          await expect(page.getByRole('button', { name: mode, exact: true })).toHaveAttribute('aria-pressed', 'true');
        }
        if (scenario.key === 'team') {
          for (const name of ['TeamPartnr', 'OtherPartn']) {
            const teammate = await (await browser.newContext({ serviceWorkers: 'block' })).newPage();
            teammates.push(teammate);
            await join(teammate, name, code);
          }
          await page.getByRole('combobox', { name: 'Team A, lane 2', exact: true }).selectOption('2');
          await expect(guest.getByRole('combobox', { name: 'Team B, lane 1', exact: true })).toHaveValue('1');
        }
        await startRoom(page, [guest, ...teammates]);
        await waitForPiece(guest);
        const playerId = await guest.evaluate(() => window.__neonfall!.localPlayerId!);
        const pilotState = () => page.evaluate((id) => {
          const snapshot = window.__neonfall!.snapshot!;
          const board = snapshot.boards.find((entry) => entry.players.some((player) => player.id === id))!;
          const player = board.players.find((entry) => entry.id === id)!;
          const pilot = board.pilots.find((entry) => entry.playerId === id)!;
          return { matchId: snapshot.matchId, tick: snapshot.tick, boardId: board.boardId,
            player, active: pilot.active, hold: pilot.hold, stats: pilot.stats, status: board.status };
        }, playerId);
        const initial = await pilotState();
        await page.bringToFront();
        await page.evaluate(async () => {
          const effectPath = '/src/render/canvas2d/effects.ts';
          const rendererPath = '/src/render/canvas2d/Canvas2DRenderer.ts';
          const { EffectState }: typeof EffectsModule = await import(effectPath);
          const { Canvas2DRenderer }: typeof CanvasModule = await import(rendererPath);
          const pending = new Set<InstanceType<typeof EffectState>>();
          const update = EffectState.prototype.update;
          EffectState.prototype.update = function (delta) {
            update.call(this, delta);
            if (this.shakeLife > 0 || this.pulse > 0 || this.surge > 0 ||
              this.flashes.length > 0 || this.trails.length > 0 || this.particles.length > 0) pending.add(this);
            else pending.delete(this);
          };
          const render = Canvas2DRenderer.prototype.render;
          Canvas2DRenderer.prototype.render = function (frame) {
            render.call(this, frame);
            window.__roomPresence.effectsPending = pending.size;
            window.__roomPresence.renderedTick = frame.boards[0]?.snapshot.tick ?? -1;
          };
        });
        await dropPiece(page);
        const layout = await expectGameplayHeader(page);
        const well = layout.boards[0]!;
        const stackCell = await page.evaluate(() => {
          const snapshot = window.__neonfall!.snapshot!;
          const board = snapshot.boards[0];
          const index = Object.values(board.cells).findIndex((value) => value !== 0);
          return { tick: snapshot.tick, x: index % board.dimensions.width,
            y: Math.floor(index / board.dimensions.width) - board.dimensions.visibleTop };
        });
        expect(stackCell.y).toBeGreaterThanOrEqual(0);
        await expect.poll(() => page.evaluate((tick) => window.__roomPresence.renderedTick >= tick &&
          window.__roomPresence.effectsPending === 0, stackCell.tick),
        { message: 'locked-cell baseline waits for a painted frame without drop effects' }).toBe(true);
        const stackPixel = () => page.locator('canvas').evaluate((element, point) => {
          const canvas = element as HTMLCanvasElement;
          const scale = canvas.width / Math.floor(canvas.getBoundingClientRect().width);
          return [...canvas.getContext('2d')!.getImageData(Math.floor(point.x * scale), Math.floor(point.y * scale), 1, 1).data].slice(0, 3);
        }, { x: well.well.x + (stackCell.x + 0.5) * well.cell, y: well.well.y + (stackCell.y + 0.5) * well.cell });
        const beforePixel = await stackPixel();
        const storage = await guestContext.storageState();
        if (scenario.departure === 'leave') {
          await guest.getByRole('button', { name: 'Menu', exact: true }).click();
          await guest.getByRole('button', { name: 'Leave match', exact: true }).click();
          await guest.getByRole('button', { name: 'Leave', exact: true }).click();
        } else if (scenario.departure === 'browser') {
          await guestContext.close();
        } else {
          await guest.evaluate(() => {
            window.__roomPresence.dropPongs = true;
            window.__roomPresence.holdReconnect = true;
          });
        }
        await page.bringToFront();
        await expect.poll(async () => (await pilotState()).player.connected, { timeout: 7_000 }).toBe(false);
        const away = await pilotState();
        // A signed-in returning pilot shows its account tag; a guest shows the guest marker.
        const shownName = scenario.account === 'guest' ? initial.player.name : guestTag(initial.player.name);
        const name = page.getByText(shownName, { exact: true }).locator('..');
        await expect(name.getByLabel('Disconnected', { exact: true })).toBeVisible();
        const afterPixel = await stackPixel();
        for (let channel = 0; channel < 3; channel++) expect(Math.abs(afterPixel[channel] - beforePixel[channel]),
          `Locked cell ${stackCell.x},${stackCell.y}: ${beforePixel.join(',')} -> ${afterPixel.join(',')}`).toBeLessThanOrEqual(5);
        await expect.poll(() => page.evaluate(() => {
          const probe = window.__roomPresence;
          const point = probe.markers.at(-1);
          const canvas = document.querySelector('canvas')!;
          if (!point) return false;
          const x = Math.max(1, Math.min(canvas.width - 2, Math.round(point.x)));
          const y = Math.max(1, Math.min(canvas.height - 2, Math.round(point.y)));
          const pixels = canvas.getContext('2d')!.getImageData(x - 1, y - 1, 3, 3).data;
          return pixels.some((_, index) => index % 4 === 0 &&
            Math.min(pixels[index], pixels[index + 1], pixels[index + 2]) > 110);
        })).toBe(true);
        expect(await page.evaluate(() => window.__roomPresence.banners)).toBe(0);
        await page.screenshot({ path: testInfo.outputPath(`absent-piece-${scenario.key}-${scenario.width}.png`) });
        if (scenario.substitute) {
          await expect(name.getByLabel('CPU substitute (Normal)', { exact: true })).toBeVisible({ timeout: 7_000 });
          await expect.poll(async () => {
            const current = await pilotState();
            return current.stats.score > initial.stats.score || current.hold !== initial.hold ||
              (current.active !== null &&
                (current.active.x !== initial.active?.x || current.active.rotation !== initial.active?.rotation));
          }, { timeout: 6_000 }).toBe(true);
          expect((await pilotState()).player.bot).toBeUndefined();
          expect((await pilotState()).player.connected).toBe(false);
        } else {
          await expect.poll(async () => (await pilotState()).tick, { timeout: 7_000 }).toBeGreaterThan(away.tick + 300);
          const untouched = await pilotState();
          expect(untouched.player.substituteBot).toBeUndefined();
          expect(untouched.player.botAssisted).toBeUndefined();
          // No input reached the board: drops would score, and a pilot moves or turns its piece.
          expect(untouched.stats.score).toBe(initial.stats.score);
          if (untouched.stats.piecesPlaced === initial.stats.piecesPlaced) {
            expect(untouched.active?.x).toBe(initial.active?.x);
            expect(untouched.active?.rotation).toBe(initial.active?.rotation);
            expect(untouched.active!.y).toBeGreaterThan(initial.active!.y);
          } else {
            // Level 1 gravity lands the opening piece about 21 seconds after spawning, which a slow run can reach.
            expect(untouched.stats.piecesPlaced).toBe(initial.stats.piecesPlaced + 1);
            expect(untouched.active?.rotation).toBe(0);
          }
          await expect(name.getByLabel('CPU substitute (Normal)', { exact: true })).toHaveCount(0);
        }
        if (scenario.departure === 'heartbeat') {
          await guest.evaluate(() => {
            window.__roomPresence.dropPongs = false;
            window.__roomPresence.holdReconnect = false;
          });
        } else {
          if (scenario.departure === 'browser') {
            guestContext = await browser.newContext({ serviceWorkers: 'block', storageState: storage });
            guest = await guestContext.newPage();
            await observeRoomPresence(guest);
          }
          await openOnline(guest, 'ReturnPil', true);
          const rejoin = guest.getByRole('button', { name: 'Rejoin room', exact: true });
          await expect(rejoin).toBeEnabled();
          expect((await rejoin.boundingBox())!.height).toBeGreaterThanOrEqual(44);
          expect(await guest.evaluate(() => window.__rotationSocket)).toBeUndefined();
          await rejoin.focus();
          await guest.keyboard.press('Enter');
        }
        await expect.poll(async () => (await pilotState()).player.connected, { timeout: 10_000 }).toBe(true);
        await waitForPiece(guest);
        expect(await guest.evaluate(() => window.__neonfall!.localPlayerId)).toBe(playerId);
        const returned = await pilotState();
        expect(returned.matchId).toBe(initial.matchId);
        expect(returned.boardId).toBe(initial.boardId);
        expect(returned.player.name).toBe(initial.player.name);
        expect(returned.player.seat).toBe(initial.player.seat);
        expect(returned.player.botAssisted === true).toBe(scenario.substitute);
        expect(returned.player.substituteBot).toBeUndefined();
        expect(returned.tick).toBeGreaterThan(initial.tick);
        await expect(name.getByLabel('Disconnected', { exact: true })).toHaveCount(0);
        await expect(name.getByLabel('CPU substitute (Normal)', { exact: true })).toHaveCount(0);
        await guest.bringToFront();
        await dropPiece(guest, { playerId, key: 'Space' });
        await expect.poll(async () => (await pilotState()).stats.piecesPlaced).toBeGreaterThan(returned.stats.piecesPlaced);
        await expectCanvasPixels(guest);
        await page.bringToFront();
        expect(await page.evaluate(() => new Promise<boolean>((resolve) => requestAnimationFrame(() => {
          const before = window.__roomPresence.markerCount;
          requestAnimationFrame(() => resolve(window.__roomPresence.markerCount === before));
        })))).toBe(true);
        await expectGameplayHeader(page);
        if (architect) await expectArchitectWells(page);
        if (scenario.account === 'host') {
          for (const participant of [page, guest]) {
            await participant.getByRole('button', { name: 'Menu', exact: true }).dispatchEvent('click');
            await expect(participant.getByRole('heading', { name: 'Match menu', exact: true })).toHaveAccessibleDescription('Unranked: a CPU substitute was used in this round.');
            await participant.getByRole('button', { name: 'Back to match', exact: true }).dispatchEvent('click');
          }
          await finishMatch(page);
          await expect(page.getByText('CPU substitute used. This round is unranked.', { exact: true })).toBeVisible();
          await expect(page.locator('[data-leaderboard]')).toHaveAttribute('data-leaderboard', 'unranked');
          const response = await page.request.get(`${BACKEND_URL}/account/leaderboard?mode=${architect ? 'architect' : 'marathon'}&scope=coopStandard`,
            { headers: await accountHeaders(page) });
          expect(response.ok()).toBe(true);
          expect(((await response.json()) as LeaderboardPage).entries.some((entry) => entry.isMine)).toBe(false);
        }
      } finally {
        await closeOnlineParticipants([guest, ...teammates]);
      }
    });
}

test('online recovery replaces the old tab without automatic seat stealing', { tag: '@real-countdown' }, async ({ page, browser }) => {
  const keeper = await browser.newPage({ serviceWorkers: 'block' });
  let oldJoins = 0;
  observeClientFrames(page, (message, url) => {
    if (url.startsWith(BACKEND_URL.replace(/^http/, 'ws')) && message.type === 'join') oldJoins++;
  });
  try {
    const code = await host(keeper, 'RoomKeeper');
    await join(page, 'OrigPilot', code, true);
    await startRoom(keeper, [page]);
    await waitForPiece(page);
    const matchId = await page.evaluate(() => window.__neonfall!.snapshot!.matchId);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Neonfall', exact: true })).toBeVisible();
    expect(oldJoins).toBe(1);
    await openOnline(page, 'OrigPilot', true);
    await page.getByRole('button', { name: 'Rejoin room', exact: true }).click();
    await waitForPiece(page);
    expect(oldJoins).toBe(2);
    const replacement = await page.context().newPage();
    await openOnline(replacement, 'AnotherTag', true);
    await replacement.getByRole('button', { name: 'Rejoin room', exact: true }).click();
    await waitForPiece(replacement);
    await expect(page.getByRole('alert')).toHaveText('This seat was rejoined in another tab.');
    expect(await replacement.evaluate(() => window.__neonfall!.localPlayerId)).toBe('p2');
    expect(await replacement.evaluate(() => window.__neonfall!.snapshot!.matchId)).toBe(matchId);
    const tick = await replacement.evaluate(() => window.__neonfall!.snapshot!.tick);
    await dropPiece(replacement, { playerId: 'p2', key: 'Space' });
    await expect.poll(() => replacement.evaluate(() => window.__neonfall!.snapshot!.tick)).toBeGreaterThan(tick + 90);
    expect(oldJoins).toBe(2);
    expect(await replacement.evaluate(() => window.__neonfall!.snapshot!.boards[1].players[0].name)).toBe(anonTagFor('OrigPilot'));
    await expect(page.getByRole('button', { name: 'Rejoin room', exact: true })).toBeEnabled();
    await expectCanvasPixels(replacement);
  } finally { await keeper.close(); }
});

test('online recovery does not advertise a saved seat for a one-player online round', { tag: '@real-countdown' }, async ({ page, browser }) => {
  const watcher = await browser.newPage({ serviceWorkers: 'block' });
  try {
    const code = await host(page, 'SoloHost', true);
    await join(watcher, 'SoloWatch', code);
    await watcher.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(watcher.getByText('Watching 1 / 5', { exact: true })).toBeVisible();
    await startRoom(page);
    await waitForPiece(page);
    expect(await page.evaluate(() => window.__neonfall!.snapshot!.matchMode)).toBe('solo');
    expect(await page.evaluate(() => localStorage.getItem('neonfall.room-resume.v1'))).toBeNull();
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.getByRole('button', { name: 'Leave match', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Leave the match?', exact: true })).toBeVisible();
    await expect(page.getByText(/Rejoin from Online Play|last human leaving/i)).toHaveCount(0);
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await openOnline(page, 'SoloHost');
    await expect(page.getByRole('button', { name: 'Rejoin room', exact: true })).toHaveCount(0);
  } finally { await watcher.close(); }
});

test('leaving a hosted lobby returns to Host a room, and Back climbs one level at a time to the main screen', async ({ page }) => {
  await host(page, 'StackHost');
  const url = page.url();
  await page.getByRole('button', { name: 'Leave', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Host a room', exact: true })).toBeVisible();
  await pressSystemBack(page);
  await expect(page.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
  await pressSystemBack(page);
  await expect(page.getByRole('heading', { name: 'Multiplayer', exact: true })).toBeVisible();
  await pressSystemBack(page);
  const singlePlayer = page.getByRole('button', { name: /Single Player/ });
  await expect(singlePlayer).toBeVisible();
  // Nothing is left behind the main screen, so Back stays there.
  await pressSystemBack(page);
  await expect(singlePlayer).toBeVisible();
  expect(page.url()).toBe(url);
});

test('an invite link brings an Offline guest to Online Play with the code ready, and joins only on request', async ({ page, browser }) => {
  await page.addInitScript(() => {
    const captured = { copied: [] as string[], shared: [] as ShareData[] };
    Object.assign(window, { __invite: captured });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { captured.copied.push(text); } } });
    Object.defineProperty(navigator, 'share', { configurable: true, value: async (data: ShareData) => { captured.shared.push(data); } });
  });
  const code = await host(page, 'InviteHost');
  const link = `${new URL(page.url()).origin}/?join=${code}`;
  const captured = () => page.evaluate(() => (window as unknown as { __invite: { copied: string[]; shared: ShareData[] } }).__invite);
  await page.getByRole('button', { name: 'Copy invite link', exact: true }).click();
  await expect(page.getByText('Invite link copied', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await expect.poll(async () => (await captured()).shared.length).toBe(1);
  const { copied, shared } = await captured();
  expect(copied).toEqual([link]);
  expect(shared[0]).toMatchObject({ url: link, text: `Join my Neonfall room ${code}` });
  await page.evaluate(() => Object.defineProperty(navigator, 'share', {
    configurable: true, value: () => Promise.reject(new DOMException('Needs activation', 'NotAllowedError')),
  }));
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(page.getByText('Share needs a tap or click. Copy invite link works from a controller.', { exact: true })).toBeVisible();
  for (const name of ['Copy invite link', 'Share']) {
    expect((await page.getByRole('button', { name, exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }

  const guest = await browser.newPage({ serviceWorkers: 'block' });
  try {
    await guest.goto(`/?e2e=1&renderer=null&join=${code.toLowerCase()}`);
    const dialog = guest.getByRole('dialog');
    await expect(dialog.getByText(`Go online to join room ${code}.`, { exact: true })).toBeVisible();
    const address = new URL(guest.url());
    expect(address.searchParams.has('join')).toBe(false);
    expect(address.searchParams.get('e2e')).toBe('1');
    await expect(dialog.locator('[data-guest-preview]')).toHaveText(/^~Anon-\d{5}$/);
    await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(guest.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
    await expect(guest.locator('#code')).toHaveValue(code);
    await expect(guest.getByText(`You were invited to room ${code}.`, { exact: true })).toBeVisible();
    const joinButton = guest.getByRole('button', { name: 'Join', exact: true });
    await expect(joinButton).toBeFocused();
    await expect(page.getByText('Players 1 / 6', { exact: true })).toBeVisible();
    await guest.keyboard.press('Enter');
    await expect(guest.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
    await expect(page.getByText('Players 2 / 6', { exact: true })).toBeVisible();

    await guest.getByRole('button', { name: 'Leave', exact: true }).click();
    await expect(guest.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
    await expect(guest.locator('#code')).toHaveValue('');
    await expect(guest.locator('[data-invite]')).toHaveCount(0);
    await guest.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(guest.getByRole('group', { name: 'Connection mode' })).toBeVisible();
    await guest.reload();
    await expect(guest.getByRole('group', { name: 'Connection mode' })).toBeVisible();
    await expect(guest.getByRole('dialog')).toHaveCount(0);
    await expect(guest.locator('#code')).toHaveCount(0);
  } finally { await guest.close(); }
});

test('a malformed invite link is dropped from the address and changes nothing', async ({ page }) => {
  await page.goto('/?e2e=1&renderer=null&join=I0I0I0');
  await expect(page.getByRole('group', { name: 'Connection mode' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: 'Offline', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(new URL(page.url()).searchParams.has('join')).toBe(false);
});

test('the browser Back button leaves the lobby and opens the online menu without pausing the match', async ({ page, browser }) => {
  const guest = await browser.newPage({ serviceWorkers: 'block' });
  try {
    const code = await host(page, 'BackHost');
    await join(guest, 'BackGuest', code);
    await expect(page.getByText('Players 2 / 6', { exact: true })).toBeVisible();
    await pressSystemBack(guest);
    await expect(guest.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
    await expect(page.getByText('Players 1 / 6', { exact: true })).toBeVisible();

    await join(guest, 'BackGuest', code);
    await guest.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(guest.getByText('Watching 1 / 5', { exact: true })).toBeVisible();
    await startRoom(page);
    await waitForPiece(page);
    const tick = () => page.evaluate(() => window.__neonfall!.snapshot!.tick);
    const leaveMatch = page.getByRole('button', { name: 'Leave match', exact: true });
    await pressSystemBack(page);
    await expect(leaveMatch).toBeVisible();
    const opened = await tick();
    await expect.poll(tick).toBeGreaterThan(opened + 30);
    await pressSystemBack(page);
    await expect(leaveMatch).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();

    await pressSystemBack(page);
    await leaveMatch.click();
    const confirm = page.getByRole('heading', { name: 'Leave the match?', exact: true });
    await expect(confirm).toBeVisible();
    await pressSystemBack(page);
    await expect(confirm).toHaveCount(0);
    expect(await page.evaluate(() => window.__neonfall!.snapshot!.finished)).toBe(false);
    await expect(page.locator('body')).not.toHaveAttribute('data-gamepad', 'true');
  } finally { await guest.close(); }
});

test('online recovery keeps a watcher-hosted cooperative round but closes it with the last human', { tag: '@real-countdown' }, async ({ page, browser }, testInfo) => {
  const peer = await browser.newPage({ serviceWorkers: 'block' });
  const watcher = await browser.newPage({ viewport: { width: 844, height: 390 }, serviceWorkers: 'block' });
  try {
    await observeRoomPresence(watcher);
    const code = await host(page, 'OrigHost', false, 'public');
    await join(peer, 'OtherPilot', code);
    await join(watcher, 'RoomWatch', code, true);
    await page.getByRole('button', { name: 'Co-op', exact: true }).click();
    await watcher.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(watcher.getByText('Watching 1 / 5', { exact: true })).toBeVisible();
    await startRoom(page, [peer]);
    await waitForPiece(page);
    await peer.close();
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.getByRole('button', { name: 'Leave match', exact: true }).click();
    await page.getByRole('button', { name: 'Leave', exact: true }).click();
    await watcher.bringToFront();
    await expect(watcher.getByLabel('Disconnected', { exact: true })).toHaveCount(2);
    await expect(watcher.getByLabel('CPU substitute (Normal)', { exact: true })).toHaveCount(2, { timeout: 7_000 });
    expect(await watcher.evaluate(() => window.__neonfall!.localPlayerId)).toBeNull();
    expect(await watcher.evaluate(() => localStorage.getItem('neonfall.room-resume.v1'))).toBeNull();
    await expectCanvasPixels(watcher);
    await watcher.screenshot({ path: testInfo.outputPath('absent-pilots-short-landscape.png') });
    await watcher.getByRole('button', { name: 'Menu', exact: true }).click();
    await watcher.getByRole('button', { name: 'Stop watching', exact: true }).click();
    await expect(watcher.getByText(/watch again with the room code/)).toBeVisible();
    await expect(watcher.getByText(/Rejoin from Online Play/)).toHaveCount(0);
    await watcher.getByRole('button', { name: 'Keep playing', exact: true }).click();
    await watcher.close();
    await openOnline(page, 'OrigHost');
    await page.getByRole('button', { name: 'Rejoin room', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText('No room with that code.');
    await expect(page.getByRole('button', { name: 'Rejoin room', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('neonfall.room-resume.v1'))).toBeNull();
  } finally {
    await Promise.all([peer.close(), watcher.close()]);
  }
});

/**
 * The online path was untested until three bugs shipped in it: ownership read from a
 * server snapshot that marks every seat remote, two buttons wired to one action, and no
 * way at all to leave a match. All three were invisible to the unit suite.
 */

test.describe('playing online', () => {
  test('stable rotation: individual preferences survive reconnect and rematch', async ({ browser }, testInfo) => {
    const owner = await browser.newPage();
    const guest = await browser.newPage();
    try {
      await owner.addInitScript(() => {
        const NativeSocket = window.WebSocket;
        window.WebSocket = class extends NativeSocket {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            window.__rotationSocket = this;
          }
        };
      });
      await owner.goto('/?e2e=1');
      await owner.getByRole('button', { name: 'Settings', exact: true }).click();
      await openSettingsSection(owner, 'gameplay');
      await owner.getByRole('group', { name: 'Rotation mode' }).getByRole('button', { name: 'Stable alignment', exact: true }).click();
      await leaveSettings(owner);
      const code = await host(owner, 'StablePlay', true);
      await join(guest, 'SrsPlayer', code);
      const ownPilot = (page: Page) => page.evaluate(() => {
        const hook = window.__neonfall!;
        return hook.snapshot!.boards.flatMap((board) => board.pilots)
          .find((pilot) => pilot.playerId === hook.localPlayerId)!;
      });
      const columns = (pilot: Awaited<ReturnType<typeof ownPilot>>) =>
        pieceCells(pilot.active!.type, pilot.active!.rotation).map((cell) => pilot.active!.x + cell.x).sort();
      for (let round = 0; round < 2; round++) {
        await startRoom(owner, [guest]);
        await waitForPiece(owner);
        await waitForPiece(guest);
        if (round === 0) {
          await owner.evaluate(() => {
            const saved = JSON.parse(localStorage.getItem('neonfall.v1')!);
            saved.settings.rotationMode = 'srs';
            localStorage.setItem('neonfall.v1', JSON.stringify(saved));
            window.__rotationSocket!.close();
          });
          await expect.poll(() => owner.evaluate(() => window.__rotationSocket?.readyState)).toBe(1);
        }
        for (let skipped = 0; skipped < 7; skipped++) {
          if (['S', 'Z', 'I'].includes((await ownPilot(owner)).active!.type)) break;
          for (const page of [owner, guest]) {
            await page.bringToFront();
            const count = (await ownPilot(page)).stats.piecesPlaced;
            await page.keyboard.press('Space');
            await expect.poll(async () => (await ownPilot(page)).stats.piecesPlaced).toBe(count + 1);
          }
        }
        expect(['S', 'Z', 'I']).toContain((await ownPilot(owner)).active!.type);
        expect((await ownPilot(guest)).active!.type).toBe((await ownPilot(owner)).active!.type);
        const first: number[][] = [];
        for (let turn = 1; turn <= 3; turn++) {
          for (const [index, page] of [owner, guest].entries()) {
            await page.bringToFront();
            await page.keyboard.press('KeyX');
            await expect.poll(async () => (await ownPilot(page)).active!.rotation).toBe(turn);
            const occupied = columns(await ownPilot(page));
            if (turn === 1) first[index] = occupied;
            if (turn === 3) expect(occupied).toEqual(index === 0 ? first[index] : first[index].map((column) => column - 1));
          }
        }
        await owner.bringToFront();
        await owner.screenshot({ path: testInfo.outputPath(`mixed-rotation-round-${round + 1}.png`) });
        if (round === 0) {
          await finishMatch(owner);
          await expect(owner.getByRole('heading', { name: 'Match over', exact: true })).toBeVisible();
          // The reconnected owner started this round, so they reclaimed host from the guest.
          await expect(guest.getByRole('button', { name: 'Waiting for host', exact: true })).toBeDisabled();
          await owner.getByRole('button', { name: 'Back to lobby', exact: true }).click();
          await expect(guest.getByRole('heading', { name: 'Lobby' })).toBeVisible();
        }
      }
    } finally {
      await owner.close();
      await guest.close();
    }
  });

  test('configures Blitz in the room and plays a ranked co-op round on both clients', async ({ browser }) => {
    const owner = await browser.newPage();
    const guest = await browser.newPage();
    try {
      await openApp(owner);
      await enableOnline(owner, 'BlitzHost');
      const tag = await signIn(owner, test.info().testId);
      const code = await host(owner, 'BlitzHost');
      await join(guest, 'BlitzGuest', code);
      await owner.getByRole('button', { name: 'Co-op', exact: true }).click();
      await expect(guest.getByRole('button', { name: 'Co-op', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await owner.getByRole('button', { name: 'Ultra 2:00', exact: true }).click();
      await expect(guest.getByRole('button', { name: 'Ultra 2:00', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await readyPlayer(guest);
      await readyPlayer(owner);
      await expect(owner.getByRole('button', { name: 'Start match', exact: true })).toBeEnabled();

      await owner.getByRole('button', { name: 'Blitz 1:00', exact: true }).click();
      for (const page of [owner, guest]) {
        await expect(page.getByRole('button', { name: 'Blitz 1:00', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByRole('button', { name: 'Ultra 2:00', exact: true })).toHaveAttribute('aria-pressed', 'false');
        await expect(page.getByRole('button', { name: 'Ready', exact: true })).toBeVisible();
        await expect(page.locator('button[title="Copy code"]')).toHaveText(code);
      }
      await expect(guest.getByRole('button', { name: 'Blitz 1:00', exact: true })).toBeDisabled();
      await expect(owner.getByRole('button', { name: 'Start match', exact: true })).toBeDisabled();
      await startRoom(owner, [guest]);
      for (const page of [owner, guest]) {
        await waitForPiece(page);
        const snapshot = await page.evaluate(() => window.__neonfall!.snapshot!);
        expect(snapshot).toMatchObject({ gameMode: 'blitz', matchMode: 'coop', finished: false });
        expect(snapshot.boards).toHaveLength(1);
        expect(snapshot.boards[0].pilots).toHaveLength(2);
      }
      const ownerState = (await readMatch(owner))!;
      const guestState = (await readMatch(guest))!;
      expect(guestState.matchId).toBe(ownerState.matchId);
      expect(guestState.localPlayerId).not.toBe(ownerState.localPlayerId);
      await dropPiece(owner);
      const guestPieces = () => guest.evaluate(() => {
        const hook = window.__neonfall!;
        return hook.snapshot!.boards[0].pilots.find((pilot) => pilot.playerId === hook.localPlayerId)!.stats.piecesPlaced;
      });
      const before = await guestPieces();
      await guest.keyboard.press('Space');
      await expect.poll(guestPieces).toBe(before + 1);
      await expect.poll(() => owner.evaluate(() =>
        window.__neonfall!.snapshot!.boards[0].pilots.every((pilot) => pilot.stats.piecesPlaced > 0),
      )).toBe(true);
      await finishMatch(owner);
      for (const page of [owner, guest]) {
        await expect(page.getByRole('heading', { name: 'Run over', exact: true })).toBeVisible();
        await expect(page.locator('p').filter({ hasText: /^Blitz 1:00/ })).toBeVisible();
        const snapshot = await page.evaluate(() => window.__neonfall!.snapshot!);
        expect(snapshot.finished).toBe(true);
        expect(snapshot.gameMode).toBe('blitz');
      }
      await expect(owner.getByRole('status')).toHaveText('Score saved.', { timeout: 10_000 });
      const headers = await accountHeaders(owner);
      for (const gameMode of ['blitz', 'ultra']) {
        const response = await owner.request.get(`${BACKEND_URL}/account/leaderboard?mode=${gameMode}&scope=coopStandard`, {
          headers,
        });
        expect(response.status()).toBe(200);
        const board = await response.json() as LeaderboardPage;
        expect(board.gameMode).toBe(gameMode);
        const mine = board.entries.filter((entry) => entry.isMine);
        if (gameMode === 'blitz') {
          expect(mine).toEqual([expect.objectContaining({
            name: tag, playerCount: 2, score: (await readMatch(owner))!.score,
          })]);
        } else expect(mine).toEqual([]);
      }
    } finally {
      await owner.close();
      await guest.close();
    }
  });

  for (const width of [320, 1440]) {
    test(`online menu controls live music without pausing at ${width}px`, async ({ browser }, testInfo) => {
      const alice = await browser.newPage({ viewport: { width, height: 740 } });
      const bob = await browser.newPage();
      try {
        await observeMusic(alice);
        const playing = async () => (await playingTracks(alice)).length > 0;
        const code = await host(alice, 'Alice', true);
        await join(bob, 'BobGuest', code);
        await startRoom(alice, [bob]);
        await waitForPiece(alice);
        await alice.bringToFront();
        await expectGameplayHeader(alice);
        await alice.getByRole('button', { name: 'Menu', exact: true }).click();
        const menu = alice.getByRole('heading', { name: 'Match menu', exact: true });
        await expect(menu).toBeVisible();
        await expect(alice.getByText('The match continues while this menu is open.')).toBeVisible();
        const before = (await readMatch(alice))!;
        await alice.keyboard.press('ArrowLeft');
        await alice.keyboard.press('Space');
        await expect.poll(async () => (await readMatch(alice))!.tick).toBeGreaterThan(before.tick + 6);
        const during = (await readMatch(alice))!;
        expect(during.matchId).toBe(before.matchId);
        expect(during.active!.x).toBe(before.active!.x);
        expect(during.piecesPlaced).toBe(before.piecesPlaced);
        await expect.poll(async () => (await readMatch(bob))!.tick).toBeGreaterThan(before.tick);

        const music = alice.getByRole('switch', { name: 'Music', exact: true });
        const effects = alice.getByRole('switch', { name: 'Sound effects', exact: true });
        await expect(music).toBeChecked();
        await expect(effects).toBeChecked();
        await expect.poll(playing).toBe(true);
        expect((await playingMusic(alice)).map((track) => track.volume)).toEqual([0.25]);
        await music.uncheck();
        await expect.poll(playing).toBe(false);
        await music.check();
        await expect.poll(playing).toBe(true);
        await effects.uncheck();
        await expect.poll(playing).toBe(true);
        await music.uncheck();
        await expect.poll(playing).toBe(false);
        const saved = await alice.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').settings);
        expect(saved).toMatchObject({ music: false, sound: false, musicVolume: 0.25, soundVolume: 0.7 });

        for (const control of [music, effects, alice.getByRole('button', { name: 'Leave match', exact: true })]) {
          const bounds = await control.boundingBox();
          expect(bounds!.x).toBeGreaterThanOrEqual(0);
          expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
          expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(740);
        }
        await alice.screenshot({ path: testInfo.outputPath(`online-menu-${width}.png`) });
        await alice.getByRole('button', { name: 'Back to match', exact: true }).click();
        await expect(menu).toBeHidden();
        await expect(alice.getByText(/Play begins/)).toHaveCount(0);
        await alice.keyboard.press('ArrowLeft');
        await expect.poll(async () => (await readMatch(alice))!.active!.x).toBe(before.active!.x - 1);

        await alice.keyboard.press('Escape');
        await expect(menu).toBeVisible();
        await expect(music).not.toBeChecked();
        await expect(effects).not.toBeChecked();
        await music.check();
        await expect.poll(playing).toBe(true);
        await alice.keyboard.press('Escape');
        await expect(menu).toBeHidden();
        await expect.poll(playing).toBe(true);

        await alice.getByRole('button', { name: 'Menu', exact: true }).click();
        await alice.getByRole('button', { name: 'Leave match', exact: true }).click();
        await expect(alice.getByRole('heading', { name: 'Leave the match?' })).toBeVisible();
        await alice.getByRole('button', { name: 'Leave', exact: true }).click();
        await expect(alice.getByRole('heading', { name: 'Host a room', exact: true })).toBeVisible();
        await alice.getByRole('button', { name: 'Back', exact: true }).click();
        await expect(alice.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();
        await expect.poll(playing).toBe(false);
        await alice.reload();
        await alice.getByRole('button', { name: 'Settings', exact: true }).click();
        await openSettingsSection(alice, 'audio');
        const musicSetting = alice.locator('section').filter({ has: alice.getByText('Music', { exact: true }) });
        await expect(musicSetting.getByRole('button', { name: 'On', exact: true })).toHaveAttribute('aria-pressed', 'true');
      } finally {
        await alice.close();
        await bob.close();
      }
    });
  }

  test('two players meet in a room and play a match', async ({ browser }) => {
    const alice = await browser.newPage();
    const bob = await browser.newPage();

    const code = await host(alice, 'Alice');
    await join(bob, 'BobGuest', code);

    // Each lobby lists both players, which is the room state fanning out.
    for (const page of [alice, bob]) {
      await expect(page.getByText(anonTagFor('Alice'))).toBeVisible();
      await expect(page.getByText(anonTagFor('BobGuest'))).toBeVisible();
    }

    await startRoom(alice, [bob]);

    for (const page of [alice, bob]) {
      await expect.poll(async () => (await readMatch(page))?.active != null, {
        timeout: 15_000,
      }).toBe(true);
    }

    // The server drives both clients from one simulation, so the clocks agree.
    const ticks = await Promise.all([readMatch(alice), readMatch(bob)]);
    expect(Math.abs((ticks[0]?.tick ?? 0) - (ticks[1]?.tick ?? 0))).toBeLessThan(60);

    await alice.close();
    await bob.close();
  });

  test('each client owns its own seat, which no snapshot can tell it', async ({ browser }) => {
    const alice = await browser.newPage();
    const bob = await browser.newPage();

    const code = await host(alice, 'Alice');
    await join(bob, 'BobGuest', code);
    await startRoom(alice, [bob]);

    for (const page of [alice, bob]) {
      await expect.poll(async () => (await readMatch(page))?.active != null, {
        timeout: 15_000,
      }).toBe(true);
    }

    const [mine, theirs] = await Promise.all([readMatch(alice), readMatch(bob)]);

    /*
     * The server marks every seat remote, because it serves all of them. A client that
     * believed the snapshot would own nothing, or would silently settle on the first
     * board and show its opponent's game as its own.
     */
    expect(mine!.localPlayerId).not.toBeNull();
    expect(theirs!.localPlayerId).not.toBeNull();
    expect(mine!.localPlayerId).not.toBe(theirs!.localPlayerId);

    expect(mine!.localBoardIndex).toBeGreaterThanOrEqual(0);
    expect(theirs!.localBoardIndex).toBeGreaterThanOrEqual(0);
    expect(mine!.localBoardIndex).not.toBe(theirs!.localBoardIndex);

    await alice.close();
    await bob.close();
  });

  test('input reaches the server and comes back in the snapshot', async ({ browser }) => {
    const alice = await browser.newPage();
    const bob = await browser.newPage();

    const code = await host(alice, 'Alice');
    await join(bob, 'BobGuest', code);
    await startRoom(alice, [bob]);
    await expect.poll(async () => (await readMatch(alice))?.active != null, {
      timeout: 15_000,
    }).toBe(true);

    const before = (await readMatch(alice))!.active!.x;
    await alice.keyboard.press('ArrowLeft');
    await alice.keyboard.press('ArrowLeft');

    await expect.poll(async () => (await readMatch(alice))?.active?.x).toBe(before - 2);

    await alice.close();
    await bob.close();
  });

  test('leaving asks first, then returns to the menu', async ({ browser }) => {
    const alice = await browser.newPage();
    const bob = await browser.newPage();

    const code = await host(alice, 'Alice');
    await join(bob, 'BobGuest', code);
    await startRoom(alice, [bob]);
    await expect.poll(async () => (await readMatch(alice))?.active != null, {
      timeout: 15_000,
    }).toBe(true);

    await alice.getByRole('button', { name: 'Menu', exact: true }).click();
    await alice.getByRole('button', { name: 'Leave match' }).click();
    await expect(alice.getByRole('heading', { name: 'Leave the match?' })).toBeVisible();

    // Backing out keeps the match running.
    await alice.getByRole('button', { name: 'Keep playing' }).click();
    await expect(alice.getByRole('heading', { name: 'Leave the match?' })).toBeHidden();

    await alice.getByRole('button', { name: 'Menu', exact: true }).click();
    await alice.getByRole('button', { name: 'Leave match' }).click();
    await alice.getByRole('button', { name: 'Leave', exact: true }).click();
    await expect(alice.getByRole('heading', { name: 'Host a room', exact: true })).toBeVisible();
    await alice.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(alice.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible();

    await alice.close();
    await bob.close();
  });

  test('a player dropping out is shown to the others', async ({ browser }) => {
    const alice = await browser.newPage();
    const bob = await browser.newPage();

    const code = await host(alice, 'Alice');
    await join(bob, 'BobGuest', code);
    await startRoom(alice, [bob]);
    await expect.poll(async () => (await readMatch(bob))?.active != null, {
      timeout: 15_000,
    }).toBe(true);

    await alice.close();

    const identity = bob.getByText(guestTag('Alice'), { exact: true }).locator('..');
    await expect(identity.getByRole('img', { name: 'Disconnected', exact: true })).toBeVisible({ timeout: 15_000 });

    await bob.close();
  });
});

test.describe('spectating', { tag: '@serial' }, () => {
  test('arriving mid-match watches instead of playing, and cannot touch it', async ({
    browser,
  }) => {
    const alice = await browser.newPage();
    const bob = await browser.newPage();
    const telly = await browser.newPage();

    const code = await host(alice, 'Alice');
    await join(bob, 'BobGuest', code);
    await startRoom(alice, [bob]);
    await expect.poll(async () => (await readMatch(alice))?.active != null, {
      timeout: 15_000,
    }).toBe(true);

    await openOnline(telly, 'Telly');
    await telly.locator('#code').fill(code);
    await telly.getByRole('button', { name: 'Join', exact: true }).click();

    // Straight into the match: the one-off `started` had to be replayed for a late arrival.
    await expect.poll(async () => (await readMatch(telly))?.active != null, {
      timeout: 15_000,
    }).toBe(true);

    const watcher = await readMatch(telly);
    expect(watcher!.localPlayerId).toBeNull();
    await telly.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(telly.getByRole('switch', { name: 'Music', exact: true })).toBeVisible();
    await expect(telly.getByRole('button', { name: 'Stop watching' })).toBeVisible();
    await telly.getByRole('button', { name: 'Back to watching', exact: true }).click();

    /*
     * The assertion this suite exists for. A spectator with a working keyboard would look
     * entirely normal until someone leant on a key and moved another player's piece.
     */
    const before = (await readMatch(alice))!.active!.x;
    for (let i = 0; i < 6; i++) {
      await telly.keyboard.press('ArrowLeft');
      await telly.keyboard.press('Space');
    }
    await telly.waitForTimeout(400);

    expect((await readMatch(alice))!.active!.x).toBe(before);
    expect((await readMatch(alice))!.filled).toBe(0);

    await telly.close();
    await alice.close();
    await bob.close();
  });

  test('a player switches themselves to watch and back, and the host cannot move them', async ({ browser }) => {
    const alice = await browser.newPage();
    const bob = await browser.newPage();

    const code = await host(alice, 'Alice');
    await join(bob, 'BobGuest', code);
    await expect(alice.getByText('Players 2 / 6', { exact: true })).toBeVisible();
    // Neither the host's own row nor the guest's row offers the host a role switch.
    await expect(alice.getByRole('button', { name: 'Watch', exact: true })).toHaveCount(0);

    await bob.getByRole('button', { name: 'Watch', exact: true }).click();
    await expect(alice.getByText(/Watching 1 \/ 5/)).toBeVisible();
    await expect(bob.getByText(/Watching 1 \/ 5/)).toBeVisible();
    await expect(alice.getByRole('button', { name: 'Play', exact: true })).toHaveCount(0);

    await bob.getByRole('button', { name: 'Play', exact: true }).click();
    await expect(alice.getByText('Players 2 / 6', { exact: true })).toBeVisible();
    await expect(bob.getByText('Players 2 / 6', { exact: true })).toBeVisible();

    await alice.close();
    await bob.close();
  });

  for (const viewport of [{ width: 320, height: 700 }, { width: 1440, height: 900 }]) {
    test(`players and watchers replay a finished round from its results and return to them at ${viewport.width}px`, async ({ browser }, testInfo) => {
      const pages = await Promise.all([0, 1, 2].map(() => browser.newPage({ viewport })));
      const [alice, bob, telly] = pages as [Page, Page, Page];
      try {
        const code = await host(alice, 'Alice');
        await join(bob, 'BobGuest', code);
        await join(telly, 'Telly', code, true);
        await telly.getByRole('button', { name: 'Watch', exact: true }).click();
        await expect(alice.getByText(/Watching 1 \/ 5/)).toBeVisible();
        await startRoom(alice, [bob]);
        for (const page of pages) await waitForPiece(page);
        await bob.keyboard.press('Space');
        const aliceId = (await readMatch(alice))!.localPlayerId!;
        await finishLocalPlayer(alice, { playerId: aliceId, key: 'Space' });
        const terminals = new Map<Page, string>();
        for (const page of pages) {
          await expect(page.getByRole('heading', { name: 'Match over', exact: true })).toBeVisible();
          await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeEnabled();
          terminals.set(page, await page.evaluate(() => JSON.stringify(window.__neonfall!.snapshot)));
        }

        // A watcher replays what it received, from the first frame to the final boards.
        await telly.getByRole('button', { name: 'Replay', exact: true }).click();
        await expect(telly.getByLabel('Online replay viewer', { exact: true })).toBeVisible();
        const timeline = telly.getByRole('slider', { name: 'Replay position', exact: true });
        await expect(timeline).toBeEnabled();
        await expect.poll(async () => Number(await timeline.inputValue())).toBeGreaterThan(0);
        await telly.getByRole('button', { name: 'Pause replay', exact: true }).click();
        await expectCanvasPixels(telly);
        await telly.screenshot({ path: testInfo.outputPath(`online-replay-${viewport.width}.png`) });
        await timeline.press('End');
        await expect(telly.getByText('Replay finished', { exact: true })).toBeVisible();
        expect(await telly.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminals.get(telly));
        await timeline.press('Home');
        await expect.poll(async () => (await readMatch(telly))?.tick ?? Infinity).toBeLessThan(10);
        await telly.getByRole('button', { name: 'Back', exact: true }).click();
        await expect(telly.getByRole('button', { name: 'Replay', exact: true })).toBeFocused();
        await expect.poll(() => telly.evaluate(() => JSON.stringify(window.__neonfall!.snapshot))).toBe(terminals.get(telly));
        await expectCanvasPixels(telly);
        await telly.screenshot({ path: testInfo.outputPath(`online-results-again-${viewport.width}.png`) });

        // A player watching when the host returns everyone to the lobby follows the room.
        await bob.getByRole('button', { name: 'Replay', exact: true }).click();
        await expect(bob.getByLabel('Online replay viewer', { exact: true })).toBeVisible();
        await alice.getByRole('button', { name: 'Back to lobby', exact: true }).click();
        for (const page of pages) await expect(page.getByRole('heading', { name: 'Lobby', exact: true })).toBeVisible();
        await expect(bob.getByLabel('Online replay viewer', { exact: true })).toHaveCount(0);
      } finally {
        for (const page of pages) await page.close();
      }
    });
  }

  test('someone sent to watch gets no board when the match starts', async ({ browser }) => {
    const alice = await browser.newPage();
    const bob = await browser.newPage();

    const code = await host(alice, 'Alice');
    await join(bob, 'BobGuest', code);
    await bob.getByRole('button', { name: 'Watch', exact: true }).click();
    await startRoom(alice);

    await expect.poll(async () => (await readMatch(alice))?.active != null, {
      timeout: 15_000,
    }).toBe(true);

    await waitForPiece(bob);
    expect((await readMatch(bob))!.localPlayerId).toBeNull();
    // One seat was taken, so the match is a solo board rather than a versus pair.
    expect((await readMatch(alice))!.localBoardIndex).toBe(0);

    await alice.close();
    await bob.close();
  });
});

test.describe('online scoreboard eligibility', { tag: '@serial' }, () => {
  for (const gameMode of ['marathon', 'cosmic', 'architect'] as const) for (const mode of ['Co-op', 'Co-op Wide', 'Versus', 'Versus War', 'Versus War: Powers', 'Team War 2v2', 'Co-op with CPU', 'Guest-host Co-op']) {
    if (gameMode === 'architect' && !['Co-op', 'Team War 2v2', 'Co-op with CPU', 'Guest-host Co-op'].includes(mode)) continue;
    test(`${gameMode} ${mode} records only the eligible original-host result`, { tag: '@real-countdown' }, async ({ browser }) => {
      const owner = await browser.newPage();
      const guest = await browser.newPage();
      const extraPlayers: Page[] = [];
      try {
        const signedHost = mode !== 'Guest-host Co-op';
        const accountPlayer = signedHost ? owner : guest;
        await openApp(accountPlayer);
        await enableOnline(accountPlayer);
        const tag = await signIn(accountPlayer, test.info().testId);
        const code = await host(owner, 'ABCDEFGHIJ');
        await join(guest, 'ScoreGuest', code);
        if (mode === 'Team War 2v2') for (const name of ['Third', 'Fourth']) {
          const player = await browser.newPage();
          extraPlayers.push(player);
          await join(player, name, code);
        }
        const selectedMode = mode === 'Co-op with CPU' || !signedHost ? 'Co-op' : mode;
        await owner.getByRole('button', { name: selectedMode, exact: true }).dispatchEvent('click');
        await expect(owner.getByRole('button', { name: selectedMode, exact: true })).toHaveAttribute('aria-pressed', 'true');
        if (gameMode !== 'marathon') {
          const label = gameMode === 'cosmic' ? 'Cosmic' : 'Architect';
          await owner.getByRole('button', { name: label, exact: true }).dispatchEvent('click');
          await expect(owner.getByRole('button', { name: label, exact: true })).toHaveAttribute('aria-pressed', 'true');
        }
        if (gameMode === 'architect' && mode === 'Team War 2v2') {
          await owner.locator('select[data-team-slot="0"]').selectOption('2');
          await expect(owner.locator('select[data-team-slot="2"]')).toHaveValue('0');
        }
        if (mode === 'Co-op with CPU') {
          await owner.getByRole('button', { name: 'Add Normal bot', exact: true }).dispatchEvent('click');
          await expect(owner.getByText('Players 3 / 6')).toBeVisible();
        }
        const eligible = signedHost && mode !== 'Co-op with CPU';
        const scope = mode === 'Co-op Wide' ? 'coopWide' : mode === 'Versus' ? 'versus'
          : mode === 'Versus War' ? 'war' : mode === 'Versus War: Powers' ? 'powers' : mode === 'Team War 2v2' ? 'teamWar' : 'coopStandard';
        for (const participant of [owner, guest]) {
          await expect(participant.locator('[data-leaderboard]')).toHaveAttribute('data-leaderboard', eligible ? 'eligible' : 'unranked');
          await expect(participant.locator('#lobby-eligibility')).toContainText(eligible ? "original host's account" : signedHost ? 'room setup' : 'host must sign in');
        }
        await startRoom(owner, [guest, ...extraPlayers]);
        await expect.poll(async () => (await readMatch(owner))?.tick).toBeGreaterThan(0);
        const scoreOwner = await owner.evaluate(() => window.__neonfall!.localPlayerId!);
        if (gameMode === 'architect') {
          await dropPiece(owner, { playerId: scoreOwner, key: 'Space' });
          if (mode === 'Team War 2v2') {
            expect(await owner.evaluate((id) => window.__neonfall!.snapshot!.boards[1].pilots.some((pilot) => pilot.playerId === id), scoreOwner)).toBe(true);
          }
        }
        for (const participant of [owner, guest]) await expect(participant.locator('[data-leaderboard]')).toHaveCount(0);
        await guest.getByRole('button', { name: 'Menu', exact: true }).dispatchEvent('click');
        await expect(guest.getByRole('heading', { name: 'Match menu', exact: true })).toHaveAccessibleDescription(eligible ? /original host's account/ : /^Unranked:/);
        await guest.getByRole('button', { name: 'Back to match', exact: true }).dispatchEvent('click');
        if (gameMode === 'architect' && mode === 'Team War 2v2') {
          await finishLocalPlayer(owner, { playerId: scoreOwner, key: 'Space' });
        } else await finishMatch(owner);
        for (const participant of [owner, guest]) {
          await expect(participant.locator('[data-leaderboard]')).toHaveAttribute('data-leaderboard', eligible ? 'eligible' : 'unranked');
        }
        const getBoard = async (player: Page) => {
          const authenticated = player === accountPlayer;
          const headers = authenticated ? await accountHeaders(player) : {
            'x-device-id': await player.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1')!).playerId as string),
          };
          const response = await player.request.get(`${BACKEND_URL}${authenticated ? '/account' : ''}/leaderboard?mode=${gameMode}&scope=${scope}`, {
            headers,
          });
          expect(response.status()).toBe(200);
          return response.json() as Promise<LeaderboardPage>;
        };
        if (eligible) {
          const prefix = mode === 'Co-op' || mode === 'Co-op Wide' ? '' : mode === 'Team War 2v2' ? 'Host team: ' : 'Host: ';
          await expect(owner.getByRole('status').filter({ hasText: 'Score saved.' })).toHaveText(`${prefix}Score saved.`, { timeout: 10_000 });
          await expect(guest.getByText('Score saved.', { exact: true })).toHaveCount(0);
          await expect.poll(async () => (await getBoard(owner)).entries.some((entry) => entry.isMine), {
            timeout: 10_000, intervals: [500, 1_000],
          }).toBe(true);
          expect((await getBoard(owner)).entries.find((entry) => entry.isMine)).toMatchObject({
            name: tag, playerCount: mode === 'Team War 2v2' ? 4 : 2, score: (await readMatch(owner, scoreOwner))?.score, source: 'online',
          });
        } else {
          expect((await getBoard(owner)).entries.some((entry) => entry.isMine)).toBe(false);
        }
        expect((await getBoard(guest)).entries.some((entry) => entry.isMine)).toBe(false);
      } finally {
        await owner.close();
        await guest.close();
        for (const player of extraPlayers) await player.close();
      }
    });
  }
});
