import { randomUUID } from 'node:crypto';
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { matchSeats, type PartyMatch, type PartyView } from '../packages/core/src/net/party';
import { test } from './fixtures';
import { installPad, press } from './gamepadHarness';
import { anonTagFor, BACKEND_URL, dropPiece, openApp, openOnlineRoomSetup, presetOnline, readMatch } from './harness';

// Party games start on the server's schedule (shortened for E2E in e2e/server.ts), never a browser countdown.
test.use({ realCountdown: true });

interface Player {
  name: string;
  tag: string;
  page: Page;
  context: BrowserContext;
}

interface ApiMember {
  id: string;
  tag: string;
  token: string;
  poll: () => Promise<{ status: number; body: unknown }>;
  say: (preset: string) => Promise<{ status: number; body: unknown }>;
  leave: () => Promise<{ status: number; body: unknown }>;
}

/** Names are unique per run, so their gamer tags never collide with another case's members. */
const run = randomUUID().slice(0, 6);
const label = (name: string) => `${name}-${run}`;

async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${BACKEND_URL}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

/** A member who joins through the API only and never opens a game: a CPU stands in for them. */
async function apiMember(code: string, name: string): Promise<ApiMember> {
  const tag = anonTagFor(label(name));
  const joined = await post('/parties/join', { code, name: tag }, { 'x-device-id': `party-e2e-${randomUUID()}` });
  expect(joined.status).toBe(200);
  const { token, view } = joined.body as { token: string; view: PartyView };
  const auth = { 'x-party-token': token };
  return {
    id: view.you, tag, token,
    poll: () => post('/parties/poll', { code }, auth),
    say: (preset) => post('/parties/command', { code, command: { type: 'say', preset } }, auth),
    leave: () => post('/parties/leave', { code }, auth),
  };
}

async function player(browser: Browser, baseURL: string | undefined, name: string, width = 1280): Promise<Player> {
  const context = await browser.newContext({ baseURL: baseURL!, viewport: { width, height: 900 } });
  const page = await context.newPage();
  const full = label(name);
  await presetOnline(page, full);
  await openOnlineRoomSetup(page, full);
  return { name: full, tag: anonTagFor(full), page, context };
}

const partyHeading = (page: Page) => page.getByRole('heading', { name: 'Party', exact: true });

/** Parties are created from the Multiplayer menu, beside Local and Online. */
async function hostParty(host: Player): Promise<string> {
  await host.page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(host.page.getByRole('heading', { name: 'Multiplayer', exact: true })).toBeVisible();
  const entry = host.page.locator('[data-party-entry]');
  await expect(entry).toContainText('Party');
  await expect(entry).toBeEnabled();
  await entry.click();
  await expect(partyHeading(host.page)).toBeVisible();
  const code = (await host.page.locator('[data-party-code-value]').innerText()).trim();
  expect(code).toMatch(/^[A-Z0-9]{6}$/);
  return code;
}

/** Party codes go in the same box as room codes on Online Play. */
async function joinParty(member: Player, code: string): Promise<void> {
  await member.page.locator('#code').fill(code);
  await member.page.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(partyHeading(member.page)).toBeVisible();
}

async function expectMembers(page: Page, count: number): Promise<void> {
  await expect(page.locator('[data-party-members]')).toContainText(`Members ${count} / 50`);
}

const settingSelect = (page: Page, name: string) =>
  page.locator('[data-party-settings] label').filter({ hasText: new RegExp(`^${name}`) }).locator('select');
const eventSelect = (page: Page, name: string) =>
  page.locator('[data-party-event-setup] label').filter({ hasText: new RegExp(`^${name}`) }).locator('select');

/** Settings round trip through the server, so the control shows the value once the party has it. */
async function setSetting(page: Page, name: string, value: string): Promise<void> {
  await settingSelect(page, name).selectOption(value);
  await expect(settingSelect(page, name)).toHaveValue(value);
}

/** Event options; the lobby break defaults to the shortest, 5 seconds, to keep cases quick. */
async function setEvent(page: Page, options: { format?: string; schedule?: string; bestOf?: number; breakSeconds?: number }): Promise<void> {
  if (options.format) await eventSelect(page, 'Format').selectOption(options.format);
  if (options.schedule) await eventSelect(page, 'Schedule').selectOption(options.schedule);
  if (options.bestOf) await eventSelect(page, 'Games per matchup').selectOption(String(options.bestOf));
  await eventSelect(page, 'Break between games').selectOption(String(options.breakSeconds ?? 5));
}

const assignment = (page: Page, tag: string) => page.getByRole('combobox', { name: `Game for ${tag}`, exact: true });

async function startEvent(page: Page): Promise<void> {
  await page.locator('[data-party-start]').click();
  await expect(page.locator('[data-party-event]')).toContainText('Running');
}

/** Reads the party as a browser member does, with the token its tab keeps. */
function viewer(page: Page): () => Promise<PartyView> {
  return async () => {
    const lease = await page.evaluate(() => JSON.parse(sessionStorage.getItem('neonfall.party.v1') ?? 'null') as
      { base: string; code: string; token: string } | null);
    expect(lease, 'the page is in a party').not.toBeNull();
    const response = await fetch(`${lease!.base}/parties/poll`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-party-token': lease!.token },
      body: JSON.stringify({ code: lease!.code }),
    });
    expect(response.status).toBe(200);
    return await response.json() as PartyView;
  };
}

interface Driver {
  view: () => Promise<PartyView>;
  /** Browser members by party member id. */
  pages: Map<string, Page>;
  /** Higher wins: in each game every weaker side tops out. API members (CPU stand-ins) never lose. */
  strength: Map<string, number>;
  /** Called on every read of a running event. */
  onTick?: (view: PartyView) => Promise<void>;
}

/** Modes won on lines or score let a lone survivor play on, so every board has to end. */
const SURVIVORS_PLAY_ON = ['sprint', 'ultra', 'blitz'];

/**
 * Whether a free-for-all game ends only when every human has topped out: a survivor plays on in timed and
 * line-goal modes, and a CPU filling a seat outlasts everyone. The strongest member then tops out last.
 */
