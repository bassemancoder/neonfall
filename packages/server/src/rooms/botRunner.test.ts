import { describe, expect, it } from 'vitest';
import { decodeTacticsView, type ServerMessage } from '@neonfall/core/net';
import { tacticsCurrentPlayer, TACTICS_TURN_SECONDS } from '@neonfall/core/engine/tactics';
import { beginRound, finishThroughPort, roomHarness } from './testHelpers';

type Client = ReturnType<ReturnType<typeof roomHarness>['open']>;

function assignments(client: Client): Array<Extract<ServerMessage, { type: 'botAssignment' }>> {
  return client.received.filter((message): message is Extract<ServerMessage, { type: 'botAssignment' }> =>
    message.type === 'botAssignment');
}

function cpuPieces(room: ReturnType<typeof roomHarness>['room'], playerId: string): number {
  return room.matchSnapshot!.boards.flatMap((board) => board.pilots).find((pilot) => pilot.playerId === playerId)!.stats.piecesPlaced;
}

/** Host, guest and one CPU in a running Versus round; both humans' pages can run bots. */
function versusWithCpu(difficulty: 'easy' | 'normal' | 'hard' | 'ace' = 'hard') {
  const harness = roomHarness();
  const host = harness.open('Anon-10004');
  const guest = harness.open('Anon-10008');
  expect(harness.room.addBot(host.member().id, { difficulty }, harness.room.lobbyRevision)).toBe(true);
  return { ...harness, host, guest };
}

