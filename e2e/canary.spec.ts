import { expect, test, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import type { MatchSnapshot } from '../packages/core/src/game';
import { SnapshotFollower } from '../packages/core/src/net/snapshotDelta';
import { dropPiece, enableOnline, readClientFrame, readMatch, readServerFrame, setGuestGamerTag, startRoom, waitForPiece } from './harness';

/**
 * Production canary against the live site (see playwright.canary.config.ts): no test servers, no fake
 * clock, guests only, one private Versus War room pinned to shard 0 with one rematch. It records the
 * wire traffic each page actually receives and writes a report that scripts/canary.mjs judges.
 */

const ROUNDS = 2;
const GUEST_DROPS = 10;
/** Roughly a relaxed human's pace, so each round lasts long enough to sample the stream. */
const DROP_PACE_MS = 600;

interface Tally { count: number; bytes: number; inflated: number }

interface RoundWire {
  matchId: string;
  fullSnapshots: number;
  deltas: number;
  /** Compressed snapshot and delta bytes, without the final full snapshot the server logs before sending. */
  snapshotBytes: number;
  finalBytes: number;
  fullSizes: number[];
  deltaSizes: number[];
  gaps: number[];
  firstAt: number;
  lastAt: number;
}

interface Drop { at: number; matchId: string; playerId: string; pieces: number }

const now = () => performance.now();

function summary(values: readonly number[]) {
  if (values.length === 0) return { count: 0, p50: null, p95: null, max: null };
  const sorted = [...values].sort((left, right) => left - right);
  const at = (quantile: number) => sorted[Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)]!;
  const round = (value: number) => Math.round(value * 10) / 10;
  return { count: sorted.length, p50: round(at(0.5)), p95: round(at(0.95)), max: round(sorted.at(-1)!) };
}

function tally(map: Map<string, Tally>, type: string, bytes: number, inflated: number): void {
  const entry = map.get(type) ?? { count: 0, bytes: 0, inflated: 0 };
  entry.count++;
  entry.bytes += bytes;
  entry.inflated += inflated;
  map.set(type, entry);
}

/** Everything one page sends and receives on its room socket, plus every error it shows. */
class WireProbe {
  readonly received = new Map<string, Tally>();
  readonly sent = new Map<string, Tally>();
  readonly errors: string[] = [];
  /** Health probes of stopped standby slots, which answer without CORS headers. Counted, not errors. */
  standbyProbeFailures = 0;
  readonly connectMs: number[] = [];
  readonly rounds = new Map<string, RoundWire>();
  readonly drops: Drop[] = [];
  /** When this page first saw each `matchId:playerId:piecesPlaced`. */
  readonly seen = new Map<string, number>();
  readonly pings: number[] = [];
  playerId: string | null = null;
  latest: MatchSnapshot | null = null;
  leaving = false;
  private readonly createdAt = now();

