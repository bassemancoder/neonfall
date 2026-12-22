import { describe, expect, it } from 'vitest';
import type { RoomPlayer } from '@neonfall/core/net';
import type { LobbyFeedbackDisplay } from '@/net/RemoteSession';
import { tacticsSays } from './tacticsSay';

function player(id: string, name: string, spectator = false): RoomPlayer {
  return { id, name, ready: false, connected: true, host: id === 'p1', spectator, ping: null } as RoomPlayer;
}

function message(playerId: string, preset: LobbyFeedbackDisplay['preset'], sequence: number): LobbyFeedbackDisplay {
  return { playerId, preset, lobbyRevision: 4, sequence, expiresAt: 10_000 };
}

describe('Tactics Say presets', () => {
  const seats = [{ playerId: 'p2' }, { playerId: 'p1' }, { playerId: 'p3' }];
  const players = [player('p1', 'Ada'), player('p2', 'Bo'), player('p3', 'CPU'), player('s1', 'Cy', true), player('s2', 'Di', true)];

  it('places a player on their seat in turn order, not their room ID order', () => {
    expect(tacticsSays([message('p1', 'goodLuck', 1), message('p2', 'hi', 2)], seats, players)).toEqual([
      { sequence: 1, playerId: 'p1', seat: 1, name: 'Ada', preset: 'goodLuck' },
      { sequence: 2, playerId: 'p2', seat: 0, name: 'Bo', preset: 'hi' },
    ]);
  });

  it('gives watchers no seat, keeps their names, and orders everything by arrival', () => {
    const says = tacticsSays([message('s2', 'niceOne', 7), message('s1', 'goodGame', 3), message('p3', 'thanks', 5)], seats, players);
    expect(says.map((say) => [say.playerId, say.seat, say.name])).toEqual([
      ['s1', null, 'Cy'], ['p3', 2, 'CPU'], ['s2', null, 'Di'],
    ]);
  });

  it('drops senders that are neither seated nor watching', () => {
    expect(tacticsSays([message('p9', 'hi', 1), message('s9', 'hi', 2)], seats, [...players, player('p9', 'Late')])).toEqual([]);
  });
});
