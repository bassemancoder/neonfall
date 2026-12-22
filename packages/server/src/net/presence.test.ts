import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MatchMode } from '@neonfall/core/game';
import type { Clock } from '@neonfall/core/host';
import type { ServerMessage } from '@neonfall/core/net';
import { Room } from '../rooms/Room';
import { botRunner, latestSnapshot, readyPlayers } from '../rooms/testHelpers';
import { startMatch } from './startMatch';

afterEach(() => { vi.useRealTimers(); });

function manualClock(): Clock & { tick: (times: number) => void } {
  let onTick: (() => void) | null = null;
  return {
    get running() {
      return onTick !== null;
    },
    start(handler) {
      onTick = handler;
    },
    stop() {
      onTick = null;
    },
    tick(times) {
      for (let i = 0; i < times; i++) onTick?.();
    },
  };
}

function twoPlayerRoom() {
  let counter = 0;
  const received: ServerMessage[] = [];
  const room = new Room({
    code: 'ABC23',
    randomInt: () => 4242,
    token: () => `token-${counter++}`,
    now: () => 0,
  });

  room.join('Alice', (message) => received.push(message));
  const bob = room.join('Bob', () => {});

  const connectedFlags = () => {
    const snapshot = latestSnapshot(received);
    if (!snapshot) throw new Error('no snapshot');
    return snapshot.boards.flatMap((board) =>
      board.players.map((player) => [player.name, player.connected !== false] as const),
    );
  };

  readyPlayers(room);
  return { room, bob, connectedFlags };
}