describe('bot runners', () => {
  it('assigns the CPU seats to the host page, and the CPU plays only from its plans', () => {
    const { room, host, guest } = versusWithCpu();
    host.runBots();
    guest.runBots();
    const clock = beginRound(room);
    const [assignment] = assignments(host);
    expect(assignment).toEqual({ type: 'botAssignment', matchId: room.roundId, seats: [{ playerId: 'p3', difficulty: 'hard' }] });
    expect(assignments(guest)).toEqual([]);
    clock.tick(600);
    expect(cpuPieces(room, 'p3')).toBeGreaterThan(0);
  });

  it('leaves CPU seats idle when no page can run them; the shard never plans', () => {
    const { room } = versusWithCpu('ace');
    const clock = beginRound(room);
    clock.tick(600);
    expect(cpuPieces(room, 'p3')).toBe(0);
  });

  it('hands the seats to another page when the host withdraws, and back when it returns', () => {
    const { room, host, guest } = versusWithCpu();
    host.runBots();
    guest.runBots();
    const clock = beginRound(room);
    host.runBots(false);
    expect(assignments(host).at(-1)).toEqual({ type: 'botAssignment', matchId: room.roundId, seats: [] });
    expect(assignments(guest).at(-1)?.seats).toEqual([{ playerId: 'p3', difficulty: 'hard' }]);
    clock.tick(600);
    expect(cpuPieces(room, 'p3')).toBeGreaterThan(0);

    host.runBots();
    expect(assignments(guest).at(-1)?.seats).toEqual([]);
    expect(assignments(host).at(-1)?.seats).toEqual([{ playerId: 'p3', difficulty: 'hard' }]);
  });

  it('refuses plans from a page that is not the runner', () => {
    const { room, guest } = versusWithCpu();
    const clock = beginRound(room);
    // Without offering to run bots, the guest's plans never reach the CPU.
    clock.tick(1);
    const snapshot = room.matchSnapshot!;
    const pilot = snapshot.boards.flatMap((board) => board.pilots).find((entry) => entry.playerId === 'p3')!;
    guest.send({
      type: 'botPlan', matchId: room.roundId!, playerId: 'p3',
      plan: { generation: pilot.stats.piecesPlaced, placement: { type: pilot.active!.type, rotation: 0, x: 3, y: 18, fromHold: false } },
    } as never);
    clock.tick(600);
    expect(cpuPieces(room, 'p3')).toBe(0);
  });

  it('releases the runner when the round finishes', () => {
    const { room, host } = versusWithCpu();
    host.runBots();
    beginRound(room);
    expect(assignments(host).at(-1)?.seats).toHaveLength(1);
    finishThroughPort(room);
    expect(room.phase).toBe('results');
    expect(assignments(host).at(-1)?.seats).toEqual([]);
  });

  it('charges every CPU plan to its connection\'s own budget', () => {
    const { room, guest: host } = versusWithCpu();
    beginRound(room);
    const matchId = room.roundId!;
    const plan = { generation: 999, placement: { type: 'T', rotation: 0, x: 3, y: 18, fromHold: false } };
    for (let index = 0; index < 120; index++) {
      host.send({ type: 'botPlan', matchId, playerId: 'p3', plan } as never);
    }
    expect(host.last('error')?.message).toBeUndefined();
    host.send({ type: 'botPlan', matchId, playerId: 'p3', plan } as never);
    expect(host.last('error')?.code).toBe('tooManyRequests');
  });

  it('waits out a Tactics CPU turn without a runner, then plays a late runner move at once', () => {
    const harness = roomHarness('private', { randomInt: (bound) => bound <= 6 ? 2 : 7 });
    const { room } = harness;
    const host = harness.open('Anon-10004');
    const guest = harness.open('Anon-10008');
    host.send({ type: 'configure', lobbyRevision: room.lobbyRevision,
      settings: { matchMode: 'versus', gameMode: 'marathon', extended: false, powers: false, tactics: { length: 'quick' } } });
    expect(room.addBot('p1', { difficulty: 'normal' }, room.lobbyRevision)).toBe(true);
    host.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    guest.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    const state = () => host.last('tacticsState')!.state;
    const view = () => decodeTacticsView(state().view)!;
    expect(state().seats[tacticsCurrentPlayer(view())]!.playerId).toBe('p3');
    const wait = (milliseconds: number) => {
      harness.advance(milliseconds);
      for (const player of room.state().players) if (!player.bot && player.connected) room.setPing(player.id, 20);
      room.checkDeadlines();
    };
    wait(5_000);
    expect(host.last('tacticsDraft')).toBeUndefined();
    // Offering to run bots now plans the waiting turn; the think time is long over, so it is shown at once.
    host.runBots();
    const announced = host.last('tacticsDraft')!.move;
    expect(announced.turn).toBe(0);
    wait(Math.min(70 * announced.path.length, 900) + 250);
    expect(view().turn).toBe(1);
    expect(state().last).toMatchObject({ move: announced, byCpu: true });
  });

  it('drops a Tactics CPU turn at the turn deadline when nobody runs bots', () => {
    const harness = roomHarness('private', { randomInt: (bound) => bound <= 6 ? 2 : 7 });
    const { room } = harness;
    const host = harness.open('Anon-10004');
    const guest = harness.open('Anon-10008');
    host.send({ type: 'configure', lobbyRevision: room.lobbyRevision,
      settings: { matchMode: 'versus', gameMode: 'marathon', extended: false, powers: false, tactics: { length: 'quick' } } });
    expect(room.addBot('p1', { difficulty: 'normal' }, room.lobbyRevision)).toBe(true);
    host.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    guest.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    for (let elapsed = 0; elapsed < TACTICS_TURN_SECONDS * 1000 + 750;) {
      const step = Math.min(1000, TACTICS_TURN_SECONDS * 1000 + 750 - elapsed);
      elapsed += step;
      harness.advance(step);
      for (const player of room.state().players) if (!player.bot && player.connected) room.setPing(player.id, 20);
      room.checkDeadlines();
    }
    const last = host.last('tacticsState')!.state.last;
    expect(last?.move).toEqual({ turn: 0, pick: 0, fromHold: false, path: [] });
    expect(last?.byCpu).toBeUndefined();
  });
});