  constructor(page: Page, standbyHosts: ReadonlySet<string>) {
    const standby = (url: string | undefined) => {
      if (!url) return false;
      const parsed = URL.canParse(url) ? new URL(url) : null;
      return parsed !== null && parsed.pathname === '/health' && standbyHosts.has(parsed.host);
    };
    const noise = (url: string | undefined) => {
      if (!standby(url)) return false;
      this.standbyProbeFailures++;
      return true;
    };
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      const mentioned = /https:\/\/[^\s']+\/health/.exec(message.text())?.[0];
      if (noise(mentioned ?? message.location().url)) return;
      this.errors.push(`console: ${message.text().slice(0, 300)}`);
    });
    page.on('pageerror', (error) => this.errors.push(`page: ${error.message.slice(0, 300)}`));
    page.on('requestfailed', (request) => {
      const failure = request.failure()?.errorText ?? 'failed';
      if (failure.includes('ERR_ABORTED') || noise(request.url())) return;
      this.errors.push(`request: ${request.method()} ${new URL(request.url()).pathname} ${failure}`);
    });
    page.on('response', (response) => {
      if (response.status() < 400 || noise(response.url())) return;
      this.errors.push(`http ${response.status()}: ${response.request().method()} ${new URL(response.url()).host}${new URL(response.url()).pathname}`);
    });
    page.on('websocket', (socket) => {
      const openedAt = now();
      let admitted = false;
      const follower = new SnapshotFollower();
      socket.on('framereceived', ({ payload }) => {
        const at = now();
        if (typeof payload === 'string') {
          this.errors.push('socket: text frame from the server');
          return;
        }
        let message;
        try {
          message = readServerFrame(payload);
        } catch (error) {
          this.errors.push(`socket: undecodable frame (${error instanceof Error ? error.message : error})`);
          return;
        }
        tally(this.received, message.type, payload.length, inflateRawSync(payload).length);
        if (message.type === 'joined') {
          this.playerId = message.playerId;
          if (!admitted) this.connectMs.push(at - openedAt);
          admitted = true;
        } else if (message.type === 'error') {
          this.errors.push(`server error: ${message.code}`);
        } else if (message.type === 'snapshot') {
          this.observe(follower.full(message.snapshot), at, payload.length, true);
        } else if (message.type === 'snapshotDelta') {
          const rebuilt = follower.delta(message.delta);
          if (rebuilt) this.observe(rebuilt, at, payload.length, false);
          else this.errors.push('socket: a delta did not fit the last snapshot');
        }
      });
      socket.on('framesent', ({ payload }) => {
        const at = now();
        if (typeof payload === 'string') {
          this.errors.push('socket: text frame from the page');
          return;
        }
        const message = readClientFrame(payload);
        tally(this.sent, message.type, payload.length, inflateRawSync(payload).length);
        if (message.type === 'input' && message.actions.includes('hardDrop') && this.playerId && this.latest?.matchId === message.matchId) {
          this.drops.push({ at, matchId: message.matchId, playerId: this.playerId, pieces: this.pieces(this.latest, this.playerId) });
        }
      });
      socket.on('socketerror', (error) => this.errors.push(`socket: ${error}`));
      socket.on('close', () => {
        if (!this.leaving) this.errors.push('socket: closed before leaving');
      });
    });
  }

  private pieces(snapshot: MatchSnapshot, playerId: string): number {
    for (const board of snapshot.boards) {
      const pilot = board.pilots.find((candidate) => candidate.playerId === playerId);
      if (pilot) return pilot.stats.piecesPlaced;
    }
    return -1;
  }

  private observe(snapshot: MatchSnapshot, at: number, bytes: number, full: boolean): void {
    this.latest = snapshot;
    let round = this.rounds.get(snapshot.matchId);
    if (!round) {
      round = { matchId: snapshot.matchId, fullSnapshots: 0, deltas: 0, snapshotBytes: 0, finalBytes: 0,
        fullSizes: [], deltaSizes: [], gaps: [], firstAt: at, lastAt: at };
      this.rounds.set(snapshot.matchId, round);
    } else {
      round.gaps.push(at - round.lastAt);
      round.lastAt = at;
    }
    if (full && snapshot.finished) round.finalBytes = bytes;
    else if (full) {
      round.fullSnapshots++;
      round.snapshotBytes += bytes;
      round.fullSizes.push(bytes);
    } else {
      round.deltas++;
      round.snapshotBytes += bytes;
      round.deltaSizes.push(bytes);
    }
    for (const board of snapshot.boards) {
      for (const pilot of board.pilots) {
        const key = `${snapshot.matchId}:${pilot.playerId}:${pilot.stats.piecesPlaced}`;
        if (!this.seen.has(key)) this.seen.set(key, at);
      }
      for (const player of board.players) if (typeof player.ping === 'number') this.pings.push(player.ping);
    }
  }

  report(peer: WireProbe) {
    const rounds = [...this.rounds.values()];
    const playing = rounds.reduce((total, round) => total + (round.lastAt - round.firstAt), 0) / 1000;
    const snapshotBytes = rounds.reduce((total, round) => total + round.snapshotBytes + round.finalBytes, 0);
    const frames = rounds.reduce((total, round) => total + round.fullSnapshots + round.deltas, 0);
    const full = rounds.reduce((total, round) => total + round.fullSnapshots, 0);
    const received = [...this.received.values()];
    const latency = (probe: WireProbe) => this.drops.flatMap((drop) => {
      const seenAt = probe.seen.get(`${drop.matchId}:${drop.playerId}:${drop.pieces + 1}`);
      return seenAt === undefined ? [] : [seenAt - drop.at];
    });
    const totals = (map: Map<string, Tally>) => Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)));
    const sessionSeconds = (now() - this.createdAt) / 1000;
    return {
      playerId: this.playerId,
      connectMs: summary(this.connectMs),
      received: totals(this.received),
      sent: totals(this.sent),
      compressionRatio: received.reduce((total, entry) => total + entry.inflated, 0) / Math.max(1, received.reduce((total, entry) => total + entry.bytes, 0)),
      receivedKBps: received.reduce((total, entry) => total + entry.bytes, 0) / 1024 / sessionSeconds,
      sentKBps: [...this.sent.values()].reduce((total, entry) => total + entry.bytes, 0) / 1024 / sessionSeconds,
      snapshotKBps: playing > 0 ? snapshotBytes / 1024 / playing : null,
      fullShare: frames > 0 ? full / frames : null,
      fullBytes: summary(rounds.flatMap((round) => round.fullSizes)),
      deltaBytes: summary(rounds.flatMap((round) => round.deltaSizes)),
      snapshotGapMs: summary(rounds.flatMap((round) => round.gaps)),
      pingMs: summary(this.pings),
      inputToOwnSnapshotMs: summary(latency(this)),
      inputToPeerSnapshotMs: summary(latency(peer)),
      standbyProbeFailures: this.standbyProbeFailures,
      rounds: rounds.map(({ matchId, fullSnapshots, deltas, snapshotBytes, finalBytes }) => ({ matchId, fullSnapshots, deltas, snapshotBytes, finalBytes })),
      errors: this.errors,
    };
  }
}

