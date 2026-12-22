import { randomUUID } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';
import {
  dropPiece,
  expectCanvasPixels,
  hostRoom,
  joinRoom,
  readMatch,
  observeServerFrames,
  startRoom,
  waitForPiece,
} from './harness';
import {
  HANDOVER_TEST_INSTANCES,
  HANDOVER_TEST_KEY,
  handoverShardMap,
  handoverUrlsFromEnvironment,
} from './handoverServer';
import { HANDOVER_PROOF_HEADERS, createHandoverProof } from '../packages/server/src/handover/HandoverCoordinator';
import type { HandoverJob } from '../packages/server/src/handover/protocol';
import { NETWORK_PROTOCOL_VERSION } from '@neonfall/core/net';

const urls = handoverUrlsFromEnvironment();
const sourceUrl = urls[0]!;
const targetUrl = urls[1]!;
const map = handoverShardMap(urls);

function observeRoomTraffic(page: Page) {
  const sourceTicks: number[] = [];
  const targetTicks: number[] = [];
  const joins: Array<{ instance: string; playerId: string; generation: number }> = [];
  observeServerFrames(page, (message, url) => {
    const instance = new URL(url).port === new URL(targetUrl).port ? 's1b' : 's1a';
    if (message.type === 'snapshot') {
      (instance === 's1b' ? targetTicks : sourceTicks).push(message.snapshot.tick);
    }
    if (message.type === 'joined') joins.push({
      instance, playerId: message.playerId, generation: message.resumeGeneration ?? 0,
    });
  });
  return { sourceTicks, targetTicks, joins };
}

async function installTrustedMap(page: Page): Promise<void> {
  await page.route('**/shards.json', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(map),
  }));
}

async function signBegin(page: Page, code: string): Promise<void> {
  const source = {
    shard: 1, instance: HANDOVER_TEST_INSTANCES[0].instance,
    partition: HANDOVER_TEST_INSTANCES[0].partition,
    generation: HANDOVER_TEST_INSTANCES[0].generation,
    url: sourceUrl,
  };
  const target = {
    shard: 1, instance: HANDOVER_TEST_INSTANCES[1].instance,
    partition: HANDOVER_TEST_INSTANCES[1].partition,
    generation: HANDOVER_TEST_INSTANCES[1].generation,
    url: targetUrl,
  };
  const job: HandoverJob = { handoffId: `browser-${code}`, source, target };
  const path = '/internal/handover/begin';
  const body = JSON.stringify(job);
  const proof = createHandoverProof(HANDOVER_TEST_KEY, path, body, Date.now(), randomUUID());
  const response = await page.request.post(`${targetUrl}${path}`, {
    headers: {
      'content-type': 'application/json',
      [HANDOVER_PROOF_HEADERS.issuedAt]: String(proof.issuedAt),
      [HANDOVER_PROOF_HEADERS.nonce]: proof.nonce,
      [HANDOVER_PROOF_HEADERS.signature]: proof.signature,
    },
    data: body,
  });
  expect(response.status()).toBe(202);
  expect(await response.json()).toEqual({ status: 'accepted' });
}

