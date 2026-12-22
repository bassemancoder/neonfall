import { inflateRawSync } from 'node:zlib';
import { expect, type CDPSession, type Locator, type Page, type Response as PlaywrightResponse } from '@playwright/test';
import { validateServerMessage } from '@neonfall/contract/validators';
import type { ClientMessage, ServerMessage } from '@neonfall/core/net';
import { SnapshotFollower } from '@neonfall/core/net/snapshotDelta';
import { isAnonGuestTag } from '@neonfall/core/net/account';
import { DAILY_MODES, DAILY_REPLAY_VERSION, DAILY_RULES_VERSION, dailyChallengeId, dailyMatchRequest, dailyWindow, leaderboardMatchMode, maxTicksFor, publicReplayVersionFor, type DailyChallenge, type DailyModeId, type DailyReplay, type LeaderboardReplay, type LeaderboardScope, type RankedGameModeId, type RoomVisibility } from '@neonfall/core/net';
import { createMatch, Match, MatchReplayRecorder, localMatchConfig, soloMatchConfig, type MatchReplayFrame } from '@neonfall/core/game';
import { HeuristicBot } from '@neonfall/core/bot/HeuristicBot';
import { createRng } from '@neonfall/core/engine/rng';
import { COUNTDOWN_SECONDS } from '../packages/web/src/app/session/resumeCountdown';
import { computeMatchLayout, MATCH_TOOLBAR_HEIGHT, type MatchLayout } from '../packages/web/src/render/layout';
import { hasFastCountdown, prepareFastCountdown } from './fixtures';
import { BLUEPRINT_IDS } from '@neonfall/core/engine/architect';
import { getLanguage, setLanguage, translate } from '../packages/web/src/i18n';
import { isLanguage } from '../packages/web/src/i18n/languages';
import { blueprintHint, blueprintName, blueprintRequirement } from '../packages/web/src/app/architectLabels';

export const BACKEND_URL = `http://localhost:${process.env.NEONFALL_E2E_SERVER_PORT ?? '8787'}`;

export interface SettledScoreUpload {
  /** The upload's own status, or 201/200 for a result reached after a 202. */
  status: number;
  body: Record<string, unknown>;
  upload: PlaywrightResponse;
}

/**
 * Resolves with the next score upload whose result is final: the POST response itself, or, after a
 * 202, the verification poll that settled it. Start it before the upload so no response is missed.
 */
export function nextSettledScoreUpload(
  page: Page,
  { path = '/account/scores', accept = () => true }: { path?: string; accept?: (status: number) => boolean } = {},
): Promise<SettledScoreUpload> {
  return new Promise((resolve) => {
    const verifying = new Map<string, PlaywrightResponse>();
    const finish = (result: SettledScoreUpload) => {
      if (!accept(result.status)) return;
      page.off('response', onResponse);
      resolve(result);
    };
    const onResponse = (response: PlaywrightResponse) => {
      const url = new URL(response.url());
      const isUpload = url.pathname === path && response.request().method() === 'POST';
      const isPoll = url.pathname === '/account/scores/verification';
      if (!isUpload && !isPoll) return;
      void response.json().then((body: Record<string, unknown> | null) => {
        if (!body) return;
        const verification = body.verification as { id: string } | undefined;
        if (isUpload) {
          if (response.status() === 202 && verification) verifying.set(verification.id, response);
          else finish({ status: response.status(), body, upload: response });
          return;
        }
        const id = url.searchParams.get('id') ?? '';
        const upload = verifying.get(id);
        if (!upload || verification || response.status() !== 200) return;
        verifying.delete(id);
        finish({ status: body.accepted ? 201 : 200, body, upload });
      }, () => undefined);
    };
    page.on('response', onResponse);
  });
}

export function readServerFrame(payload: string | Buffer): ServerMessage {
  if (typeof payload === 'string') throw new Error('Server messages must use binary WebSocket frames');
  const message: unknown = JSON.parse(inflateRawSync(payload).toString('utf8'));
  if (!validateServerMessage(message)) throw new Error('Invalid server wire message');
  if (message.type !== 'snapshot') return message;
  const boards = message.snapshot.boards.map((board) => {
    const cells = Buffer.from(board.cells, 'base64');
    if (cells.length !== board.dimensions.width * board.dimensions.height || cells.toString('base64') !== board.cells) {
      throw new Error(`Invalid compact cells for ${board.boardId}`);
    }
    return { ...board, cells: Uint8Array.from(cells) };
  });
  return { ...message, snapshot: { ...message.snapshot, boards } };
}

export function readClientFrame(payload: string | Buffer): ClientMessage {
  if (typeof payload === 'string') throw new Error('Client messages must use binary WebSocket frames');
  return JSON.parse(inflateRawSync(payload).toString('utf8')) as ClientMessage;
}

export function observeServerFrames(page: Page, receive: (message: ServerMessage, url: string) => void): void {
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).host === new URL(page.url()).host) return;
    // Deltas reach observers as the full snapshots the page rebuilds from them.
    const follower = new SnapshotFollower();
    socket.on('framereceived', ({ payload }) => {
      const message = readServerFrame(payload);
      if (message.type === 'snapshot') follower.full(message.snapshot);
      if (message.type !== 'snapshotDelta') return receive(message, socket.url());
      const snapshot = follower.delta(message.delta);
      if (snapshot) receive({ type: 'snapshot', snapshot, events: message.events }, socket.url());
    });
  });
}

export function observeClientFrames(page: Page, send: (message: ClientMessage, url: string) => void): void {
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).host === new URL(page.url()).host) return;
    socket.on('framesent', ({ payload }) => send(readClientFrame(payload), socket.url()));
  });
}

export function leaderboardWinnerReplay(
  gameMode: RankedGameModeId = 'marathon', scope: LeaderboardScope = 'solo', playerCount = scope === 'solo' ? 1 : scope === 'teamWar' ? 4 : 2,
  skilled = gameMode === 'sprint',
): LeaderboardReplay {
  const playerOrder = Array.from({ length: playerCount }, (_, index) => playerCount - index - 1);
  const matchMode = leaderboardMatchMode(scope);
  const extended = scope === 'coopWide';
  const config = localMatchConfig({ gameMode, matchMode, seed: gameMode === 'architect' ? 19 : 4, playerCount, playerOrder,
    extended, powers: scope === 'powers', gameConfig: { rotationMode: 'stable', softDropMultiplier: 40 } });
  const match = new Match(config);
  const recorder = new MatchReplayRecorder(config, maxTicksFor(gameMode));
  match.setRecorder(recorder);
  const planners = skilled ? match.players.filter((player) => matchMode === 'coop' || player.id === 'p1')
    .map((player) => ({ playerId: player.id, planner: new HeuristicBot({ playerId: player.id, seat: player.seat,
      difficulty: 'hard', rng: createRng(4 + player.seat), rotationMode: 'stable' }) })) : [];
  for (let tick = 1; !match.finished && tick <= maxTicksFor(gameMode); tick++) {
    if (planners.length > 0) {
      const snapshot = match.snapshot();
      for (const { playerId, planner } of planners) {
        const board = snapshot.boards.find((board) => board.players.some((player) => player.id === playerId))!;
        const pilot = board.pilots.find((pilot) => pilot.playerId === playerId);
        if (pilot) match.enqueue(playerId, planner.observe({ tick: snapshot.tick, matchMode, gameMode,
          board, pilot, opponents: snapshot.boards.filter((candidate) => candidate !== board) }));
      }
    } else if (tick % 60 === 0 && (gameMode !== 'cosmic' || tick === 60 || tick >= 1200)) {
      for (const [index, player] of match.players.entries()) {
        if (gameMode === 'architect' && tick <= 180) {
          const left = (tick / 60 + index) % 2 === 0;
          match.enqueue(player.id, [...Array<'moveLeft' | 'moveRight'>(6).fill(left ? 'moveLeft' : 'moveRight'), 'hardDrop']);
        } else match.enqueue(player.id, ['rotateCw', 'hardDrop']);
      }
    }
    match.step();
  }
  const snapshot = match.snapshot();
  expect(snapshot.finished).toBe(true);
  const stats = snapshot.boards.find((board) => board.players.some((player) => player.id === 'p1'))!.stats;
  if (gameMode === 'sprint') expect(stats.lines).toBeGreaterThanOrEqual(40);
  const replayId = '00000000-0000-4000-8000-000000000024';
  const replay: LeaderboardReplay = { version: publicReplayVersionFor(gameMode, scope), gameMode, scope, blockGeometry: 'planar', seed: config.seed, extended,
    playerOrder, players: Array.from({ length: playerCount }, () => ({ rotationMode: 'stable', softDropMultiplier: 40 })),
    replayId, frames: recorder.finish(snapshot.tick).frames, totalTicks: snapshot.tick,
    entry: { replayId, rank: 1, isMine: false, name: 'ABCDEFGHIJKLMNOPQRST', country: 'CA', controlType: 'keyboard', blockGeometry: 'planar', source: 'local', playerCount,
      score: stats.score, lines: stats.lines, level: stats.level, elapsedTicks: stats.elapsedTicks,
      piecesPlaced: stats.piecesPlaced, createdAt: Date.now() },
  };
  return replay;
}

