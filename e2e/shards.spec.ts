import { expect, type BrowserContext, type Page } from '@playwright/test';
import { ROOM_CODE_ALPHABET } from '../packages/core/src/net/roomCode';
import { test } from './fixtures';
import { anonTagFor, dropPiece, hostRoom, joinRoom, openOnlineRoomSetup, readMatch, startRoom, waitForPiece } from './harness';

// Probe timings must be real: a faked page clock would distort the measured round trips.
test.use({ realCountdown: true });

const SHARD_PORTS = [process.env.NEONFALL_E2E_SERVER_PORT, ...(process.env.NEONFALL_E2E_SHARD_PORTS ?? '').split(',')]
  .map(Number);

const backend = (shard: number): string => `http://localhost:${SHARD_PORTS[shard]}`;

/** Make every shard except `nearest` answer health probes slowly, as if it were far away. */
async function placeNear(context: BrowserContext, nearest: number, farMs = 300): Promise<void> {
  for (const shard of SHARD_PORTS.keys()) {
    if (shard === nearest) continue;
    await context.route(`${backend(shard)}/health`, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, farMs));
      await route.continue();
    });
  }
}

/** Game-server sockets only; the dev server's own reload socket is not a shard. */
function socketsOf(page: Page): string[] {
  const shards = SHARD_PORTS.map((port) => `ws://localhost:${port}`);
  const urls: string[] = [];
  page.on('websocket', (socket) => {
    if (shards.some((shard) => socket.url().startsWith(shard))) urls.push(socket.url());
  });
  return urls;
}

const ownerOf = (code: string): number => ROOM_CODE_ALPHABET.indexOf(code[0]!);

test('the test map lists three independent shards', async ({ request }) => {
  expect(SHARD_PORTS).toHaveLength(3);
  for (const shard of SHARD_PORTS.keys()) {
    const health = await (await request.get(`${backend(shard)}/health`)).json();
    expect(health).toMatchObject({ ok: true, shard, accepting: true });
    expect(health.protocolVersion).toEqual(expect.any(Number));
    expect(health.minProtocolVersion).toEqual(expect.any(Number));
  }
});

for (const nearest of [0, 1, 2]) {
  test(`hosts on shard ${nearest} when it is nearest, and a friend near another shard joins it there`, async ({ browser }) => {
    const hostContext = await browser.newContext();
    const friendContext = await browser.newContext();
    try {
      await placeNear(hostContext, nearest);
      await placeNear(friendContext, (nearest + 1) % 3);
      const host = await hostContext.newPage();
      const friend = await friendContext.newPage();
      const hostSockets = socketsOf(host);
      const friendSockets = socketsOf(friend);

      const code = await hostRoom(host, 'HostGuest');
      expect(ownerOf(code)).toBe(nearest);
      await joinRoom(friend, 'BobGuest', code);
      for (const page of [host, friend]) await expect(page.getByText(anonTagFor('BobGuest'))).toBeVisible();

      await startRoom(host, [friend]);
      await Promise.all([host, friend].map(waitForPiece));
      const round = (await readMatch(host))!.matchId;
      await expect.poll(async () => (await readMatch(friend))?.matchId).toBe(round);
      const friendId = await friend.evaluate(() => window.__neonfall!.localPlayerId!);
      await dropPiece(friend, { playerId: friendId, key: 'Space' });
      await expect.poll(async () => (await readMatch(host, friendId))?.piecesPlaced).toBeGreaterThan(0);

      const owner = backend(nearest).replace(/^http/, 'ws');
      expect(hostSockets.length).toBeGreaterThan(0);
      expect(friendSockets.length).toBeGreaterThan(0);
      expect([...hostSockets, ...friendSockets].every((url) => url.startsWith(owner))).toBe(true);
    } finally {
      await hostContext.close();
      await friendContext.close();
    }
  });
}

test('falls back past a nearest shard that refuses the room and one that cannot be reached', async ({ browser }) => {
  const context = await browser.newContext();
  try {
    await context.route(`${backend(0)}/rooms`, (route) =>
      route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"busy"}' }));
    await context.route(`${backend(1)}/**`, (route) => route.abort('connectionrefused'));
    await context.route(`${backend(2)}/health`, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      await route.continue();
    });
    const page = await context.newPage();
    const code = await hostRoom(page, 'FallHost');
    expect(ownerOf(code)).toBe(2);
  } finally {
    await context.close();
  }
});

test('a player who rejoins returns to the shard that owns the room, not the nearest one', async ({ browser }) => {
  const hostContext = await browser.newContext();
  const friendContext = await browser.newContext();
  try {
    await placeNear(hostContext, 2);
    await placeNear(friendContext, 0);
    const host = await hostContext.newPage();
    const friend = await friendContext.newPage();
    const code = await hostRoom(host, 'AsiaHost');
    expect(ownerOf(code)).toBe(2);
    await joinRoom(friend, 'CanFriend', code);
    await startRoom(host, [friend]);
    await Promise.all([host, friend].map(waitForPiece));
    const round = (await readMatch(host))!.matchId;
    const friendId = await friend.evaluate(() => window.__neonfall!.localPlayerId!);

    const sockets = socketsOf(friend);
    await openOnlineRoomSetup(friend, 'CanFriend');
    await friend.getByRole('button', { name: 'Rejoin room', exact: true }).click();
    await waitForPiece(friend);
    expect((await readMatch(friend, friendId))!.matchId).toBe(round);
    expect(await friend.evaluate(() => window.__neonfall!.localPlayerId)).toBe(friendId);
    expect(sockets.length).toBeGreaterThan(0);
    expect(sockets.every((url) => url.startsWith(backend(2).replace(/^http/, 'ws')))).toBe(true);
    await dropPiece(friend, { playerId: friendId, key: 'Space' });
  } finally {
    await hostContext.close();
    await friendContext.close();
  }
});