async function openOnline(page: Page, tag: string): Promise<void> {
  // Shard 0 only, and the read-only match state the harness reads (published in every build).
  await page.goto('/?e2e=1&shard=0');
  await enableOnline(page, tag);
  await setGuestGamerTag(page, tag);
  await page.getByRole('button', { name: /Multiplayer/ }).click();
  await page.getByRole('button', { name: /^Online/ }).click();
}

test('production canary: a private Versus War room with a rematch on shard 0', async ({ browser, request }, testInfo) => {
  const reportPath = process.env.NEONFALL_CANARY_REPORT ?? testInfo.outputPath('report.json');
  const map = await (await request.get('/shards.json')).json() as { shards: Array<{ url: string; instances?: Array<{ url: string }> }> };
  const standbyHosts = new Set(map.shards.flatMap((shard) =>
    (shard.instances ?? []).filter((instance) => instance.url !== shard.url).map((instance) => new URL(instance.url).host)));
  const contexts = [await browser.newContext(), await browser.newContext()];
  const [host, guest] = await Promise.all(contexts.map((context) => context.newPage())) as [Page, Page];
  const probes = [new WireProbe(host, standbyHosts), new WireProbe(guest, standbyHosts)] as const;
  const suffix = String(Math.floor(Math.random() * 1000)).padStart(3, '0');
  const startedAt = new Date().toISOString();
  const steps: Record<string, number> = {};
  const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const begin = now();
    try {
      return await test.step(name, run);
    } finally {
      steps[name] = Math.round(now() - begin);
    }
  };
  let code: string | null = null;
  const results: string[] = [];
  let failure: unknown = null;
  try {
    await step('open online', () => Promise.all([openOnline(host, `CnryH${suffix}`), openOnline(guest, `CnryG${suffix}`)]));
    code = await step('create room', async () => {
      await host.getByRole('button', { name: 'Host a room', exact: true }).click();
      await host.getByRole('button', { name: 'Private', exact: true }).click();
      await host.getByRole('button', { name: 'Create room' }).click();
      await expect(host.getByRole('heading', { name: 'Lobby' })).toBeVisible();
      const created = (await host.locator('button[title="Copy code"]').innerText()).trim();
      expect(created).toMatch(/^[A-Z0-9]{6}$/);
      await host.getByRole('button', { name: 'Versus War', exact: true }).click();
      await expect(host.getByRole('button', { name: 'Versus War', exact: true })).toHaveAttribute('aria-pressed', 'true');
      return created;
    });
    await step('join room', async () => {
      await guest.locator('#code').fill(code!);
      await guest.getByRole('button', { name: 'Join', exact: true }).click();
      await expect(guest.getByRole('heading', { name: 'Lobby' })).toBeVisible();
    });
    for (let round = 1; round <= ROUNDS; round++) {
      await step(`round ${round}`, async () => {
        if (round > 1) {
          await host.getByRole('button', { name: 'Back to lobby', exact: true }).click();
          for (const page of [host, guest]) await expect(page.getByRole('heading', { name: 'Lobby' })).toBeVisible();
        }
        await startRoom(host, [guest]);
        await Promise.all([host, guest].map(waitForPiece));
        const guestId = probes[1].playerId!;
        for (let drop = 0; !(await readMatch(host))?.finished; drop++) {
          if (drop < GUEST_DROPS) await dropPiece(guest, { playerId: guestId, key: 'Space' });
          await dropPiece(host);
          await host.waitForTimeout(DROP_PACE_MS);
        }
        await expect(host.getByRole('heading', { name: 'Match over', exact: true })).toBeVisible();
        await expect.poll(() => probes.map((probe) => probe.latest?.finished === true)).toEqual([true, true]);
        const outcomes = probes.map((probe) => JSON.stringify(probe.latest!.outcome));
        expect(outcomes[1], 'both pages should see the same result').toBe(outcomes[0]);
        results.push(outcomes[0]!);
        for (const page of [host, guest]) await expect(page.getByRole('img', { name: 'Disconnected' })).toHaveCount(0);
      });
    }
    await step('leave', async () => {
      for (const probe of probes) probe.leaving = true;
      for (const page of [host, guest]) {
        await page.getByRole('button', { name: 'Back', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Lobby' })).toHaveCount(0);
      }
    });
  } catch (error) {
    failure = error;
  } finally {
    const report = {
      startedAt, finishedAt: new Date().toISOString(), baseURL: testInfo.project.use.baseURL, roomCode: code,
      completed: failure === null, failure: failure === null ? null : String(failure instanceof Error ? failure.message : failure).slice(0, 2000),
      steps, results: results.map((result) => JSON.parse(result) as unknown),
      pages: { host: probes[0].report(probes[1]), guest: probes[1].report(probes[0]) },
    };
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    await Promise.all(contexts.map((context) => context.close()));
  }
  if (failure) throw failure;
  expect([...probes[0].errors, ...probes[1].errors]).toEqual([]);
});