export async function mockLeaderboardWinnerReplay(
  page: Page, gameMode: RankedGameModeId = 'marathon', scope: LeaderboardScope = 'solo', playerCount = scope === 'solo' ? 1 : scope === 'teamWar' ? 4 : 2,
): Promise<LeaderboardReplay> {
  const replay = leaderboardWinnerReplay(gameMode, scope, playerCount);
  await page.route((url) => ['/leaderboard', '/account/leaderboard'].includes(url.pathname), (route) => {
    const url = new URL(route.request().url());
    const mode = url.searchParams.get('mode');
    const selectedScope = url.searchParams.get('scope');
    return route.fulfill({ json: { gameMode: mode, scope: selectedScope,
      entries: mode === gameMode && selectedScope === scope ? [replay.entry, { ...replay.entry, rank: 2, name: 'Runner up', replayId: undefined }] : [],
    } });
  });
  await page.route((url) => url.pathname === '/leaderboard/replay', (route) => route.fulfill({ json: replay }));
  return replay;
}

export async function expectCanvasPixels(page: Page): Promise<void> {
  await expect.poll(() => page.locator('canvas').evaluate((canvas) => {
    const surface = canvas as HTMLCanvasElement;
    const pixels = surface.getContext('2d')!.getImageData(0, 0, surface.width, surface.height).data;
    let bright = 0;
    for (let offset = 0; offset < pixels.length; offset += 4) {
      if (Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]) > 150 &&
        Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]) - Math.min(pixels[offset], pixels[offset + 1], pixels[offset + 2]) > 60) bright++;
    }
    return bright;
  })).toBeGreaterThan(100);
}

/** Share of a strip just outside each well's left edge painted in a warm streak-heat colour. */
export async function streakGlow(page: Page): Promise<number[]> {
  const canvas = page.locator('canvas:not([data-backdrop])');
  const snapshot = await page.evaluate(() => window.__neonfall!.snapshot!);
  const size = await canvas.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { width: Math.floor(rect.width), height: Math.floor(rect.height) };
  });
  const layout = computeMatchLayout(size.width, size.height, snapshot.boards.map((board) => ({
    dimensions: board.dimensions, pilotCount: board.pilots.length, gutter: false,
  })), 2, null);
  const strips = layout.boards.map(({ well }) => ({
    x: well.x - 7, y: well.y + well.height * 0.3, width: 5, height: well.height * 0.4,
  }));
  return canvas.evaluate((element, strips) => {
    const surface = element as HTMLCanvasElement;
    const scale = surface.width / surface.getBoundingClientRect().width;
    return strips.map((strip) => {
      const pixels = surface.getContext('2d')!.getImageData(
        Math.floor(strip.x * scale), Math.floor(strip.y * scale),
        Math.max(1, Math.floor(strip.width * scale)), Math.max(1, Math.floor(strip.height * scale)),
      ).data;
      let warm = 0;
      for (let offset = 0; offset < pixels.length; offset += 4) {
        if (pixels[offset] > 150 && pixels[offset] - pixels[offset + 1] > 40) warm++;
      }
      return warm / (pixels.length / 4);
    });
  }, strips);
}

function gameplayLabels(language: string | null) {
  const previous = getLanguage();
  setLanguage(isLanguage(language) ? language : 'en');
  try {
    return {
      clock: translate('Match time'),
      menu: translate('Menu'),
      statistics: Array.from({ length: 6 }, (_, index) => translate('Well {{number}} statistics', { number: index + 1 })),
    };
  } finally { setLanguage(previous); }
}

interface ArchitectRecordingObservation {
  starts: Array<{ mode: string; recorded: boolean; bots: number }>;
  replays: number;
}

export async function observeArchitectRecording(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const observations: ArchitectRecordingObservation = { starts: [], replays: 0 };
    (window as unknown as { architectRecording: ArchitectRecordingObservation }).architectRecording = observations;
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message: unknown, options?: StructuredSerializeOptions | Transferable[]) {
      const command = message as { type?: string; config?: { gameMode: string; boards: Array<{ players: Array<{ bot?: unknown }> }> };
        recordMaxTicks?: number; recordMaxFrames?: number };
      if (command.type === 'start' && command.config) {
        observations.starts.push({ mode: command.config.gameMode,
          recorded: command.recordMaxTicks !== undefined || command.recordMaxFrames !== undefined,
          bots: command.config.boards.flatMap((board) => board.players).filter((player) => player.bot !== undefined).length });
        this.addEventListener('message', (event: MessageEvent<{ type?: string }>) => {
          if (event.data.type === 'replay') observations.replays++;
        });
      }
      Reflect.apply(post, this, options === undefined ? [message] : [message, options]);
    };
  });
}

export async function expectArchitectRecording(page: Page, starts: number, completed = false): Promise<void> {
  const observed = await page.evaluate(() =>
    (window as unknown as { architectRecording: ArchitectRecordingObservation }).architectRecording,
  );
  // React StrictMode can prepare and dispose an extra worker before the live session.
  expect(observed.starts.length).toBeGreaterThanOrEqual(starts);
  for (const start of observed.starts) expect(start).toEqual({ mode: 'architect', recorded: true, bots: 0 });
  if (completed) {
    expect(observed.replays).toBeGreaterThan(0);
    await expect(page.getByRole('button', { name: 'Replay', exact: true })).toBeEnabled();
  } else expect(observed.replays).toBe(0);
}

export async function expectArchitectPanel(page: Page): Promise<void> {
  const panel = page.getByTestId('architect-panel');
  await expect(panel).toBeVisible();
  const language = await page.locator('html').getAttribute('lang');
  const previousLanguage = getLanguage();
  setLanguage(isLanguage(language) ? language : 'en');
  const hints = BLUEPRINT_IDS.map(blueprintHint);
  const names = BLUEPRINT_IDS.map(blueprintName);
  setLanguage(previousLanguage);
  await expect.poll(() => panel.evaluate((element) => {
    const state = window.__neonfall!.snapshot!.boards[0].architect!;
    const progress = element.querySelector('progress')!;
    return element.getAttribute('data-blueprint') === state.current &&
      Number(element.getAttribute('data-progress')) === state.progress &&
      Number(element.getAttribute('data-completed')) === state.completed &&
      progress.value === state.progress && progress.max === state.target;
  })).toBe(true);
  await expect(async () => {
    const layout = await panel.evaluate((element, { hints, names }) => {
      const bounds = element.getBoundingClientRect();
      const canvas = document.querySelector('canvas')!.getBoundingClientRect();
      const clock = element.parentElement!.querySelector(':scope > [role="group"]')!.getBoundingClientRect();
      const dimensions = window.__neonfall!.snapshot!.boards[0].dimensions;
      const hint = element.querySelector<HTMLElement>('[data-testid="architect-hint"]')!;
      const name = element.querySelector('h2')!;
      const hintStyle = getComputedStyle(hint);
      const nameStyle = getComputedStyle(name);
      const measuring = document.createElement('canvas').getContext('2d')!;
      measuring.font = `${hintStyle.fontWeight} ${hintStyle.fontSize} ${hintStyle.fontFamily}`;
      const hintWidths = hints.map((text) => ({ text, width: measuring.measureText(text).width }));
      measuring.font = `${nameStyle.fontWeight} ${nameStyle.fontSize} ${nameStyle.fontFamily}`;
      const nameWidths = names.map((text) => ({ text, width: measuring.measureText(text).width }));
      const rect = (value: DOMRect) => ({ x: value.x, y: value.y, width: value.width, height: value.height });
      const fits = (rect: DOMRect) => rect.left >= -1 && rect.top >= -1 &&
        rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1;
      const texts = [...element.querySelectorAll('h2, span')].map((text) => {
        const range = document.createRange();
        range.selectNodeContents(text);
        const rect = range.getBoundingClientRect();
        return { text: text.textContent,
          fits: fits(rect) && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 &&
            rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1 &&
            text.scrollWidth <= text.clientWidth + 1 && text.scrollHeight <= text.clientHeight + 1,
          font: Number.parseFloat(getComputedStyle(text).fontSize) };
      });
      return {
        fits: fits(bounds) && fits(canvas) && element.scrollHeight <= element.clientHeight + 1,
        panel: rect(bounds), canvas: rect(canvas), clock: rect(clock),
        viewport: { width: innerWidth, height: innerHeight },
        well: window.__neonfall!.well, dimensions, texts,
        nameWidth: name.clientWidth, nameWidths,
        hintWidth: hint.clientWidth, hintHeight: hint.getBoundingClientRect().height,
        hintWidths, overflow: getComputedStyle(element).overflow,
        documentFits: document.documentElement.scrollWidth <= innerWidth,
      };
    }, { hints, names });
    expect(layout.fits, JSON.stringify(layout)).toBe(true);
    expect(layout.canvas, 'Architect must keep the full ordinary gameplay surface').toEqual({
      x: 0, y: 0, width: layout.viewport.width, height: layout.viewport.height,
    });
    const normal = computeMatchLayout(layout.viewport.width, layout.viewport.height, [{ dimensions: layout.dimensions, pilotCount: 1 }]).boards[0]!;
    expect(layout.well, 'Architect must not shrink or shift the ordinary pit').toEqual(normal.well);
    expect(layout.panel.y).toBe(0);
    expect(layout.panel.height).toBe(36);
    expect(layout.panel.y + layout.panel.height).toBeLessThanOrEqual(MATCH_TOOLBAR_HEIGHT);
    expect(layout.panel.x + layout.panel.width).toBeLessThanOrEqual(layout.clock.x);
    expect(layout.panel.y + layout.panel.height).toBeLessThanOrEqual(normal.header.y);
    for (const panels of normal.pilots) {
      expect(layout.panel.y + layout.panel.height).toBeLessThanOrEqual(panels.label.y);
      expect(layout.panel.y + layout.panel.height).toBeLessThanOrEqual(panels.hold.y);
      expect(layout.panel.y + layout.panel.height).toBeLessThanOrEqual(panels.next.y);
    }
    expect(layout.documentFits).toBe(true);
    expect(layout.hintHeight, 'Current objective hint stays on one line').toBeLessThanOrEqual(12);
    expect(layout.overflow, 'Unexpectedly wide text must be contained within the reserved HUD area').toBe('hidden');
    for (const name of layout.nameWidths) {
      expect(name.width, `Full objective name must fit using the actual rendered font: ${name.text}`).toBeLessThanOrEqual(layout.nameWidth);
    }
    for (const hint of layout.hintWidths) {
      expect(hint.width, `One-line hint must fit using the actual rendered font: ${hint.text}`).toBeLessThanOrEqual(layout.hintWidth);
    }
    for (const text of layout.texts) {
      expect(text.fits, text.text ?? '').toBe(true);
      expect(text.font, text.text ?? '').toBeGreaterThanOrEqual(11);
    }
  }).toPass({ timeout: 5000 });
}