test('real A-to-B handover resumes the same online seats and continues gameplay on the canvas', async ({ page, browser }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 700 });
  await installTrustedMap(page);
  const traffic = observeRoomTraffic(page);
  const guest = await browser.newPage({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 700 },
  });
  await installTrustedMap(guest);
  const guestTraffic = observeRoomTraffic(guest);

  try {
    const code = await hostRoom(page, 'HandHost', true, 'public');
    await page.getByRole('combobox', { name: 'Max players', exact: true }).selectOption('2');
    await expect(page.getByText('Players 1 / 2', { exact: true })).toBeVisible();
    await joinRoom(guest, 'HandGuest', code, true);
    await startRoom(page, [guest]);
    await Promise.all([waitForPiece(page), waitForPiece(guest)]);

    const beforeHost = await readMatch(page, 'p1');
    const beforeGuest = await readMatch(guest, 'p2');
    expect(beforeHost).not.toBeNull();
    expect(beforeGuest).not.toBeNull();
    expect(beforeHost!.matchId).toBe(beforeGuest!.matchId);
    await expectCanvasPixels(page);
    await expectCanvasPixels(guest);

    const hostTicket = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.room-resume.v1')!));
    const guestTicket = await guest.evaluate(() => JSON.parse(localStorage.getItem('neonfall.room-resume.v1')!));
    expect(hostTicket.code).toBe(code);
    expect(guestTicket.code).toBe(code);

    await signBegin(page, code);
    await expect.poll(async () => {
      const body = await (await page.request.get(`${sourceUrl}/health`)).json() as {
        state: string; accepting: boolean; ready: boolean; handoffId?: string;
      };
      return body;
    }).toMatchObject({ state: 'drained', accepting: false, ready: false, handoffId: `browser-${code}` });
    await expect.poll(async () => {
      const body = await (await page.request.get(`${targetUrl}/health`)).json() as {
        state: string; accepting: boolean; ready: boolean; handoffId?: string;
      };
      return body;
    }).toMatchObject({ state: 'ready', accepting: true, ready: true, handoffId: `browser-${code}` });

    await expect.poll(async () => {
      const [host, other] = await Promise.all([readMatch(page, 'p1'), readMatch(guest, 'p2')]);
      return traffic.targetTicks.length > 0 && guestTraffic.targetTicks.length > 0 &&
        traffic.joins.some((join) => join.instance === 's1b' && join.playerId === 'p1') &&
        guestTraffic.joins.some((join) => join.instance === 's1b' && join.playerId === 'p2') &&
        host && other && host.matchId === beforeHost!.matchId && other.matchId === beforeGuest!.matchId &&
        host.localPlayerId === beforeHost!.localPlayerId && other.localPlayerId === beforeGuest!.localPlayerId;
    }).toBe(true);
    const afterHost = await readMatch(page, 'p1');
    const afterGuest = await readMatch(guest, 'p2');
    expect(afterHost!.piecesPlaced).toBe(beforeHost!.piecesPlaced);
    expect(afterGuest!.piecesPlaced).toBe(beforeGuest!.piecesPlaced);
    const nextHostTicket = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.room-resume.v1')!));
    const nextGuestTicket = await guest.evaluate(() => JSON.parse(localStorage.getItem('neonfall.room-resume.v1')!));
    expect(nextHostTicket.code).toBe(hostTicket.code);
    expect(nextHostTicket.matchId).toBe(hostTicket.matchId);
    expect(nextHostTicket.generation).toBe(hostTicket.generation);
    expect(await page.evaluate(({ hostTicket, nextHostTicket }) => hostTicket.resumeToken === nextHostTicket.resumeToken,
      { hostTicket, nextHostTicket })).toBe(true);
    expect(nextGuestTicket.code).toBe(guestTicket.code);
    expect(nextGuestTicket.matchId).toBe(guestTicket.matchId);
    expect(nextGuestTicket.generation).toBe(guestTicket.generation);
    expect(await guest.evaluate(({ guestTicket, nextGuestTicket }) => guestTicket.resumeToken === nextGuestTicket.resumeToken,
      { guestTicket, nextGuestTicket })).toBe(true);

    const lastSourceTick = Math.max(...traffic.sourceTicks, ...guestTraffic.sourceTicks);
    const latestTargetTick = Math.max(...traffic.targetTicks, ...guestTraffic.targetTicks);
    expect(latestTargetTick).toBeGreaterThanOrEqual(lastSourceTick);
    await dropPiece(page, { playerId: 'p1', key: 'Space' });
    await expect.poll(async () => (await readMatch(page, 'p1'))?.piecesPlaced ?? 0)
      .toBe(beforeHost!.piecesPlaced + 1);
    await expect.poll(async () => (await readMatch(page, 'p1'))?.score ?? 0)
      .toBeGreaterThan(beforeHost!.score);
    await expectCanvasPixels(page);
    await expectCanvasPixels(guest);
    const activeTargetRoom = await (await page.request.get(`${targetUrl}/rooms/public?protocolVersion=${NETWORK_PROTOCOL_VERSION}`)).json() as {
      rooms: Array<{ code: string; phase: string; maxPlayers: number }>;
    };
    expect(activeTargetRoom.rooms.filter((room) => room.code === code)
      .map(({ code, phase, maxPlayers }) => ({ code, phase, maxPlayers }))).toEqual([{ code, phase: 'playing', maxPlayers: 2 }]);
  } finally {
    await guest.close();
  }
});