function everyoneEnds(view: PartyView, current: PartyMatch): boolean {
  if (view.settings.teams !== 'solo') return false;
  return SURVIVORS_PLAY_ON.includes(view.settings.gameMode) ||
    matchSeats(view.event!, current, view.settings).some((seat) => seat.member === null);
}

interface Dropper {
  member: string;
  /** Columns each piece moves right before it drops. */
  shift: number;
  /** Rotate each piece before it drops, so a co-op team's stack is not just the other team's moved sideways. */
  rotate?: boolean;
  /** Boards that must end before this member starts dropping. */
  after: number;
}

/** The members whose browser tops out in a game, and how. */
function droppers(view: PartyView, current: PartyMatch, driver: Driver): Dropper[] {
  const event = view.event!;
  const sides = current.sides.map((side) => side === null ? [] : event.entrants[side]!.members);
  const pageMember = (members: string[]) => {
    const found = members.find((member) => driver.pages.has(member));
    if (!found) throw new Error(`No browser can end the side ${members.join('+')} of ${current.id}.`);
    return found;
  };
  // Every co-op well must end. Teams play the same deal, so each stacks differently to avoid a drawn score
  // (a first pilot spawns against the left wall, so only a rightward shift changes anything).
  // A pure sideways shift only translates the stack, so equal scores drew whole series; the second team also rotates.
  if (view.settings.teams === 'coop') {
    return sides.map((members, side) => ({ member: pageMember(members), shift: side * 3, rotate: side % 2 === 1, after: 0 }));
  }
  const power = sides.map((members) => Math.max(...members.map((member) => driver.strength.get(member) ?? Infinity)));
  const best = power.indexOf(Math.max(...power));
  if (power.filter((value) => value === power[best]).length > 1) throw new Error(`${current.id} has no single strongest side.`);
  const weaker = sides.filter((_, index) => index !== best).map((members) => ({ member: pageMember(members), shift: 0, after: 0 }));
  if (!everyoneEnds(view, current)) return weaker;
  return [...weaker, { member: pageMember(sides[best]!), shift: 0, after: weaker.length }];
}

/** The side that must win under the driver's strengths (co-op is decided by score). */
function expectedWinner(view: PartyView, current: PartyMatch, driver: Driver): number {
  const event = view.event!;
  const power = current.sides.map((side) => side === null ? -1
    : Math.max(...event.entrants[side]!.members.map((member) => driver.strength.get(member) ?? Infinity)));
  return power.indexOf(Math.max(...power));
}

/**
 * Plays a running event to its end: waits for each browser member's own game, tops it out with hard
 * drops and records what the results offered. Draws simply get played again.
 */
interface PlayedGame {
  gameMode: string;
  level: number;
}