/** Checks each displayed well independently; shared pilots must not duplicate a panel. */
export async function expectArchitectWells(page: Page): Promise<MatchLayout> {
  const layout = await expectGameplayHeader(page);
  const panels = page.locator('[data-testid="architect-panel"][data-architect-board-id]');
  const boards = await page.evaluate(() => window.__neonfall!.snapshot!.boards);
  const language = await page.locator('html').getAttribute('lang');
  const labels = gameplayLabels(language);
  const previousLanguage = getLanguage();
  setLanguage(isLanguage(language) ? language : 'en');
  const messages = Object.fromEntries(BLUEPRINT_IDS.map((id) =>
    [id, { name: blueprintName(id), hint: blueprintHint(id), requirement: blueprintRequirement(id) }]));
  setLanguage(previousLanguage);
  await expect(panels).toHaveCount(boards.length);
  const canvas = (await page.locator('canvas').boundingBox())!;
  expect(canvas).toMatchObject({ x: 0, y: 0, ...page.viewportSize()! });
  const clock = (await page.getByRole('group', { name: labels.clock, exact: true }).boundingBox())!;
  const menu = (await page.getByRole('button', { name: labels.menu, exact: true }).boundingBox())!;
  const actualPit = await page.evaluate(() => {
    const game = window.__neonfall!;
    return { well: game.well, cell: game.columnPixels,
      index: Math.max(0, game.snapshot!.boards.findIndex((board) =>
        board.pilots.some((pilot) => pilot.playerId === game.localPlayerId))) };
  });
  expect(actualPit.well, 'Architect retains the corresponding ordinary owned-well bounds').toEqual(layout.boards[actualPit.index]!.well);
  expect(actualPit.cell).toBe(layout.boards[actualPit.index]!.cell);
  const overlap = (a: typeof canvas, b: typeof canvas) =>
    a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0 &&
    a.x < b.x + b.width - 1 && a.x + a.width > b.x + 1 &&
    a.y < b.y + b.height - 1 && a.y + a.height > b.y + 1;
  const cssQuantum = 1 / 64;
  const allStatistics = await page.locator('[data-board-id]').evaluateAll((elements) => elements.map((element) => {
    const bounds = element.getBoundingClientRect();
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  }));
  const measured: Array<typeof canvas> = [];
  for (const [index, board] of boards.entries()) {
    const panel = page.locator(`[data-testid="architect-panel"][data-architect-board-id="${board.boardId}"]`);
    await expect(panel).toHaveCount(1);
    await expect(panel).toBeVisible();
    await expect(panel).toHaveAttribute('data-architect-layout', /^(full|dense|stacked|inline|column)$/);
    await expect(panel).toHaveAttribute('data-architect-placement', /^(lane|gap)$/);
    await expect.poll(() => panel.evaluate((element, messages) => {
      const board = window.__neonfall!.snapshot!.boards.find((board) => board.boardId === element.getAttribute('data-architect-board-id'))!;
      const message = messages[board.architect!.current]!;
      return element.getAttribute('data-blueprint') === board.architect!.current &&
        Number(element.getAttribute('data-progress')) === board.architect!.progress &&
        Number(element.getAttribute('data-completed')) === board.architect!.completed &&
        element.querySelector('[data-architect-value="name"]')?.textContent === message.name &&
        element.querySelector('[data-testid="architect-hint"]')?.textContent === message.hint &&
        element.getAttribute('aria-description') === message.requirement &&
        element.querySelector('[data-architect-value="progress"]')?.textContent === `${board.architect!.progress}/${board.architect!.target}` &&
        element.querySelector('[data-architect-value="bonus"]')?.textContent === `+${element.getAttribute('data-speed-bonus')}`;
    }, messages)).toBe(true);
    const kind = await panel.getAttribute('data-architect-layout');
    const box = (await panel.boundingBox())!;
    expect(box.width, `${board.boardId} must reserve a visible summary`).toBeGreaterThanOrEqual(
      kind === 'column' ? 32 : kind === 'stacked' ? 50 : kind === 'dense' ? 96 : 64,
    );
    expect(box.height).toBe(kind === 'full' || kind === 'column' ? 36 : kind === 'inline' ? 12 : 24);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(canvas.width + 1);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(canvas.height + 1);
    expect(overlap(box, clock), `${board.boardId} overlaps clock`).toBe(false);
    expect(overlap(box, menu), `${board.boardId} overlaps Menu`).toBe(false);
    for (const other of measured) expect(overlap(box, other), 'well panels overlap').toBe(false);
    measured.push(box);
    const geometry = layout.boards[index]!;
    for (const reserved of layout.boards.flatMap((well) =>
      [well.well, well.garbage, ...well.pilots.flatMap((pilot) => [pilot.label, pilot.hold, pilot.next])])) {
      expect(overlap(box, { ...reserved, x: reserved.x + canvas.x, y: reserved.y + canvas.y }),
        `${board.boardId} overlaps gameplay chrome`).toBe(false);
    }
    for (const stats of allStatistics) expect(overlap(box, stats), `${board.boardId} overlaps displayed statistics`).toBe(false);
    const statistics = page.locator(`[data-board-id="${board.boardId}"]`);
    await expect(statistics).toHaveAttribute('data-architect-stats-inset', /\d/);
    const inset = Number(await statistics.getAttribute('data-architect-stats-inset'));
    expect(Number.isFinite(inset)).toBe(true);
    expect(inset).toBeGreaterThanOrEqual(0);
    expect(inset).toBeLessThanOrEqual(12);
    const scoreHeight = Math.max(10, 20 - inset);
    const detailsHeight = geometry.header.height - inset - scoreHeight;
    expect(scoreHeight).toBeGreaterThanOrEqual(10);
    expect(detailsHeight).toBeGreaterThanOrEqual(10);
    const statsBox = (await statistics.boundingBox())!;
    // Fractional opponent lanes are quantized to 1/64px by CSS layout.
    expect(Math.abs(statsBox.x - (canvas.x + geometry.header.x))).toBeLessThanOrEqual(cssQuantum);
    expect(Math.abs(statsBox.y - (canvas.y + geometry.header.y + inset))).toBeLessThanOrEqual(cssQuantum);
    expect(statsBox.width).toBe(geometry.header.width);
    expect(Math.abs(statsBox.height - (geometry.header.height - inset))).toBeLessThanOrEqual(cssQuantum);
    expect(overlap(box, statsBox), `${board.boardId} overlaps rendered statistics`).toBe(false);
    const rows = await statistics.locator('[data-stat-row]').evaluateAll((elements) => elements.map((element) => {
      const bounds = element.getBoundingClientRect();
      return { row: element.getAttribute('data-stat-row'), text: element.textContent ?? '',
        x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    }));
    expect(rows.map((row) => row.row)).toEqual(['score', 'details']);
    for (const [index, height] of [scoreHeight, detailsHeight].entries()) {
      expect(rows[index]!.height).toBeGreaterThanOrEqual(10);
      expect(Math.abs(rows[index]!.height - height)).toBeLessThanOrEqual(cssQuantum);
    }
    for (const row of rows) expect(overlap(box, row), `${board.boardId} overlaps ${row.row} row`).toBe(false);
    const values = await statistics.locator('[data-stat]').evaluateAll((elements) => elements.map((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const bounds = element.getBoundingClientRect();
      const painted = range.getBoundingClientRect();
      const visibleStats = element.closest('[data-board-id]')!.getBoundingClientRect();
      const style = getComputedStyle(element);
      const measuring = document.createElement('canvas').getContext('2d')!;
      measuring.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const ink = measuring.measureText(element.textContent ?? '');
      // Range includes the font's em box, which can exceed its unclipped CSS line.
      const baseline = painted.bottom - ink.fontBoundingBoxDescent;
      const inkTop = baseline - ink.actualBoundingBoxAscent;
      const inkBottom = baseline + ink.actualBoundingBoxDescent;
      return { stat: element.getAttribute('data-stat'), text: element.textContent,
        x: painted.x, y: inkTop, width: painted.width, height: inkBottom - inkTop,
        font: Number.parseFloat(style.fontSize),
        fontBoxHeight: ink.fontBoundingBoxAscent + ink.fontBoundingBoxDescent, rangeHeight: painted.height,
        fits: element.scrollWidth <= element.clientWidth + 1 &&
          painted.left >= bounds.left - 1 && painted.right <= bounds.right + 1 &&
          inkTop >= visibleStats.top - 1 && inkBottom <= visibleStats.bottom + 1 };
    }));
    expect(values.map((value) => value.stat)).toEqual(['score', 'lines', 'level']);
    const expectedDetailsFont = Math.min(11, detailsHeight, (geometry.header.width - 4) / (rows[1]!.text.length * 0.65));
    for (const value of values) {
      if (value.stat === 'score') {
        expect(value.font, `${board.boardId} score`).toBeGreaterThanOrEqual(10);
        expect(value.font + 0.0001, `${board.boardId} score row cap`).toBeGreaterThanOrEqual(Math.min(11, scoreHeight));
      }
      else expect(value.font, `${board.boardId} respects the compact details cap`).toBeCloseTo(expectedDetailsFont, 3);
      expect(Math.abs(value.fontBoxHeight - value.rangeHeight), `${board.boardId} actual font baseline`).toBeLessThanOrEqual(1);
      expect(value.fits, `${board.boardId} ${value.stat} ${value.text}`).toBe(true);
      expect(overlap(box, value), `${board.boardId} overlaps actual ${value.stat} text`).toBe(false);
    }
    const text = await panel.evaluate((element) => ({
      overflow: getComputedStyle(element).overflow,
      requirement: element.getAttribute('aria-description'),
      hint: element.querySelector('[data-testid="architect-hint"]')!.textContent,
      labels: [...element.querySelectorAll('[data-architect-value]')].map((label) => {
        const bounds = label.getBoundingClientRect();
        const style = getComputedStyle(label);
        const parent = element.getBoundingClientRect();
        return {
          value: label.getAttribute('data-architect-value'),
          x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
          font: Number.parseFloat(style.fontSize),
          clipped: label.scrollWidth > label.clientWidth + 1,
          ellipsis: style.textOverflow,
          visible: bounds.width > 0 && bounds.height > 0 && style.visibility === 'visible' && style.display !== 'none' &&
            style.clipPath === 'none' && Number(style.opacity) > 0,
          fits: bounds.left >= parent.left - 1 && bounds.right <= parent.right + 1 &&
            bounds.top >= parent.top - 1 && bounds.bottom <= parent.bottom + 1 &&
            label.scrollHeight <= label.clientHeight + 1,
        };
      }),
    }));
    expect(text.overflow).toBe('hidden');
    expect(text.requirement).toBeTruthy();
    expect(text.hint).toBeTruthy();
    expect(text.labels.map((label) => label.value)).toEqual(['name', 'progress', 'bonus']);
    for (const label of text.labels) {
      expect(label.visible, `${board.boardId} name, progress and bonus stay visible`).toBe(true);
      expect(label.fits, `${board.boardId} summary stays within its paint boundary`).toBe(true);
      expect(label.font).toBeGreaterThanOrEqual(11);
      if (label.value === 'name') {
        if (label.clipped) expect(label.ellipsis).toBe('ellipsis');
      } else expect(label.clipped, `${board.boardId} numeric fields must not truncate`).toBe(false);
    }
    for (let label = 0; label < text.labels.length; label++) {
      for (const other of text.labels.slice(label + 1)) {
        expect(overlap(text.labels[label]!, other), `${board.boardId} objective fields overlap`).toBe(false);
      }
    }
    if (kind === 'full' || kind === 'dense') {
      await expect(panel.getByTestId('architect-hint')).toBeVisible();
      expect(await panel.getByTestId('architect-hint').evaluate((element) =>
        getComputedStyle(element).clipPath === 'none' && element.clientHeight >= 12)).toBe(true);
    }
    const colored = await page.locator('canvas').evaluate((element, well) => {
      const surface = element as HTMLCanvasElement;
      const scale = surface.width / surface.getBoundingClientRect().width;
      const pixels = surface.getContext('2d')!.getImageData(Math.floor(well.x * scale), Math.floor(well.y * scale),
        Math.floor(well.width * scale), Math.floor(well.height * scale)).data;
      let colored = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const high = Math.max(pixels[i], pixels[i + 1], pixels[i + 2]);
        if (high > 120 && high - Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) > 60) colored++;
      }
      return colored;
    }, geometry.well);
    expect(colored, `${board.boardId} must paint real piece pixels`).toBeGreaterThan(20);
  }
  return layout;
}