describe('a player who drops mid-match', () => {
  it('keeps their board running and is flagged as away', () => {
    const { room, bob, connectedFlags } = twoPlayerRoom();
    const clock = manualClock();
    startMatch(room, 'p1', room.lobbyRevision, clock);
    clock.tick(6);

    expect(connectedFlags()).toEqual([
      ['Alice', true],
      ['Bob', true],
    ]);

    room.disconnect(bob.id);
    clock.tick(6);

    expect(connectedFlags()).toEqual([
      ['Alice', true],
      ['Bob', false],
    ]);

    // The seat is kept, so the match carries on rather than forfeiting them.
    expect(room.playerCount).toBe(2);
    expect(room.started).toBe(true);
    room.dispose();
  });

  function recoveryRoom(matchMode: MatchMode = 'coop', extended = false) {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let token = 0;
    const onClosed = vi.fn();
    const room = new Room({ code: 'ABCDEF', randomInt: () => 4242, token: () => `resume-${token++}`,
      now: () => Date.now(), onClosed });
    const count = matchMode === 'solo' ? 1 : matchMode === 'teamWar' ? 4 : 2;
    // The first human's page runs the room's CPU seats, answering as soon as it is asked.
    const runner = botRunner((reply) => {
      if (reply.type === 'botPlan') room.acceptBotPlan(humans[0]!.id, reply.matchId, reply.playerId, reply.plan);
    });
    const humans = Array.from({ length: count }, (_, index) => room.join(`Player ${index}`, index === 0 ? runner.receive : () => {}));
    if (matchMode === 'solo') room.join('Watcher', () => {}, true);
    room.configure('p1', { matchMode, gameMode: 'chill', chillLevel: 1, extended, powers: matchMode === 'versusWar' },
      room.lobbyRevision);
    readyPlayers(room);
    const clock = manualClock();
    expect(startMatch(room, 'p1', room.lobbyRevision, clock)).toBe(true);
    room.setBotRunner(humans[0]!.id, true);
    clock.tick(1);
    const absent = humans[1] ?? humans[0]!;
    const advance = (milliseconds: number, silent = [absent.id]) => {
      for (let remaining = milliseconds; remaining > 0;) {
        const step = Math.min(1000, remaining);
        for (const member of room.state().players) {
          if (member.connected && !member.bot && !silent.includes(member.id)) room.setPing(member.id, 10);
        }
        clock.tick(Math.floor(step * 60 / 1000));
        vi.advanceTimersByTime(step);
        remaining -= step;
      }
    };
    return { room, clock, absent, humans, advance, onClosed };
  }

  describe('temporary online controllers', () => {
    it.each([{ mode: 'coop', wide: false }, { mode: 'coop', wide: true }, { mode: 'teamWar', wide: false }] as const)(
      'covers an absent human at exactly five seconds in $mode (wide=$wide) and gives control back', ({ mode, wide }) => {
        const { room, clock, absent, advance } = recoveryRoom(mode, wide);
        try {
          const config = structuredClone(room.matchConfig);
          room.disconnect(absent.id);
          advance(4999);
          expect(room.state().players.find((player) => player.id === absent.id)?.substituteBot).toBeUndefined();
          expect(room.recordMaxTicks).toBeUndefined(); // Chill never records scores.
          advance(1);
          expect(room.state().players.find((player) => player.id === absent.id))
            .toMatchObject({ connected: false, substituteBot: { difficulty: 'normal' }, botAssisted: true });
          expect(absent.bot).toBeUndefined();
          expect(room.matchConfig).toEqual(config);
          clock.tick(360);
          const pilot = () => room.matchSnapshot!.boards.flatMap((board) => board.pilots)
            .find((entry) => entry.playerId === absent.id)!;
          expect(pilot().stats.piecesPlaced).toBeGreaterThan(0);
          expect(room.enqueue(absent.id, ['hardDrop'], room.roundId!)).toBe(false);
          const pieces = pilot().stats.piecesPlaced;
          expect(room.resume(absent, () => {})).toBe(true);
          expect(room.state().players.find((player) => player.id === absent.id)?.substituteBot).toBeUndefined();
          expect(room.state().botAssisted).toBe(true);
          expect(room.enqueue(absent.id, ['hardDrop'], room.roundId!)).toBe(true);
          clock.tick(1);
          expect(pilot().stats.piecesPlaced).toBe(pieces + 1);
          expect(room.matchSnapshot!.boards.flatMap((board) => board.players).find((player) => player.id === absent.id))
            .toMatchObject({ connected: true, botAssisted: true });
        } finally { room.dispose(); }
      },
    );

    it('uses five seconds of missing heartbeat confirmation without adding another grace', () => {
      const { room, absent, advance } = recoveryRoom();
      try {
        advance(4999);
        expect(absent.connected).toBe(true);
        advance(1);
        expect(absent.connected).toBe(false);
        expect(room.state().players.find((player) => player.id === absent.id)?.substituteBot?.difficulty).toBe('normal');
      } finally { room.dispose(); }
    });

    it('cancels old deadlines on resume and grants a fresh continuous absence period', () => {
      const { room, absent, advance } = recoveryRoom();
      try {
        room.disconnect(absent.id);
        advance(4999);
        room.resume(absent, () => {});
        advance(1000, []);
        expect(room.state().botAssisted).toBeUndefined();
        room.disconnect(absent.id);
        advance(4999);
        room.disconnect(absent.id);
        expect(room.state().botAssisted).toBeUndefined();
        advance(1);
        expect(room.state().botAssisted).toBe(true);
      } finally { room.dispose(); }
    });

    it.each(['solo', 'versus', 'versusWar'] as const)('never substitutes in %s', (mode) => {
      const { room, absent, advance } = recoveryRoom(mode);
      try {
        room.disconnect(absent.id);
        advance(6000);
        expect(room.state().botAssisted).toBeUndefined();
        expect(room.state().players.every((player) => !player.substituteBot)).toBe(true);
        expect(room.matchConfig?.matchMode).toBe(mode);
      } finally { room.dispose(); }
    });

    it('keeps a spectator-hosted party, then immediately aborts when the last human leaves', () => {
      const { room, humans, clock, advance, onClosed } = recoveryRoom('teamWar');
      const watcher = room.join('Watcher', () => {}, true);
      for (const human of humans) room.disconnect(human.id);
      advance(5000);
      expect(room.state().players.filter((player) => player.substituteBot)).toHaveLength(4);
      expect(watcher.host).toBe(true);
      room.disconnect(watcher.id);
      expect(onClosed).toHaveBeenCalledOnce();
      expect(clock.running).toBe(false);
      expect(room.matchSnapshot).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('cancels substitution on normal finish and on disposal', () => {
      const { room, absent, advance } = recoveryRoom();
      room.disconnect(absent.id);
      const snapshot = room.matchSnapshot!;
      snapshot.finished = true;
      snapshot.outcome.finished = true;
      expect(room.finishRound(room.roundId!, snapshot)).not.toBeNull();
      advance(6000);
      expect(room.state().botAssisted).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      room.dispose();
    });
  });

  it('clears the flag when they come back', () => {
    const { room, bob, connectedFlags } = twoPlayerRoom();
    const clock = manualClock();
    startMatch(room, 'p1', room.lobbyRevision, clock);

    room.disconnect(bob.id);
    clock.tick(3);
    expect(connectedFlags()[1]?.[1]).toBe(false);

    room.resume(bob, () => {});
    clock.tick(3);
    expect(connectedFlags()[1]?.[1]).toBe(true);
    room.dispose();
  });

  it('gives up the seat when they drop before the match starts', () => {
    const { room, bob } = twoPlayerRoom();
    room.disconnect(bob.id);
    expect(room.playerCount).toBe(1);
  });
});