async function playEvent(driver: Driver): Promise<{ view: PartyView; outcomes: string[]; games: PlayedGame[] }> {
  const handled = new Set<string>();
  const finishedBy = new Map<Page, Set<string>>();
  const failures: unknown[] = [];
  const outcomes: string[] = [];
  const games: PlayedGame[] = [];
  const tasks: Array<Promise<void>> = [];
  const dropOut = async (page: Page, { shift, rotate = false, after: waitFor }: Dropper) => {
    const done = finishedBy.get(page) ?? new Set<string>();
    finishedBy.set(page, done);
    await expect.poll(async () => {
      const state = await readMatch(page);
      return state !== null && state.localPlayerId !== null && !done.has(state.matchId) && !state.finished && state.active !== null;
    }, { message: 'the member’s own party game starts', timeout: 60_000, intervals: [100, 250, 500] }).toBe(true);
    const state = (await readMatch(page))!;
    const playerId = state.localPlayerId!;
    games.push(await page.evaluate((id) => {
      const snapshot = window.__neonfall!.snapshot!;
      const board = snapshot.boards.find((entry) => entry.pilots.some((pilot) => pilot.playerId === id))!;
      return { gameMode: snapshot.gameMode, level: board.stats.level };
    }, playerId));
    if (waitFor > 0) {
      await expect.poll(() => page.evaluate((id) => window.__neonfall!.snapshot!.boards
        .filter((board) => board.endReason !== null && !board.pilots.some((pilot) => pilot.playerId === id)).length, playerId),
      { message: 'the weaker boards end first', timeout: 60_000 }).toBeGreaterThanOrEqual(waitFor);
    }
    for (let piece = 0; piece < 150; piece++) {
      const before = await readMatch(page, playerId);
      if (!before || before.finished || before.status !== 'playing') break;
      if (rotate) await page.keyboard.press('ArrowUp');
      for (let step = 0; step < shift; step++) await page.keyboard.press('ArrowRight');
      // The board can end between the read and the drop; the next read then stops the loop.
      await dropPiece(page, { playerId, key: 'Space' }).catch(async (error: unknown) => {
        const after = await readMatch(page, playerId);
        if (!after?.finished && after?.status === 'playing') throw error;
      });
    }
    const after = await readMatch(page, playerId);
    expect(after?.finished || after?.status !== 'playing', 'stacking ends the member’s board').toBe(true);
    done.add(state.matchId);
    const next = page.getByRole('button', { name: /^Next game in \d+ s$/ });
    const over = page.getByRole('button', { name: 'Match over', exact: true });
    // Co-op wells wait for the other team, so their results may say neither yet.
    const shown = await next.or(over).first().waitFor({ state: 'visible', timeout: 6_000 }).then(() => true, () => false);
    if (shown) outcomes.push(await next.isVisible() ? 'next' : 'over');
  };
  const deadline = Date.now() + 240_000;
  for (;;) {
    if (failures.length > 0) throw failures[0];
    const view = await driver.view();
    const event = view.event!;
    if (event.status !== 'running') {
      await Promise.all(tasks);
      if (failures.length > 0) throw failures[0];
      return { view, outcomes, games };
    }
    await driver.onTick?.(view);
    for (const current of event.matches) {
      if (current.status !== 'playing' || !event.rooms[current.id] || event.nextGameAt[current.id] !== undefined) continue;
      for (const dropper of droppers(view, current, driver)) {
        const key = `${current.id}:${current.games.length}:${dropper.member}`;
        if (handled.has(key)) continue;
        handled.add(key);
        tasks.push(dropOut(driver.pages.get(dropper.member)!, dropper).catch((error: unknown) => { failures.push(error); }));
      }
    }
    expect(Date.now(), 'the event finishes in time').toBeLessThan(deadline);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/**
 * Every finished, non-bye match went to the side the strengths decided. Modes won on lines or score have
 * a winner too, but topping out first does not decide it.
 */
function expectWinners(view: PartyView, driver: Driver): void {
  for (const current of view.event!.matches) {
    if (current.bye) continue;
    expect(current.status, current.id).toBe('done');
    if (SURVIVORS_PLAY_ON.includes(view.settings.gameMode)) expect(current.winner, current.id).not.toBeNull();
    else expect(current.winner, current.id).toBe(expectedWinner(view, current, driver));
  }
}

function standing(view: PartyView, member: string) {
  return view.standings.find((row) => row.member === member) ?? { member, games: 0, wins: 0, losses: 0, score: 0 };
}

async function closeAll(players: readonly Player[]): Promise<void> {
  for (const member of players) await member.page.close().catch(() => undefined);
  for (const member of players) await member.context.close().catch(() => undefined);
}

test('party setup offers coherent options, unlocks events at four members, and handles Say, removal, cancel and close', {
  tag: '@serial',
}, async ({ browser, baseURL }, testInfo) => {
  const host = await player(browser, baseURL, 'PartySetupHost', 390);
  try {
    const page = host.page;
    const code = await hostParty(host);
    await expectMembers(page, 1);

    // Below four members only manual games are possible, and the page says why.
    const hint = page.locator('[data-party-format-hint]');
    await expect(hint).toContainText('Bracket and round robin unlock at 4 members (now 1)');
    await expect(eventSelect(page, 'Format').locator('option[value="bracket"]')).toHaveJSProperty('disabled', true);
    await expect(eventSelect(page, 'Format').locator('option[value="roundRobin"]')).toHaveJSProperty('disabled', true);

    // Each team choice offers only the games and sizes that fit it.
    const values = (name: string) => settingSelect(page, name).locator('option').evaluateAll(
      (options) => options.map((option) => (option as HTMLOptionElement).value));
    expect(await values('Teams')).toEqual(['solo', 'pairs', 'coop']);
    expect(await values('Match type')).toEqual(['versus', 'war', 'powers', 'tactics']);
    expect(await values('Players per game')).toEqual(['2', '3', '4', '5', '6']);
    await setSetting(page, 'Game mode', 'chill');
    await setSetting(page, 'Chill level', '7');
    await setSetting(page, 'Match type', 'tactics');
    await expect(settingSelect(page, 'Game length')).toBeVisible();
    await expect(settingSelect(page, 'Game mode')).toHaveCount(0);
    await expect(settingSelect(page, 'Chill level')).toHaveCount(0);
    await setSetting(page, 'Game length', 'quick');
    await setSetting(page, 'Teams', 'pairs');
    // Team War is the only pairs game, for exactly four players.
    await expect(settingSelect(page, 'Match type')).toHaveCount(0);
    await expect(settingSelect(page, 'Players per game')).toHaveCount(0);
    await expect(page.locator('[data-party-settings]')).toContainText('Game mode');
    await setSetting(page, 'Teams', 'coop');
    expect(await values('Match type')).toEqual(['coop', 'coopWide']);
    await expect(settingSelect(page, 'Players per team')).toBeVisible();
    await expect(page.locator('[data-party-settings]')).toContainText('Each co-op team plays its own well');
    await setSetting(page, 'Match type', 'coopWide');
    await setSetting(page, 'Teams', 'solo');
    await setSetting(page, 'Match type', 'versus');
    await setSetting(page, 'Players per game', '2');
    await setSetting(page, 'Game mode', 'marathon');
    await setSetting(page, 'CPU fill', 'hard');

    const first = await apiMember(code, 'SetupA');
    const second = await apiMember(code, 'SetupB');
    const removed = await apiMember(code, 'SetupC');
    await expectMembers(page, 4);
    await expect(hint).toHaveCount(0);
    await expect(eventSelect(page, 'Format').locator('option[value="bracket"]')).toHaveJSProperty('disabled', false);
    await expect(eventSelect(page, 'Format').locator('option[value="roundRobin"]')).toHaveJSProperty('disabled', false);
    // Round robin is head to head; three-player games lock it with a reason.
    await setSetting(page, 'Players per game', '3');
    await expect(eventSelect(page, 'Format').locator('option[value="roundRobin"]')).toHaveJSProperty('disabled', true);
    await expect(page.locator('[data-party-round-robin-hint]')).toBeVisible();
    await page.locator('[data-party-event-setup]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('party-round-robin-hint-390.png'), fullPage: true });
    await setSetting(page, 'Players per game', '2');
    await expect(page.locator('[data-party-round-robin-hint]')).toHaveCount(0);
    // The host chooses how long everyone is back in the lobby between games.
    const breaks = eventSelect(page, 'Break between games');
    await expect(breaks).toHaveValue('20');
    expect(await breaks.locator('option').evaluateAll((options) => options.map((option) => option.textContent)))
      .toEqual(['5 s', '10 s', '20 s', '30 s', '60 s']);

    // Say: an API member's preset shows beside their name; the host's reaches everyone's poll.
    expect((await first.say('hi')).status).toBe(200);
    await expect(page.locator('[data-party-members] li').filter({ hasText: first.tag })).toContainText('Hi!');
    await page.locator('[data-party-say]').click();
    await page.getByRole('dialog', { name: 'Say', exact: true }).getByRole('button', { name: 'Good luck!', exact: true }).click();
    await expect.poll(async () => ((await first.poll()).body as PartyView).feedback.map((entry) => [entry.member, entry.preset]))
      .toContainEqual(['m1', 'goodLuck']);

    // A removed member is gone for good.
    await page.getByRole('button', { name: `Remove ${removed.tag}`, exact: true }).click();
    await expectMembers(page, 3);
    expect(await removed.poll()).toMatchObject({ status: 404, body: { error: 'That party is over.' } });
    expect(await post('/parties/join', { code, name: removed.tag }, { 'x-device-id': 'party-e2e-removed' }))
      .toMatchObject({ status: 200 });
    await expectMembers(page, 4);
    await page.getByRole('button', { name: new RegExp(`^Remove ${removed.tag}`) }).click();
    await expectMembers(page, 3);

    // The host can cancel a running event before anyone has played; nothing counts.
    await assignment(page, first.tag).selectOption('0');
    await assignment(page, second.tag).selectOption('0');
    await breaks.selectOption('30');
    await startEvent(page);
    await expect(page.locator('[data-party-event]')).toContainText('Break of 30 s between games');
    expect(((await first.poll()).body as PartyView).event!.breakSeconds).toBe(30);
    const match = page.locator('[data-party-match="m0"]');
    await expect(match).toContainText(first.tag);
    await page.locator('[data-party-cancel]').click();
    await expect(page.locator('[data-party-event]')).toContainText('Cancelled');
    await expect(match).toContainText('Cancelled');
    const cancelled = (await first.poll()).body as PartyView;
    expect(cancelled.event).toMatchObject({ status: 'cancelled', rooms: {} });
    expect(cancelled.standings).toEqual([]);

    // A member leaving shrinks the party; the host closing it ends it for everyone.
    expect((await second.leave()).status).toBe(200);
    await expectMembers(page, 2);
    await page.getByRole('button', { name: 'Close party', exact: true }).click();
    // The host opened the party from the Multiplayer menu, so closing it goes back there.
    await expect(page.getByRole('heading', { name: 'Multiplayer', exact: true })).toBeVisible();
    expect(await first.poll()).toMatchObject({ status: 404, body: { error: 'That party is over.' } });
  } finally {
    await closeAll([host]);
  }
});

test('manual games: an invited member, Auto dispatch, War with Powers, a CPU stand-in and a game added mid-event', {
  tag: '@serial',
}, async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const host = await player(browser, baseURL, 'PartyManualHost');
  const guest = await player(browser, baseURL, 'PartyManualGuest', 390);
  try {
    const code = await hostParty(host);
    // The invite link fills the code on Online Play; joining is still the member's choice.
    await guest.page.goto(`/?e2e=1&renderer=null&join=${code}`);
    await expect(guest.page.locator('#code')).toHaveValue(code);
    await guest.page.getByRole('button', { name: 'Join', exact: true }).click();
    await expect(partyHeading(guest.page)).toBeVisible();
    const absent = await apiMember(code, 'ManualAbsent');
    const idle = await apiMember(code, 'ManualIdle');
    const page = host.page;
    await expectMembers(page, 4);
    const view = viewer(page);
    const ids = new Map((await view()).members.map((member) => [member.name, member.id]));
    const hostId = ids.get(host.tag)!;
    const guestId = ids.get(guest.tag)!;

    await setSetting(page, 'Match type', 'powers');
    await setEvent(page, { format: 'manual', schedule: 'parallel', bestOf: 1 });
    // Auto dispatch fills two-player games with everyone.
    await page.getByRole('button', { name: 'Auto dispatch', exact: true }).click();
    const games = await Promise.all([host.tag, guest.tag, absent.tag, idle.tag].map((tag) => assignment(page, tag).inputValue()));
    expect(games.sort()).toEqual(['0', '0', '1', '1']);
    // The host then picks the games by hand: the guest against a member who never shows up.
    for (const tag of [host.tag, guest.tag, absent.tag, idle.tag]) await assignment(page, tag).selectOption('-1');
    await assignment(page, guest.tag).selectOption('0');
    await assignment(page, absent.tag).selectOption('0');
    await startEvent(page);

    // A game added while the guest is busy waits until they are free.
    await page.locator('[data-party-add-game]').click();
    await page.getByRole('checkbox', { name: host.tag, exact: true }).check();
    await page.getByRole('checkbox', { name: guest.tag, exact: true }).check();
    await page.getByRole('button', { name: 'Add game', exact: true }).click();
    await expect(page.locator('[data-party-match="m1"]')).toContainText(guest.tag);

    const driver: Driver = {
      view, pages: new Map([[hostId, host.page], [guestId, guest.page]]),
      strength: new Map([[hostId, 2], [guestId, 1]]),
    };
    const { view: final } = await playEvent(driver);
    expect(final.event!.status).toBe('finished');
    expect(final.event!.matches.map((current) => current.id)).toEqual(['m0', 'm1']);
    expectWinners(final, driver);
    // The absent member's CPU stand-in won their game for them; the idle member sat out.
    expect(standing(final, absent.id)).toMatchObject({ games: 1, wins: 1, losses: 0 });
    expect(standing(final, hostId)).toMatchObject({ games: 1, wins: 1, losses: 0 });
    expect(standing(final, guestId)).toMatchObject({ games: 2, wins: 0, losses: 2 });
    expect(standing(final, idle.id).games).toBe(0);
    await expect(page.locator('[data-party-standings]')).toContainText(absent.tag);
    await expect(page.locator('[data-party-event]')).toContainText('Finished');

    // Closing the party sends the invited member back to Online Play.
    await page.getByRole('button', { name: 'Close party', exact: true }).click();
    await expect(guest.page.getByRole('heading', { name: 'Online Play', exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(guest.page.getByRole('alert')).toContainText('That party is over.');
  } finally {
    await closeAll([host, guest]);
  }
});

test('one-at-a-time round robin with members watching, then a five-member bracket of War with byes and a stand-in', {
  tag: '@serial',
}, async ({ browser, baseURL }) => {
  test.setTimeout(360_000);
  const players = await Promise.all(['RobinH', 'RobinJ', 'RobinK', 'RobinL'].map((name, index) =>
    player(browser, baseURL, name, index === 3 ? 390 : 1100)));
  try {
    const [host, ...others] = players;
    const code = await hostParty(host!);
    for (const member of others) await joinParty(member, code);
    const page = host!.page;
    await expectMembers(page, 4);
    const view = viewer(page);
    const ids = new Map((await view()).members.map((member) => [member.name, member.id]));
    const pages = new Map(players.map((member) => [ids.get(member.tag)!, member.page]));
    const strength = new Map(players.map((member, index) => [ids.get(member.tag)!, players.length - index]));

    await setEvent(page, { format: 'roundRobin', schedule: 'sequential', bestOf: 1 });
    await startEvent(page);
    // One game at a time: members without a game watch the one being played.
    const watched = new Set<string>();
    const { view: robin } = await playEvent({
      view, pages, strength,
      onTick: async (current) => {
        const playing = current.event!.matches.find((entry) => entry.status === 'playing');
        expect(current.event!.matches.filter((entry) => entry.status === 'playing').length).toBeLessThanOrEqual(1);
        if (!playing) return;
        const seated = new Set(playing.sides.flatMap((side) => current.event!.entrants[side!]!.members));
        for (const [member, memberPage] of pages) {
          if (seated.has(member) || watched.has(member)) continue;
          const watching = await memberPage.evaluate(() => window.__neonfall?.snapshot != null && window.__neonfall.localPlayerId === null);
          if (watching) watched.add(member);
        }
      },
    });
    expect(watched.size).toBeGreaterThan(0);
    expect(robin.event!.matches).toHaveLength(6);
    expectWinners(robin, { view, pages, strength });
    // Everyone met everyone once; the stronger player won each game.
    expect(players.map((member) => standing(robin, ids.get(member.tag)!))).toMatchObject([
      { games: 3, wins: 3, losses: 0 }, { games: 3, wins: 2, losses: 1 }, { games: 3, wins: 1, losses: 2 }, { games: 3, wins: 0, losses: 3 },
    ]);
    await expect(page.locator('[data-party-standings] tbody tr').first()).toContainText(host!.tag);

    // A fifth member makes an uneven bracket: byes skip a game, and the member who never shows is
    // played by a CPU that wins for them. The leaderboard keeps counting across events.
    const absent = await apiMember(code, 'RobinAbsent');
    await expectMembers(page, 5);
    await setSetting(page, 'Match type', 'war');
    await setEvent(page, { format: 'bracket', schedule: 'parallel', bestOf: 1 });
    await startEvent(page);
    const bracketDriver = { view, pages, strength };
    const { view: bracket } = await playEvent(bracketDriver);
    expect(bracket.event!.format).toBe('bracket');
    expect(bracket.event!.matches.some((current) => current.bye)).toBe(true);
    expectWinners(bracket, bracketDriver);
    expect(bracket.event!.champion).toBe(bracket.event!.entrants.findIndex((entrant) => entrant.members.includes(absent.id)));
    await expect(page.locator('[data-party-champion]')).toHaveText(`Champion: ${absent.tag}`);
    await expect(page.locator('[data-party-event]')).toContainText('Bye');
    expect(standing(bracket, absent.id).losses).toBe(0);
    expect(standing(bracket, ids.get(host!.tag)!).games).toBeGreaterThan(3);
  } finally {
    await closeAll(players);
  }
});

test('co-op events: a score attack of three-player teams topped up by CPUs, a Co-op Wide bracket and a round robin', {
  tag: '@serial',
}, async ({ browser, baseURL }) => {
  test.setTimeout(360_000);
  const players = await Promise.all(['CoopH', 'CoopJ', 'CoopK', 'CoopL'].map((name, index) =>
    player(browser, baseURL, name, index === 0 ? 390 : 1100)));
  try {
    const [host, ...others] = players;
    const code = await hostParty(host!);
    for (const member of others) await joinParty(member, code);
    const page = host!.page;
    await expectMembers(page, 4);
    const view = viewer(page);
    const ids = new Map((await view()).members.map((member) => [member.name, member.id]));
    const pages = new Map(players.map((member) => [ids.get(member.tag)!, member.page]));
    const strength = new Map(players.map((member, index) => [ids.get(member.tag)!, players.length - index]));
    const driver: Driver = { view, pages, strength };

    // Score attack: two teams of three, each two members plus a CPU, in their own wells on the same deal.
    await setSetting(page, 'Teams', 'coop');
    await setSetting(page, 'Match type', 'coop');
    await setSetting(page, 'Players per team', '3');
    await setEvent(page, { format: 'manual', schedule: 'parallel', bestOf: 1 });
    for (const [index, member] of players.entries()) await assignment(page, member.tag).selectOption(index < 2 ? '0' : '1');
    await startEvent(page);
    await expect(page.locator('[data-party-event]')).toContainText('Score attack');
    await expect(page.locator('[data-party-match="m0"]')).toContainText('+ 2 CPU');
    let wells = 0;
    const { view: attack } = await playEvent({ ...driver, onTick: async (current) => {
      wells = Math.max(wells, current.event!.rooms.m0?.length ?? 0);
    } });
    expect(wells).toBe(2);
    const teams = attack.event!.matches[0]!;
    expect(teams.winner).not.toBeNull();
    const winners = attack.event!.entrants[teams.sides[teams.winner!]!]!.members;
    const losers = attack.event!.entrants[teams.sides[1 - teams.winner!]!]!.members;
    // Both members of a team share its placement and score.
    for (const group of [winners, losers]) {
      const rows = group.map((member) => standing(attack, member));
      expect(rows[0]!.score).toBe(rows[1]!.score);
      expect(rows.map((row) => row.wins)).toEqual(group === winners ? [1, 1] : [0, 0]);
    }
    expect(standing(attack, winners[0]!).score).toBeGreaterThanOrEqual(standing(attack, losers[0]!).score);

    // Co-op Wide bracket: teams drawn at random (two of two, each with a CPU), the final decided by score.
    await setSetting(page, 'Match type', 'coopWide');
    await setEvent(page, { format: 'bracket', schedule: 'sequential', bestOf: 1 });
    await startEvent(page);
    const { view: wide } = await playEvent(driver);
    expect(wide.event!.entrants.map((entrant) => entrant.members.length)).toEqual([2, 2]);
    expect(wide.event!.champion).toBeDefined();
    await expect(page.locator('[data-party-champion]')).toContainText('+');

    // A co-op round robin: every team meets every other once.
    await setSetting(page, 'Match type', 'coop');
    await setSetting(page, 'Players per team', '2');
    await setEvent(page, { format: 'roundRobin', schedule: 'parallel', bestOf: 1 });
    await startEvent(page);
    const { view: robin } = await playEvent(driver);
    expect(robin.event!.format).toBe('roundRobin');
    expect(robin.event!.matches).toHaveLength(1);
    expect(robin.event!.matches[0]!.winner).not.toBeNull();
    // Standings count every decided game across the three events; a co-op series that only drew (both teams on
    // the same deal and score until the 2N cap) still advances a side but credits nobody.
    const decided = (played: PartyView, member: string) => played.event!.matches
      .flatMap((entry) => entry.games).filter((game) => game.winner !== null && game.seats.some((seat) => seat.member === member)).length;
    expect(players.map((member) => standing(robin, ids.get(member.tag)!).games))
      .toEqual(players.map((member) => [attack, wide, robin].reduce((sum, played) => sum + decided(played, ids.get(member.tag)!), 0)));
    expect(players.every((member) => standing(robin, ids.get(member.tag)!).games >= 1)).toBe(true);
  } finally {
    await closeAll(players);
  }
});

test('Team War events: a lone member with a CPU partner, a round robin of pairs, and a best of three with lobby breaks', {
  tag: '@serial',
}, async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(360_000);
  const players = await Promise.all(['PairH', 'PairJ', 'PairK', 'PairL'].map((name, index) =>
    player(browser, baseURL, name, index === 1 ? 390 : 1100)));
  try {
    const [host, ...others] = players;
    const code = await hostParty(host!);
    for (const member of others) await joinParty(member, code);
    const page = host!.page;
    await expectMembers(page, 4);
    const view = viewer(page);
    const ids = new Map((await view()).members.map((member) => [member.name, member.id]));
    const pages = new Map(players.map((member) => [ids.get(member.tag)!, member.page]));
    const strength = new Map(players.map((member, index) => [ids.get(member.tag)!, players.length - index]));
    const driver: Driver = { view, pages, strength };
    const [h, j, k] = players;

    // A manual game of three: the first two are a pair, the third gets a CPU partner on their well.
    await setSetting(page, 'Teams', 'pairs');
    await setEvent(page, { format: 'manual', schedule: 'parallel', bestOf: 1 });
    for (const member of [h!, j!, k!]) await assignment(page, member.tag).selectOption('0');
    await startEvent(page);
    const lone = page.locator('[data-party-match="m0"]');
    await expect(lone).toContainText(`${k!.tag} + CPU`);
    await expect(lone).toContainText('+ 1 CPU');
    const { view: manual } = await playEvent(driver);
    expectWinners(manual, driver);
    expect(standing(manual, ids.get(k!.tag)!)).toMatchObject({ games: 1, wins: 0, losses: 1 });
    expect([h!, j!].map((member) => standing(manual, ids.get(member.tag)!).wins)).toEqual([1, 1]);

    // A round robin of two drawn pairs is one game between them.
    await setEvent(page, { format: 'roundRobin', schedule: 'parallel', bestOf: 1 });
    await startEvent(page);
    const { view: robin } = await playEvent(driver);
    expect(robin.event!.format).toBe('roundRobin');
    expect(robin.event!.matches).toHaveLength(1);
    expectWinners(robin, driver);

    // Best of three: after each game everyone returns to the party lobby for the break, which shows the
    // countdown, the series score and how the last game went, then the next game opens.
    await setEvent(page, { format: 'bracket', schedule: 'sequential', bestOf: 3, breakSeconds: 10 });
    await startEvent(page);
    await expect(page.locator('[data-party-event]')).toContainText('Best of 3 (first to 2)');
    await expect(page.locator('[data-party-event]')).toContainText('Break of 10 s between games');
    let lobbyChecked = false;
    const { view: series, outcomes } = await playEvent({ ...driver, onTick: async (current) => {
      const final = current.event!.matches[0]!;
      if (lobbyChecked || final.games.length !== 1 || current.event!.rooms[final.id] || current.event!.nextGameAt[final.id] === undefined) return;
      lobbyChecked = true;
      for (const member of players) {
        const memberPage = member.page;
        // Back in the lobby: the game screen is gone and the party shows the break.
        await expect(partyHeading(memberPage)).toBeVisible();
        const card = memberPage.locator(`[data-party-break="${final.id}"]`);
        await expect(card).toContainText('Your break');
        await expect(card.locator('[data-party-break-countdown]')).toHaveText(/^Next game in \d+ s$/);
        await expect(card.locator('[data-party-series-score] li')).toHaveCount(2);
        expect((await card.locator('[data-party-series-score] li span:last-child').allTextContents()).sort()).toEqual(['0', '1']);
        await expect(card.locator('[data-party-last-game]')).toContainText(/^Last game: .+ won$/);
      }
      await players[1]!.page.locator('[data-party-break]').screenshot({ path: testInfo.outputPath('party-break-390.png') });
    } });
    expect(lobbyChecked, 'the lobby break was seen between games').toBe(true);
    const final = series.event!.matches[0]!;
    expect(final.wins[final.winner!]).toBe(2);
    expect(final.games.length).toBeGreaterThanOrEqual(2);
    expectWinners(series, driver);
    expect(outcomes).toContain('next');
    expect(outcomes).toContain('over');
    const champions = series.event!.entrants[final.sides[final.winner!]!]!.members;
    await expect(page.locator('[data-party-champion]')).toHaveText(
      `Champion: ${champions.map((member) => series.members.find((entry) => entry.id === member)!.name).join(' + ')}`);
  } finally {
    await closeAll(players);
  }
});

test('a quick Tactics game between two members counts on the party leaderboard', { tag: '@serial' }, async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  const host = await player(browser, baseURL, 'PartyTacticsHost');
  const guest = await player(browser, baseURL, 'PartyTacticsGuest', 390);
  try {
    const code = await hostParty(host);
    await joinParty(guest, code);
    const page = host.page;
    await expectMembers(page, 2);
    await setSetting(page, 'Match type', 'tactics');
    await setSetting(page, 'Game length', 'quick');
    await setEvent(page, { format: 'manual', schedule: 'parallel', bestOf: 1 });
    await page.getByRole('button', { name: 'Auto dispatch', exact: true }).click();
    await expect(assignment(page, guest.tag)).toHaveValue('0');
    await startEvent(page);

    // Both members are pulled into the Tactics table and take turns until the game (or a replay of a draw) ends.
    const view = viewer(page);
    const deadline = Date.now() + 200_000;
    let turns = 0;
    for (;;) {
      const current = await view();
      if (current.event!.status !== 'running') break;
      for (const member of [host, guest]) {
        const status = member.page.locator('[data-tactics-status]');
        if (!(await status.textContent().catch(() => ''))?.includes('Your turn')) continue;
        await member.page.keyboard.press('Space');
        turns++;
        await expect.poll(async () => (await status.textContent().catch(() => '')) ?? '', { timeout: 10_000 })
          .not.toContain('Your turn');
      }
      expect(Date.now(), 'the Tactics game finishes in time').toBeLessThan(deadline);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // Quick two-player Tactics is ten pieces each.
    expect(turns).toBeGreaterThanOrEqual(20);
    const final = await view();
    expect(final.event!.status).toBe('finished');
    const winner = final.event!.matches[0]!.winner!;
    expect(final.standings.map((row) => row.wins).sort()).toEqual([0, 1]);
    expect(final.standings.find((row) => row.wins === 1)!.member)
      .toBe(final.event!.entrants[final.event!.matches[0]!.sides[winner]!]!.members[0]);
    await expect(page.locator('[data-party-standings] tbody tr')).toHaveCount(2);
  } finally {
    await closeAll([host, guest]);
  }
});

test('every game mode plays a party game: Sprint, Ultra, Blitz, Cosmic, Architect and Chill at a chosen level', {
  tag: '@serial',
}, async ({ browser, baseURL }) => {
  test.setTimeout(360_000);
  const host = await player(browser, baseURL, 'PartyModesHost');
  const guest = await player(browser, baseURL, 'PartyModesGuest', 390);
  try {
    const code = await hostParty(host);
    await joinParty(guest, code);
    const page = host.page;
    await expectMembers(page, 2);
    const view = viewer(page);
    const ids = new Map((await view()).members.map((member) => [member.name, member.id]));
    const hostId = ids.get(host.tag)!;
    const guestId = ids.get(guest.tag)!;
    const driver: Driver = { view, pages: new Map([[hostId, host.page], [guestId, guest.page]]), strength: new Map([[hostId, 2], [guestId, 1]]) };
    const modes = ['sprint', 'ultra', 'blitz', 'cosmic', 'architect', 'chill'] as const;
    for (const mode of modes) {
      await setSetting(page, 'Game mode', mode);
      if (mode === 'chill') await setSetting(page, 'Chill level', '3');
      await setEvent(page, { format: 'manual', schedule: 'parallel', bestOf: 1 });
      await page.getByRole('button', { name: 'Auto dispatch', exact: true }).click();
      await expect(assignment(page, guest.tag)).toHaveValue('0');
      await startEvent(page);
      const { view: played, games } = await playEvent(driver);
      // Both pages played the chosen mode, Chill at the chosen level.
      expect(games.length, mode).toBeGreaterThanOrEqual(1);
      expect([...new Set(games.map((game) => game.gameMode))], mode).toEqual([mode]);
      if (mode === 'chill') expect(games.every((game) => game.level === 3)).toBe(true);
      expect(played.event!.status).toBe('finished');
      expectWinners(played, driver);
    }
    const final = await view();
    // Every game counted: one win between them per mode, and the survival modes went to the stronger player.
    expect(standing(final, hostId).games).toBe(modes.length);
    expect(standing(final, guestId).games).toBe(modes.length);
    expect(standing(final, hostId).wins + standing(final, guestId).wins).toBe(modes.length);
    expect(standing(final, hostId).wins).toBeGreaterThanOrEqual(3);
  } finally {
    await closeAll([host, guest]);
  }
});

test('a best-of-five free-for-all of four with a CPU filling the empty seat goes to the best human', { tag: '@serial' }, async ({
  browser, baseURL,
}) => {
  test.setTimeout(300_000);
  const players = await Promise.all(['FreeH', 'FreeJ', 'FreeK'].map((name, index) => player(browser, baseURL, name, index === 2 ? 390 : 1100)));
  try {
    const [host, ...others] = players;
    const code = await hostParty(host!);
    for (const member of others) await joinParty(member, code);
    const page = host!.page;
    await expectMembers(page, 3);
    const view = viewer(page);
    const ids = new Map((await view()).members.map((member) => [member.name, member.id]));
    const pages = new Map(players.map((member) => [ids.get(member.tag)!, member.page]));
    const strength = new Map(players.map((member, index) => [ids.get(member.tag)!, players.length - index]));
    const driver: Driver = { view, pages, strength };

    await setSetting(page, 'Players per game', '4');
    await setSetting(page, 'CPU fill', 'easy');
    await setEvent(page, { format: 'manual', schedule: 'parallel', bestOf: 5 });
    for (const member of players) await assignment(page, member.tag).selectOption('0');
    await startEvent(page);
    await expect(page.locator('[data-party-event]')).toContainText('Best of 5 (first to 3)');
    await expect(page.locator('[data-party-match="m0"]')).toContainText('+ 1 CPU');
    // The CPU outlasts everyone; the last human standing still wins each game, so the host takes it 3-0.
    let boards = 0;
    const { view: final } = await playEvent({ ...driver, onTick: async () => {
      boards = Math.max(boards, await page.evaluate(() => window.__neonfall?.snapshot?.boards.length ?? 0));
    } });
    expect(boards).toBe(4);
    const series = final.event!.matches[0]!;
    expect(series).toMatchObject({ status: 'done', winner: 0, wins: [3, 0, 0] });
    expect(series.games).toHaveLength(3);
    expect(players.map((member) => standing(final, ids.get(member.tag)!))).toMatchObject([
      { games: 3, wins: 3, losses: 0 }, { games: 3, wins: 0, losses: 3 }, { games: 3, wins: 0, losses: 3 },
    ]);
  } finally {
    await closeAll(players);
  }
});

test('members watch a game, leave it and play it again, and find their way back after a reload', { tag: '@serial' }, async ({
  browser, baseURL,
}) => {
  test.setTimeout(240_000);
  const host = await player(browser, baseURL, 'PartyReturnHost');
  const guest = await player(browser, baseURL, 'PartyReturnGuest', 390);
  try {
    const code = await hostParty(host);
    await joinParty(guest, code);
    const absent = await apiMember(code, 'ReturnAbsent');
    const page = host.page;
    await expectMembers(page, 3);
    await setEvent(page, { format: 'manual', schedule: 'parallel', bestOf: 1 });
    await assignment(page, guest.tag).selectOption('0');
    await assignment(page, absent.tag).selectOption('0');
    await startEvent(page);

    // The guest is pulled into their seat; the game starts once the absent member's wait is over.
    const seated = async () => {
      await expect.poll(async () => {
        const state = await readMatch(guest.page);
        return state !== null && state.localPlayerId !== null && !state.finished && state.active !== null;
      }, { timeout: 30_000 }).toBe(true);
      return (await readMatch(guest.page))!.localPlayerId!;
    };
    const seat = await seated();

    // The host has no game in this event, so they choose to watch it.
    const watch = page.locator('[data-party-match="m0"] [data-party-watch]');
    await expect(watch).toBeVisible();
    await watch.click();
    await expect.poll(() => page.evaluate(() => window.__neonfall?.snapshot != null && window.__neonfall.localPlayerId === null))
      .toBe(true);

    // Leaving on purpose is never undone automatically: the party offers the game back instead.
    await guest.page.getByRole('button', { name: 'Menu', exact: true }).click();
    await guest.page.getByRole('button', { name: 'Leave match', exact: true }).click();
    await guest.page.getByRole('button', { name: 'Leave', exact: true }).click();
    await expect(partyHeading(guest.page)).toBeVisible();
    const offer = guest.page.locator('[data-party-my-game]');
    await expect(offer).toContainText('Your game is ready');
    await offer.getByRole('button', { name: 'Play your game', exact: true }).click();
    expect(await seated()).toBe(seat);

    // A reload keeps the party in this tab: Online Play and the Multiplayer menu both lead back to it, and the
    // game seat is reclaimed.
    await openOnlineRoomSetup(guest.page, guest.name);
    await expect(guest.page.locator('[data-back-to-party]')).toBeVisible();
    await guest.page.getByRole('button', { name: 'Back', exact: true }).click();
    const entry = guest.page.locator('[data-party-entry]');
    await expect(entry).toContainText('Back to party');
    await expect(entry).toContainText(`Party ${code} is still open.`);
    await entry.click();
    expect(await seated()).toBe(seat);

    // The guest tops out; the absent member's CPU stand-in wins for them, and the watcher saw it all.
    await dropUntilOut(guest.page, seat);
    const read = viewer(page);
    await expect.poll(async () => (await read()).event!.status, { timeout: 30_000 }).toBe('finished');
    const final = await read();
    expect(standing(final, absent.id)).toMatchObject({ games: 1, wins: 1 });
    expect(standing(final, final.members.find((member) => member.name === guest.tag)!.id)).toMatchObject({ games: 1, losses: 1 });
  } finally {
    await closeAll([host, guest]);
  }
});

async function dropUntilOut(page: Page, playerId: string): Promise<void> {
  for (let piece = 0; piece < 150; piece++) {
    const before = await readMatch(page, playerId);
    if (!before || before.finished || before.status !== 'playing') return;
    await dropPiece(page, { playerId, key: 'Space' }).catch(async (error: unknown) => {
      const after = await readMatch(page, playerId);
      if (!after?.finished && after?.status === 'playing') throw error;
    });
  }
}

test('a controller opens a party from the Multiplayer menu, below Local and Online', { tag: '@serial' }, async ({ page }) => {
  await installPad(page);
  await presetOnline(page, label('PartyPad'));
  await openApp(page);
  const multiplayer = page.getByRole('button', { name: /^Multiplayer/ });
  await page.getByRole('button', { name: /^Single Player/ }).focus();
  await press(page, 13);
  await expect(multiplayer).toBeFocused();
  await press(page, 0);
  await expect(page.getByRole('heading', { name: 'Multiplayer', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Local/ })).toBeFocused();
  await press(page, 13);
  await expect(page.getByRole('button', { name: /^Online/ })).toBeFocused();
  await press(page, 13);
  const entry = page.locator('[data-party-entry]');
  await expect(entry).toBeFocused();
  await expect(entry).toContainText('Up to 50 people play events together');
  await press(page, 0);
  await expect(partyHeading(page)).toBeVisible();
  await expect(page.locator('[data-party-code-value]')).toHaveText(/^[A-Z0-9]{6}$/);
  // Closing the party returns to the Multiplayer menu it was opened from.
  await page.getByRole('button', { name: 'Close party', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Multiplayer', exact: true })).toBeVisible();
  await expect(entry).toContainText('Party');
  await expect(entry).not.toContainText('Back to party');
});

test('a party join abandoned with Back while its reply is on the way is undone, not adopted', { tag: '@serial' }, async ({
  browser, baseURL,
}) => {
  const host = await player(browser, baseURL, 'PartyStaleHost');
  const guest = await player(browser, baseURL, 'PartyStaleGuest', 390);
  try {
    const code = await hostParty(host);
    // Hold the guest's join until they have pressed Back, so its reply arrives for a request they abandoned.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let sent = false;
    await guest.page.route('**/parties/join', async (route) => {
      sent = true;
      await held;
      await route.continue();
    });
    await guest.page.locator('#code').fill(code);
    await guest.page.getByRole('button', { name: 'Join', exact: true }).click();
    await expect.poll(() => sent).toBe(true);
    await guest.page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(guest.page.getByRole('heading', { name: 'Multiplayer', exact: true })).toBeVisible();
    const leave = guest.page.waitForResponse('**/parties/leave');
    release();
    // The late reply neither opens the party nor keeps the membership it created.
    expect((await leave).status()).toBe(200);
    expect((await viewer(host.page)()).members.map((member) => member.name)).toEqual([host.tag]);
    await expect(guest.page.getByRole('heading', { name: 'Multiplayer', exact: true })).toBeVisible();
    await expect(partyHeading(guest.page)).toHaveCount(0);
    expect(await guest.page.evaluate(() => sessionStorage.getItem('neonfall.party.v1'))).toBeNull();
    await expect(guest.page.locator('[data-party-entry]')).not.toContainText('Back to party');
  } finally {
    await closeAll([host, guest]);
  }
});