export async function mockDailyWinnerReplay(page: Page, mode: DailyModeId, day: 'today' | 'yesterday' = 'yesterday'): Promise<DailyReplay> {
  const now = Date.now();
  const today = dailyWindow(now);
  const yesterday = dailyWindow(now - 86400000);
  const window = day === 'today' ? today : yesterday;
  const challenge: DailyChallenge = { ...window, id: dailyChallengeId(window.date, mode), mode, seed: 42, rulesVersion: DAILY_RULES_VERSION };
  const match = new Match(localMatchConfig({ ...dailyMatchRequest(challenge), gameConfig: { rotationMode: 'stable', softDropMultiplier: 40 } }));
  const frames: MatchReplayFrame[] = [];
  for (let tick = 1; !match.finished && tick <= 3600; tick++) {
    if (tick >= 600 && tick % 30 === 0) {
      const frame: MatchReplayFrame = { tick, playerId: 'p1', actions: ['rotateCw', 'hardDrop'] };
      frames.push(frame);
      match.enqueue(frame.playerId, frame.actions);
    }
    match.advance();
  }
  expect(match.finished).toBe(true);
  const snapshot = match.snapshot();
  const stats = snapshot.boards[0].stats;
  const replayId = '00000000-0000-4000-8000-000000000042';
  const replay: DailyReplay = { version: DAILY_REPLAY_VERSION, replayId, challenge, rotationMode: 'stable', softDropMultiplier: 40,
    frames, totalTicks: snapshot.tick, entry: { replayId, rank: 1, isMine: false,
      name: 'ABCDEFGHIJKLMNOPQRST', country: 'CA', controlType: 'keyboard', playerCount: 1,
      score: stats.score, lines: stats.lines, level: stats.level, elapsedTicks: stats.elapsedTicks,
      piecesPlaced: stats.piecesPlaced, createdAt: window.startsAt + 120000,
    } };
  await page.route((url) => url.pathname === '/daily', (route) => route.fulfill({ json: {
    serverNow: now, today: today.date, yesterday: yesterday.date,
    challenges: DAILY_MODES.map((mode) => ({ ...today, id: dailyChallengeId(today.date, mode), mode, seed: 42, rulesVersion: DAILY_RULES_VERSION })),
  } }));
  await page.route((url) => url.pathname.endsWith('/daily/leaderboard'), (route) => {
    const url = new URL(route.request().url());
    const date = url.searchParams.get('day');
    const selected = date === challenge.date && url.searchParams.get('mode') === mode;
    return route.fulfill({ json: { date, mode: url.searchParams.get('mode'), serverNow: now,
      endsAt: Date.parse(`${date}T05:00:00Z`) + 86400000, entries: selected ? [replay.entry] : [], own: [],
    } });
  });
  await page.route((url) => url.pathname === '/daily/replay', (route) => route.fulfill({ json: replay }));
  return replay;
}

/** What a spec can see of the live match, mirrored out of the page's test hook. */
export interface MatchView {
  matchId: string;
  blockGeometry: 'planar' | 'projected3d';
  tick: number;
  finished: boolean;
  status: string;
  score: number;
  lines: number;
  piecesPlaced: number;
  filled: number;
  /** Deepest occupied row, or -1 when the board is empty. Rows grow downward. */
  lowestRow: number;
  height: number;
  hold: string | null;
  holdLocked: boolean;
  active: { type: string; rotation: number; projectedOrientation?: number; x: number; y: number } | null;
  /** The seat this client owns, and the index of the board carrying it. */
  localPlayerId: string | null;
  localBoardIndex: number;
}

export type SoloMode = 'Marathon' | 'Sprint' | 'Ultra' | 'Blitz' | 'Chill' | 'Cosmic' | 'Architect';

/**
 * `renderer=null` keeps the canvas work out of the way, `e2e` turns on the read-only
 * state hook. A fixed Math.random makes the piece sequence repeatable.
 */
export async function openApp(page: Page, options: { seed?: boolean } = {}): Promise<void> {
  await prepareFastCountdown(page.context());
  if (options.seed) {
    await page.addInitScript(() => {
      Math.random = () => 0.4242;
    });
  }
  await page.goto('/?e2e=1&renderer=null');
}

export async function expectMenuBack(page: Page, label = 'Back', position: 'top' | 'bottom' = 'bottom'): Promise<Locator> {
  const navigation = page.getByRole('navigation', { name: 'Page navigation', exact: true });
  await expect(navigation.getByRole('button')).toHaveCount(1);
  const control = page.getByRole('button', { name: label, exact: true });
  await expect(control).toHaveCount(1);
  await control.scrollIntoViewIfNeeded();
  await expect(control).toBeInViewport();
  await expect(control).toHaveAttribute('title', label);
  await expect(control).toHaveText(label);
  const bounds = (await control.boundingBox())!;
  const placement = await navigation.evaluate((element, position) => {
    const contentElement = (position === 'top' ? element.nextElementSibling : element.previousElementSibling)!;
    const content = contentElement.getBoundingClientRect();
    return {
      left: content.left, right: content.right, top: content.top, bottom: content.bottom,
      overflow: getComputedStyle(contentElement).overflowY,
      first: element.previousElementSibling === null, last: element.nextElementSibling === null,
    };
  }, position);
  expect(bounds.x).toBeCloseTo(placement.left, 1);
  expect(bounds.x + bounds.width).toBeCloseTo(placement.right, 1);
  expect(bounds.height).toBeGreaterThanOrEqual(44);
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  if (position === 'top') {
    expect(placement.first).toBe(true);
    expect(bounds.y).toBeLessThan(100);
    expect(placement.top).toBeGreaterThanOrEqual(bounds.y + bounds.height);
    expect(placement.overflow).toBe('auto');
  } else {
    expect(bounds.y).toBeGreaterThanOrEqual(placement.bottom);
    expect(placement.last).toBe(true);
  }
  return control;
}

/**
 * How to play opens on a topic list, so a subject has to be chosen before its rules exist in the
 * page. The attribute is the same in every language.
 */
export async function openHelpTopic(page: Page, topic: string): Promise<void> {
  const entry = page.locator(`[data-help-topic="${topic}"]`);
  await expect(entry).toBeVisible();
  expect((await entry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await entry.click();
  await expect(page.locator('[data-help-topic]')).toHaveCount(0);
  await expect(page.locator('section').first()).toBeVisible();
}

/** Settings opens on a section list; the attribute is the same in every language. */
export async function openSettingsSection(page: Page, section: string, { tap = false } = {}): Promise<void> {
  const entry = page.locator(`[data-settings-section="${section}"]`);
  await expect(entry).toBeVisible();
  expect((await entry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await (tap ? entry.tap() : entry.click());
  await expect(page.locator(`[data-settings-open="${section}"]`)).toBeVisible();
  await expect(page.locator('[data-settings-section]')).toHaveCount(0);
}

/** Server status, Credits, Legal and the build line live on About, one link below the main menu. */
export async function openAbout(page: Page, { tap = false } = {}): Promise<void> {
  const entry = page.locator('[data-about-entry]');
  await expect(entry).toBeVisible();
  await (tap ? entry.tap() : entry.click());
  await expect(page.locator('[data-server-status-entry]')).toBeVisible();
}

/** Climbs out of an open Settings section, if any, then leaves Settings with Done. */
export async function leaveSettings(page: Page, { tap = false } = {}): Promise<void> {
  if (await page.locator('[data-settings-open]').isVisible()) {
    const back = page.getByRole('button', { name: 'Back', exact: true });
    await (tap ? back.tap() : back.click());
    await expect(page.locator('[data-settings-section]').first()).toBeVisible();
  }
  const done = page.getByRole('button', { name: 'Done', exact: true });
  await (tap ? done.tap() : done.click());
  await expect(page.locator('[data-settings-section]')).toHaveCount(0);
}

const MENU_BACK = { en: 'Back', fr: 'Retour', ja: '戻る', ru: 'Назад' } as const;

/** From the Settings list, picks a language in General and returns to the (now translated) list. */
export async function chooseLanguage(page: Page, language: string, { tap = false } = {}): Promise<void> {
  await openSettingsSection(page, 'general', { tap });
  const select = page.locator('#language');
  expect((await select.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await select.selectOption(language);
  await expect(page.locator('html')).toHaveAttribute('lang', language);
  const back = page.getByRole('button', { name: MENU_BACK[language as keyof typeof MENU_BACK], exact: true });
  await (tap ? back.tap() : back.click());
  await expect(page.locator('[data-settings-section]').first()).toBeVisible();
}

/**
 * The browser or OS Back button. The page must already hold its one same-URL guard entry, and
 * handling the press must leave the URL and history length exactly as they were.
 */
export async function pressSystemBack(page: Page): Promise<void> {
  const guarded = () => page.evaluate(() => (history.state as { neonfallBack?: unknown } | null)?.neonfallBack === true);
  await expect.poll(guarded).toBe(true);
  const url = page.url();
  const length = await page.evaluate(() => history.length);
  await page.goBack();
  await expect.poll(guarded).toBe(true);
  expect(page.url()).toBe(url);
  expect(await page.evaluate(() => history.length)).toBe(length);
}

interface ObservedMusic {
  __music: { node: AudioBufferSourceNode; track: string; level: GainNode | null; stopped: boolean }[];
  __mediaPlays: number;
}

/**
 * Music loops through Web Audio, so each started source is named by the /music/ file its buffer
 * was decoded from. Media element plays are counted too: any would raise the mobile media notification.
 */
export async function observeMusic(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const observed = window as unknown as ObservedMusic;
    observed.__music = [];
    observed.__mediaPlays = 0;
    const tracks = new WeakMap<object, string>();
    const levels = new WeakMap<AudioNode, GainNode>();
    const arrayBuffer = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = async function (this: Response) {
      const bytes = await arrayBuffer.call(this);
      if (this.url.includes('/music/')) tracks.set(bytes, new URL(this.url).pathname);
      return bytes;
    };
    const decode = BaseAudioContext.prototype.decodeAudioData;
    BaseAudioContext.prototype.decodeAudioData = function (this: BaseAudioContext, bytes: ArrayBuffer, ...rest: []) {
      const track = tracks.get(bytes);
      const decoded = decode.call(this, bytes, ...rest);
      if (track) void decoded.then((buffer) => { tracks.set(buffer, track); }, () => undefined);
      return decoded;
    };
    const connect = AudioNode.prototype.connect as (this: AudioNode, destination: AudioNode, ...rest: number[]) => AudioNode;
    AudioNode.prototype.connect = function (this: AudioNode, destination: AudioNode, ...rest: number[]) {
      if (this instanceof AudioBufferSourceNode && destination instanceof GainNode) levels.set(this, destination);
      return connect.call(this, destination, ...rest);
    } as typeof AudioNode.prototype.connect;
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...args: Parameters<typeof start>) {
      const track = this.buffer ? tracks.get(this.buffer) : undefined;
      if (track) observed.__music.push({ node: this, track, level: levels.get(this) ?? null, stopped: false });
      return start.apply(this, args);
    };
    const stop = AudioBufferSourceNode.prototype.stop;
    AudioBufferSourceNode.prototype.stop = function (this: AudioBufferSourceNode, ...args: Parameters<typeof stop>) {
      for (const entry of observed.__music) if (entry.node === this) entry.stopped = true;
      return stop.apply(this, args);
    };
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      observed.__mediaPlays++;
      return play.call(this);
    };
  });
}

/** Tracks audibly playing right now: started, not stopped, on a running audio clock. */
export async function playingMusic(page: Page): Promise<{ track: string; loop: boolean; volume: number | null }[]> {
  return page.evaluate(() => (window as unknown as ObservedMusic).__music
    .filter((entry) => !entry.stopped && entry.node.context.state === 'running')
    .map((entry) => ({ track: entry.track, loop: entry.node.loop, volume: entry.level?.gain.value ?? null })));
}

export async function playingTracks(page: Page): Promise<string[]> {
  return (await playingMusic(page)).map((entry) => entry.track);
}

export async function mediaElementPlays(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as ObservedMusic).__mediaPlays);
}

/**
 * Tests name guests for readability, but the app and server admit only dealt Anon-##### tags, so
 * each readable name stands for one stable tag. Anon tags pass through unchanged.
 */
export function anonTagFor(name: string): string {
  if (isAnonGuestTag(name)) return name;
  for (let salt = 0; ; salt++) {
    let hash = 0x811c9dc5;
    for (const character of `${name}:${salt}`) hash = Math.imul(hash ^ character.codePointAt(0)!, 0x01000193);
    const tag = `Anon-${String((hash >>> 0) % 100_000).padStart(5, '0')}`;
    if (isAnonGuestTag(tag)) return tag;
  }
}

/** How other screens show a guest's gamer tag. */
export function guestTag(name: string): string {
  return `~${anonTagFor(name)}`;
}

export async function presetOnline(page: Page, name = 'PlayerOne'): Promise<void> {
  await page.addInitScript((nickname) => {
    const saved = JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}') as Record<string, unknown>;
    localStorage.setItem('neonfall.v1', JSON.stringify({ ...saved, networkMode: 'online', nickname }));
  }, anonTagFor(name));
}

/** Back climbs one screen at a time; keep climbing until the main screen, whose controls some flows need. */
export async function climbToMainMenu(page: Page): Promise<void> {
  const main = page.getByRole('group', { name: 'Connection mode' });
  const back = page.getByRole('button', { name: 'Back', exact: true });
  for (let level = 0; level < 6; level++) {
    await expect(main.or(back).first()).toBeVisible();
    if (await main.isVisible()) return;
    await back.click();
  }
  await expect(main).toBeVisible();
}

/**
 * Turns Online on. A named guest is set up through saved storage first, since guests cannot choose
 * a tag in the app; without a name the guest keeps the anonymous tag the Go online dialog deals.
 */
export async function enableOnline(page: Page, name?: string): Promise<void> {
  const control = page.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: 'Online', exact: true });
  if (name !== undefined) await setGuestGamerTag(page, name);
  if (await control.getAttribute('aria-pressed') === 'true') return;
  await control.click();
  const dialog = page.locator('dialog[data-go-online]');
  await expect(control.or(dialog.getByRole('button', { name: 'Continue', exact: true }))
    .and(page.locator(':is([aria-pressed="true"], [type="submit"])'))).toBeVisible();
  if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(control).toHaveAttribute('aria-pressed', 'true');
}

export async function openOnlineRoomSetup(page: Page, nickname: string, draw = false): Promise<void> {
  await prepareFastCountdown(page.context());
  await page.goto(draw ? '/?e2e=1' : '/?e2e=1&renderer=null');
  await enableOnline(page, nickname);
  if (await page.evaluate(() => localStorage.getItem('neonfall.account.v1') !== null)) {
    await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
  }
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Online/ }).click();
}

/**
 * Guests cannot rename themselves in the app, so tests give one a known tag through its saved
 * settings, applied the way another tab's change is. A signed-in page keeps showing its account tag.
 */
export async function setGuestGamerTag(page: Page, name: string): Promise<void> {
  const signedIn = await page.evaluate((nickname) => {
    const saved = JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}') as Record<string, unknown>;
    localStorage.setItem('neonfall.v1', JSON.stringify({ ...saved, nickname }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'neonfall.v1' }));
    return localStorage.getItem('neonfall.account.v1') !== null;
  }, anonTagFor(name));
  // A restoring account still shows the guest tag until its session returns, then hides it.
  if (signedIn) return;
  const shown = page.locator('[data-guest-name]');
  if (await page.getByRole('group', { name: 'Connection mode' }).getByRole('button', { name: 'Online', exact: true })
    .getAttribute('aria-pressed') === 'true' && await shown.count() > 0) await expect(shown).toHaveText(guestTag(name));
}

export async function hostRoom(page: Page, nickname: string, draw = false, visibility: RoomVisibility = 'private'): Promise<string> {
  await openOnlineRoomSetup(page, nickname, draw);
  await page.getByRole('button', { name: 'Host a room', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Max players', exact: true })).toHaveCount(0);
  // Public is preselected; tests that need an unlisted room must say so, or they would fill the shared directory.
  await page.getByRole('group', { name: 'Room visibility' })
    .getByRole('button', { name: visibility === 'public' ? 'Public' : 'Private', exact: true }).click();
  await page.getByRole('button', { name: 'Create room' }).click();
  await expect(page.getByRole('heading', { name: 'Lobby' })).toBeVisible();
  const code = (await page.locator('button[title="Copy code"]').innerText()).trim();
  expect(code).toMatch(/^[A-Z0-9]{6}$/);
  return code;
}

export async function joinRoom(page: Page, nickname: string, code: string, draw = false): Promise<void> {
  await openOnlineRoomSetup(page, nickname, draw);
  await page.locator('#code').fill(code);
  await page.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Lobby' })).toBeVisible();
}

export const LOBBY_FEEDBACK_PHRASES = [
  'Hi!', 'One moment', "Let's go!", 'Good game!', 'Play again?', 'Thanks!', 'Good luck!', 'Last game for me', 'Nice one!',
] as const;

export async function expectLobbyFeedbackChoices(page: Page): Promise<Locator> {
  const dialog = page.getByRole('dialog', { name: 'Say', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('textbox')).toHaveCount(0);
  await expect(dialog.getByRole('button')).toHaveCount(10);
  const measurements = await dialog.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return {
      fits: bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth + 1 && bounds.bottom <= innerHeight + 1 && element.scrollWidth <= element.clientWidth + 1,
      buttons: [...element.querySelectorAll('button')].map((button) => ({
        label: button.getAttribute('aria-label') ?? button.textContent?.trim(),
        width: button.getBoundingClientRect().width, height: button.getBoundingClientRect().height,
        textFits: button.scrollWidth <= button.clientWidth + 1 && button.scrollHeight <= button.clientHeight + 1,
      })),
    };
  });
  expect(measurements.fits, JSON.stringify(measurements)).toBe(true);
  expect(measurements.buttons.map((button) => button.label)).toEqual(['Close', ...LOBBY_FEEDBACK_PHRASES]);
  for (const button of measurements.buttons) {
    expect(button.width, button.label).toBeGreaterThanOrEqual(44);
    expect(button.height, button.label).toBeGreaterThanOrEqual(44);
    expect(button.textFits, button.label).toBe(true);
  }
  return dialog;
}

export async function startSolo(
  page: Page,
  mode: SoloMode = 'Marathon',
  { fastCountdown = false, chillLevel = 1 }: { fastCountdown?: boolean; chillLevel?: number } = {},
): Promise<void> {
  // Quitting a solo game returns to the Single Player menu, which may already be open.
  if (!(await page.getByRole('heading', { name: 'Single Player', exact: true }).isVisible())) {
    await page.getByRole('button', { name: /Single Player/ }).click();
  }
  const choice = page.locator(`button[aria-describedby="solo-${mode.toLowerCase()}-eligibility"]`);
  await expect(choice).toHaveAccessibleName(new RegExp(`^${mode === 'Chill' ? 'Practice' : mode}`));
  await choice.click();
  if (mode === 'Chill') {
    await expect(page.getByRole('dialog', { name: 'Practice', exact: true })).toBeVisible();
    const slider = page.getByRole('slider', { name: 'Practice level', exact: true });
    await slider.press('Home');
    for (let level = 1; level < chillLevel; level++) await slider.press('ArrowRight');
    await page.getByRole('dialog').getByRole('button', { name: 'Start', exact: true }).click();
  }
  if (fastCountdown && !hasFastCountdown(page)) {
    await expect.poll(() => readMatch(page), {
      timeout: 15_000, intervals: [50, 100, 250],
    }).not.toBeNull();
    if ((await match(page)).tick === 0) await page.clock.runFor(COUNTDOWN_SECONDS * 1000);
    await page.clock.resume();
  }
  await waitForPiece(page);
}

/**
 * Starts an ordinary solo Marathon dealt from `seed`. Players can no longer choose a deal, so the test
 * pins the one `MatchSession` draws: a solo Marathon resolves to `floor(Math.random() * 0x7fffffff) + 1`.
 * `Math.random` stays fixed until the first piece is drawn, then the native generator returns. A signed-in
 * Online ranked start plays the server's run-ticket seed instead, so use a guest or Offline page.
 */
export async function startMarathonWithSeed(page: Page, seed: number): Promise<void> {
  if (!Number.isInteger(seed) || seed < 1 || seed > 0x7fffffff) throw new Error(`Invalid Marathon seed ${seed}`);
  await page.evaluate((target) => {
    const native = Math.random;
    const pinned = (target - 1 + 0.5) / 0x7fffffff;
    Object.assign(window, { __restoreRandom: () => { Math.random = native; } });
    Math.random = () => pinned;
  }, seed);
  try {
    await startSolo(page, 'Marathon');
  } finally {
    await page.evaluate(() => (window as unknown as { __restoreRandom?: () => void }).__restoreRandom?.());
  }
  // The hook never exposes the seed, so prove it from the deal: the opening piece and preview must match core's.
  const simulation = createMatch(soloMatchConfig({ gameMode: 'marathon', seed }));
  simulation.advance();
  const expected = simulation.snapshot().boards[0]!.pilots[0]!;
  const dealt = await page.evaluate(() => {
    const pilot = window.__neonfall?.snapshot?.boards[0]?.pilots[0];
    return pilot ? { placed: pilot.stats.piecesPlaced, queue: [pilot.active?.type ?? null, ...pilot.next.map((piece) => piece.type)] } : null;
  });
  expect(dealt?.placed, 'the pinned Marathon placed a piece before its deal was checked').toBe(0);
  expect(dealt?.queue, `the Marathon was not dealt from seed ${seed}`)
    .toEqual([expected.active?.type ?? null, ...expected.next.map((piece) => piece.type)]);
}

/** Two pilots sharing one well, which is the only place telling them apart matters. */
export async function startLocalCoop(page: Page, mode: SoloMode = 'Marathon'): Promise<void> {
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
  await page.getByRole('button', { name: /^Co-op One standard board/ }).click();
  if (mode !== 'Marathon') await page.getByRole('button', { name: new RegExp(`^${mode}`) }).click();
  await page.getByRole('button', { name: /^Start$/ }).click();
  await waitForPiece(page);
}

export async function startLocalVersus(page: Page, {
  playerCount = 2, reordered = false, cpu = false, war = false, mode = 'Marathon',
}: { playerCount?: number; reordered?: boolean; cpu?: boolean; war?: boolean; mode?: SoloMode } = {}): Promise<void> {
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Local/ }).click();
  if (mode !== 'Marathon') await page.getByRole('button', { name: new RegExp(`^${mode}`) }).click();
  if (playerCount !== 2) await page.getByRole('button', { name: String(playerCount), exact: true }).click();
  if (war) await page.getByRole('button', { name: /^Versus War One board/ }).click();
  if (cpu) await page.getByRole('button', { name: 'P2 CPU Easy', exact: true }).click();
  if (reordered) {
    await page.getByRole('button', { name: 'Board 1: Player 1', exact: true }).click();
    await page.getByRole('button', { name: /^Board 2: (Player|CPU) 2$/ }).click();
  }
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await waitForPiece(page);
  await waitForTick(page);
}

export async function readyPlayer(page: Page): Promise<void> {
  const ready = page.getByRole('button', { name: 'Ready', exact: true });
  if (await ready.isVisible()) await ready.click();
  await expect(page.getByRole('button', { name: 'Not ready', exact: true })).toBeVisible();
}

export async function startRoom(host: Page, others: Page[] = []): Promise<void> {
  for (const page of new Set([...others, host])) await readyPlayer(page);
  const start = host.getByRole('button', { name: 'Start match', exact: true });
  await expect(start).toBeEnabled();
  await start.click();
}

export async function readMatch(page: Page, playerId?: string): Promise<MatchView | null> {
  return page.evaluate((playerId) => {
    const snapshot = window.__neonfall?.snapshot;
    const owner = window.__neonfall?.localPlayerId ?? null;
    const board = playerId === undefined ? snapshot?.boards[0]
      : snapshot?.boards.find((candidate) => candidate.pilots.some((pilot) => pilot.playerId === playerId));
    const pilot = playerId === undefined ? board?.pilots[0]
      : board?.pilots.find((candidate) => candidate.playerId === playerId);
    if (!snapshot || !board) return null;

    let filled = 0;
    let lowestRow = -1;
    const { width } = board.dimensions;
    for (let i = 0; i < board.dimensions.width * board.dimensions.height; i++) {
      if (board.cells[i] === 0) continue;
      filled++;
      lowestRow = Math.max(lowestRow, Math.floor(i / width));
    }

    return {
      matchId: snapshot.matchId,
      blockGeometry: snapshot.blockGeometry ?? 'planar',
      tick: snapshot.tick,
      finished: snapshot.finished,
      status: board.status,
      score: board.stats.score,
      lines: board.stats.lines,
      piecesPlaced: pilot?.stats.piecesPlaced ?? 0,
      filled,
      lowestRow,
      height: board.dimensions.height,
      hold: pilot?.hold ?? null,
      holdLocked: pilot?.holdLocked ?? false,
      localPlayerId: owner,
      localBoardIndex: snapshot.boards.findIndex((entry) =>
        entry.pilots.some((seat) => seat.playerId === owner),
      ),
      active: pilot?.active
        ? {
            type: pilot.active.type,
            rotation: pilot.active.rotation,
            ...(pilot.active.projectedOrientation === undefined
              ? {} : { projectedOrientation: pilot.active.projectedOrientation }),
            x: pilot.active.x,
            y: pilot.active.y,
          }
        : null,
    };
  }, playerId);
}

/** The match view, failing the spec rather than returning null when nothing is running. */
export async function match(page: Page, playerId?: string): Promise<MatchView> {
  const view = await readMatch(page, playerId);
  expect(view, 'no match state published; is ?e2e=1 set?').not.toBeNull();
  return view as MatchView;
}

export async function waitForPiece(page: Page): Promise<void> {
  await expect
    .poll(async () => {
      const state = await readMatch(page);
      return state?.active != null && !state.finished;
    }, { timeout: 15_000, intervals: [50, 100, 250] })
    .toBe(true);
}

export async function expectGameplayHeader(page: Page): Promise<MatchLayout> {
  const labels = gameplayLabels(await page.locator('html').getAttribute('lang'));
  const clock = page.getByRole('group', { name: labels.clock, exact: true });
  const menu = page.getByRole('button', { name: labels.menu, exact: true });
  await expect(clock).toBeVisible();
  await expect(menu).toBeVisible();
  const readHeader = () => page.evaluate((labels) => {
    const canvas = document.querySelector('canvas');
    const clock = [...document.querySelectorAll('[role="group"]')].find((element) => element.getAttribute('aria-label') === labels.clock);
    const menu = [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === labels.menu);
    const snapshot = window.__neonfall?.snapshot;
    if (!canvas || !clock || !menu || !snapshot) throw new Error('Gameplay header is not ready');
    const measure = (element: Element) => {
      const bounds = element.getBoundingClientRect();
      return {
        x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
        visible: bounds.width > 0 && bounds.height > 0 && getComputedStyle(element).visibility === 'visible',
      };
    };
    const bounds = canvas.getBoundingClientRect();
    const owner = window.__neonfall!.localPlayerId;
    const settings = JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}') as { settings?: { focusLocalBoard?: boolean } };
    return {
      x: bounds.x, y: bounds.y, width: Math.floor(bounds.width), height: Math.floor(bounds.height),
      clock: measure(clock), menu: measure(menu),
      clockText: [...clock.querySelectorAll('span')].map(measure),
      stats: [...document.querySelectorAll('[role="group"][data-board-id]')].map((element) => ({
        label: element.getAttribute('aria-label'), bounds: measure(element),
        fits: element.scrollWidth <= element.clientWidth + 1,
      })),
      documentFits: document.documentElement.scrollWidth <= innerWidth,
      boards: snapshot.boards.map(board => ({
        boardId: board.boardId,
        players: board.players.map(player => player.name),
        dimensions: board.dimensions,
        pilotCount: board.pilots.length,
        gutter: snapshot.matchMode === 'versusWar' || snapshot.matchMode === 'teamWar',
      })),
      focusIndex: settings.settings?.focusLocalBoard && owner
        ? snapshot.boards.findIndex(board => board.pilots.some(pilot => pilot.playerId === owner))
        : null,
    };
  }, labels);
  const observed: { view: Awaited<ReturnType<typeof readHeader>> | null } = { view: null };
  await expect(async () => {
    const view = await readHeader();
    const layout = computeMatchLayout(view.width, view.height, view.boards, 2, view.focusIndex);
    const clockBounds = view.clock;
    const menuBounds = view.menu;
    expect(clockBounds.visible).toBe(true);
    expect(menuBounds.visible).toBe(true);
    expect(menuBounds.height).toBeGreaterThanOrEqual(44);
    expect(menuBounds.width).toBeGreaterThanOrEqual(44);
    expect(menuBounds.y).toBe(view.y);
    expect(menuBounds.x + menuBounds.width).toBeCloseTo(view.x + view.width - 12, 0);
    expect(clockBounds.y).toBe(view.y);
    expect(clockBounds.x + clockBounds.width / 2, 'clock should remain centered').toBeCloseTo(view.x + view.width / 2, 0);
    expect(clockBounds.x + clockBounds.width).toBeLessThanOrEqual(menuBounds.x);
    expect(clockBounds.y + clockBounds.height).toBeLessThanOrEqual(view.y + MATCH_TOOLBAR_HEIGHT);
    for (const bounds of view.clockText) {
      expect(bounds.x + bounds.width / 2).toBeCloseTo(view.x + view.width / 2, 0);
    }
    expect(view.stats).toHaveLength(view.boards.length);
    for (const [boardIndex] of view.boards.entries()) {
      const geometry = layout.boards[boardIndex]!;
      const stats = view.stats.filter((group) => group.label === labels.statistics[boardIndex]);
      expect(stats).toHaveLength(1);
      const { bounds, fits } = stats[0]!;
      expect(bounds.visible).toBe(true);
      expect(bounds.x).toBeCloseTo(view.x + geometry.well.x, 1);
      expect(bounds.width).toBe(geometry.well.width);
      expect(bounds.y).toBeGreaterThanOrEqual(menuBounds.y + menuBounds.height);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(view.y + geometry.pilots[0]!.label.y);
      expect(fits).toBe(true);
    }
    expect(view.documentFits).toBe(true);
    observed.view = view;
  }).toPass({ timeout: 5000 });
  if (!observed.view) throw new Error('Gameplay header was not measured');
  const view = observed.view;
  const layout = computeMatchLayout(view.width, view.height, view.boards, 2, view.focusIndex);
  for (const [boardIndex, board] of view.boards.entries()) {
    const geometry = layout.boards[boardIndex]!;
    for (const [pilotIndex, name] of board.players.entries()) {
      if (view.boards.length === 1 && board.pilotCount === 1) continue;
      // Online guests show the guest marker before their tag; local, account and CPU names do not.
      const label = page.getByText(new RegExp(`^~?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
      const area = geometry.pilots[pilotIndex]!.label;
      await expect(async () => {
        const labels = await label.evaluateAll((elements) => elements.map((element) => {
          const bounds = element.getBoundingClientRect();
          return {
            x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
            visible: bounds.width > 0 && bounds.height > 0 && getComputedStyle(element).visibility === 'visible',
          };
        }));
        expect(labels, 'player label should be unique').toHaveLength(1);
        const labelBounds = labels[0]!;
        expect(labelBounds.visible).toBe(true);
        expect(labelBounds.x).toBeGreaterThanOrEqual(view.x + area.x);
        expect(labelBounds.x + labelBounds.width).toBeLessThanOrEqual(view.x + area.x + area.width);
        expect(labelBounds.y + labelBounds.height).toBeLessThanOrEqual(view.y + area.y + area.height + 1);
      }).toPass({ timeout: 5000 });
    }
  }
  await expect.poll(() => page.evaluate(() => window.__neonfall!.snapshot!.boards.every(board => {
    const stats = document.querySelector(`[data-board-id="${board.boardId}"]`)!;
    return ['score', 'lines', 'level'].every(stat => {
      const value = stats.querySelector(`[data-stat="${stat}"]`)?.textContent?.replace(/[^0-9]/g, '');
      return Number(value) === board.stats[stat as 'score' | 'lines' | 'level'];
    });
  }))).toBe(true);
  return layout;
}

export async function restartLocalMatch(page: Page, restart: () => Promise<void>): Promise<void> {
  const previousCanvas = await page.locator('canvas').elementHandle();
  if (!previousCanvas) throw new Error('No play surface to restart');
  try {
    await restart();
    await expect.poll(() => previousCanvas.evaluate(canvas => canvas.isConnected)).toBe(false);
    await waitForPiece(page);
    await waitForTick(page);
  } finally {
    await previousCanvas.dispose();
  }
}

interface PlayerDropTarget {
  playerId: string;
  key: string;
}

/** Wait for the worker/server to consume each drop; only one is accepted per tick. */
export async function dropPiece(page: Page, target?: PlayerDropTarget): Promise<void> {
  const before = await match(page, target?.playerId);
  expect(before.finished, 'cannot drop a piece after the match has finished').toBe(false);
  await dropFromSnapshot(page, before, target);
}

async function dropFromSnapshot(page: Page, before: MatchView, target?: PlayerDropTarget): Promise<void> {
  await page.keyboard.press(target?.key ?? 'Space');
  await expect.poll(async () => {
    const state = await readMatch(page, target?.playerId);
    return state?.matchId === before.matchId &&
      (state.finished || (target !== undefined && state.status !== 'playing') || state.piecesPlaced > before.piecesPlaced);
  }, {
    message: 'hard drop should place a piece or end the match',
    intervals: [16, 32, 50, 100],
  }).toBe(true);
  await waitForPieceOrFinish(page, target?.playerId);
}

async function waitForPieceOrFinish(page: Page, playerId?: string): Promise<void> {
  await expect.poll(async () => {
    const state = await readMatch(page, playerId);
    return state !== null && (state.finished || (playerId !== undefined && state.status !== 'playing') || state.active !== null);
  }, { timeout: 15_000, intervals: [50, 100, 250] }).toBe(true);
}

export async function finishMatch(page: Page): Promise<void> {
  await waitForPieceOrFinish(page);
  for (let attempt = 0; attempt < 100; attempt++) {
    const before = await match(page);
    if (before.finished) break;
    await dropFromSnapshot(page, before);
  }
  expect((await match(page)).finished, 'stacking pieces should finish the match').toBe(true);
}

export async function finishLocalPlayer(page: Page, target: PlayerDropTarget): Promise<void> {
  await waitForPieceOrFinish(page, target.playerId);
  for (let attempt = 0; attempt < 100; attempt++) {
    const before = await match(page, target.playerId);
    if (before.finished || before.status !== 'playing') break;
    await dropFromSnapshot(page, before, target);
  }
  const after = await match(page, target.playerId);
  expect(after.finished || after.status !== 'playing', 'stacking should end the selected board or match').toBe(true);
}

/** Waits for a new piece, which is how a spec knows the previous one locked. */
export async function waitForSpawnAfter(page: Page, filled: number): Promise<void> {
  await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBeGreaterThan(filled);
  await waitForPiece(page);
}

/**
 * Waits for the match clock to move, which is exactly what the count before play holds
 * back. Cheaper and more honest than watching for the digit to leave the DOM: it asks
 * whether the game is running, which is what every caller actually wants to know.
 */
export async function waitForTick(page: Page): Promise<void> {
  const before = (await readMatch(page))?.tick ?? 0;
  await expect
    .poll(async () => (await readMatch(page))?.tick ?? 0, { timeout: 15_000, intervals: [50, 100, 250] })
    .toBeGreaterThan(before);
}

/** Leaves the pause menu and waits out the count, landing back in a running match. */
export async function resumeMatch(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  await waitForTick(page);
}

export interface Point {
  x: number;
  y: number;
}

export async function playCentre(page: Page): Promise<Point> {
  const box = await page.locator('canvas').boundingBox();
  if (!box) throw new Error('play surface not found');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Width of a drawn column, which a sideways drag now follows. Read from the page rather
 * than hardcoded, so these tests stay honest on any viewport.
 */
export async function columnPixels(page: Page): Promise<number> {
  const measured = await page.evaluate(() => window.__neonfall?.columnPixels ?? 0);
  if (measured <= 0) throw new Error('column width not published');
  return measured;
}

export function observeNativeScroll(scrollable: Locator) {
  return scrollable.evaluateHandle((element) => {
    const initialTop = element.scrollTop;
    let started = false;
    let released = false;
    let cancelled = false;
    let scrolled = false;
    let ended = false;
    let disposed = false;
    let lastTop = initialTop;
    let lastFrame = performance.now();
    let quietSince = lastFrame;
    let stableFrames = 0;
    const reset = () => { quietSince = performance.now(); stableFrames = 0; };
    const onStart = () => { started = true; released = false; ended = false; reset(); };
    const onRelease = (event: Event) => {
      if (!(event instanceof TouchEvent) || !started || event.touches.length !== 0) return;
      released = true;
      reset();
    };
    const onCancel = () => { cancelled = true; released = false; };
    const onScroll = () => { scrolled = true; ended = false; reset(); };
    const onEnd = () => { ended = true; };
    const sample = (time: number) => {
      if (disposed) return;
      const top = element.scrollTop;
      if (top !== lastTop || time - lastFrame > 100 || document.hidden) {
        quietSince = time;
        stableFrames = 0;
      } else stableFrames++;
      lastTop = top;
      lastFrame = time;
      frame = requestAnimationFrame(sample);
    };
    let frame = requestAnimationFrame(sample);
    element.addEventListener('touchstart', onStart, { passive: true });
    element.addEventListener('touchend', onRelease, { passive: true });
    element.addEventListener('touchcancel', onCancel, { passive: true });
    element.addEventListener('scroll', onScroll, { passive: true });
    element.addEventListener('scrollend', onEnd, { passive: true });
    return {
      read: () => {
        const distance = Math.abs(element.scrollTop - initialTop);
        const quietMs = performance.now() - quietSince;
        const settled = stableFrames >= 3 && quietMs >= 200 && performance.now() - lastFrame <= 100 && element.scrollTop === lastTop;
        return { distance, released, cancelled, ended, settled, quietMs,
          ready: !disposed && element.isConnected && !document.hidden && started && released && !cancelled && scrolled && distance > 0 && settled };
      },
      dispose: () => {
        disposed = true;
        cancelAnimationFrame(frame);
        element.removeEventListener('touchstart', onStart);
        element.removeEventListener('touchend', onRelease);
        element.removeEventListener('touchcancel', onCancel);
        element.removeEventListener('scroll', onScroll);
        element.removeEventListener('scrollend', onEnd);
      },
    };
  });
}

/**
 * Touch has to go over CDP: Playwright's touchscreen only taps, and the hard drop flick
 * is gated on velocity, so the gesture needs several moves with controlled timestamps.
 */
export class Touch {
  private readonly session: CDPSession;
  private readonly browserTiming: boolean;
  private timestamp = 0;

  private constructor(session: CDPSession, browserTiming: boolean) {
    this.session = session;
    this.browserTiming = browserTiming;
  }

  static async open(page: Page, { browserTiming = false }: { browserTiming?: boolean } = {}): Promise<Touch> {
    if (!browserTiming && hasFastCountdown(page)) {
      throw new Error('Controlled touch timestamps require realCountdown: true or @real-countdown.');
    }
    const session = await page.context().newCDPSession(page);
    return new Touch(session, browserTiming);
  }

  private async send(
    type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
    points: Point[],
    elapsedMs = 1,
  ): Promise<void> {
    // CDP round-trip delays must not turn a requested fast flick into a slow swipe.
    this.timestamp = type === 'touchStart'
      ? Math.max(Date.now() / 1000, this.timestamp + elapsedMs / 1000)
      : this.timestamp + elapsedMs / 1000;
    await this.session.send('Input.dispatchTouchEvent', {
      type,
      ...(this.browserTiming ? {} : { timestamp: this.timestamp }),
      touchPoints: points.map((point) => ({ x: point.x, y: point.y })),
    });
  }

  async down(point: Point): Promise<void> {
    await this.send('touchStart', [point]);
  }

  async move(point: Point): Promise<void> {
    await this.send('touchMove', [point], 16);
  }

  async up(): Promise<void> {
    await this.send('touchEnd', []);
  }

  /** A stroke of evenly spaced moves, `stepMs` apart, which is what sets the velocity. */
  async stroke(from: Point, to: Point, steps: number, stepMs: number): Promise<void> {
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      await this.send('touchMove', [
        { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t },
      ], Math.max(1, stepMs));
      if (stepMs > 0) await pause(stepMs);
    }
  }

  async tap(point: Point, fingers = 1): Promise<void> {
    const points = Array.from({ length: fingers }, (_, i) => ({ x: point.x + i * 24, y: point.y }));
    await this.send('touchStart', points);
    await pause(30);
    await this.send('touchEnd', [], 30);
  }

  /** One frame of a multi-finger gesture; every finger currently down is listed. */
  async multi(points: Point[], type: 'touchStart' | 'touchMove' | 'touchEnd'): Promise<void> {
    await this.send(type, points, type === 'touchStart' ? 1 : 16);
  }
}

export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Local Play with Tactics picked as the match type; P2 is an Easy CPU when asked. */
export async function startLocalTactics(page: Page, { cpu = false, tap = false, players = 2 }: { cpu?: boolean; tap?: boolean; players?: number } = {}): Promise<void> {
  const choose = (locator: Locator) => (tap ? locator.tap() : locator.click());
  await choose(page.getByRole('button', { name: /Multiplayer/ }));
  await choose(page.getByRole('button', { name: /^Local/ }));
  await choose(page.getByRole('button', { name: /^Tactics One shared well/ }));
  if (players !== 2) await choose(page.getByRole('button', { name: String(players), exact: true }));
  await expect(page.getByRole('button', { name: '1', exact: true })).toBeDisabled();
  await expect(page.getByText('Game mode', { exact: true })).toHaveCount(0);
  await choose(page.getByRole('button', { name: /^Quick/ }));
  if (cpu) await choose(page.getByRole('button', { name: 'P2 CPU Easy', exact: true }));
  await choose(page.getByRole('button', { name: 'Start', exact: true }));
  await expect(page.getByRole('list', { name: 'Scores', exact: true })).toBeVisible();
}

export function tacticsStatus(page: Page): Locator {
  return page.locator('[data-tactics-status]');
}

/** A cheap fingerprint of the real Tactics board canvas, to tell that a draft or turn was drawn. */
export async function tacticsBoardDigest(page: Page): Promise<{ bright: number; hash: number }> {
  return page.locator('[data-tactics-board]').evaluate((canvas) => {
    const surface = canvas as HTMLCanvasElement;
    const pixels = surface.getContext('2d')!.getImageData(0, 0, surface.width, surface.height).data;
    let bright = 0;
    let hash = 0;
    for (let offset = 0; offset < pixels.length; offset += 4) {
      const high = Math.max(pixels[offset]!, pixels[offset + 1]!, pixels[offset + 2]!);
      const low = Math.min(pixels[offset]!, pixels[offset + 1]!, pixels[offset + 2]!);
      if (high > 150 && high - low > 60) bright++;
      hash = (Math.imul(hash, 31) + pixels[offset]! + pixels[offset + 1]! * 3 + pixels[offset + 2]! * 7) | 0;
    }
    return { bright, hash };
  });
}
