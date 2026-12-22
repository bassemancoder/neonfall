import type { LobbyFeedbackPreset, RoomPlayer } from '@neonfall/core/net';
import type { LobbyFeedbackDisplay } from '@/net/RemoteSession';

/** One Say preset placed on the Tactics table: under a seat's score chip, or in the watchers' line. */
export interface TacticsSay {
  sequence: number;
  playerId: string;
  /** The sender's seat, or null for a watcher. */
  seat: number | null;
  /** Watchers only; seats are named by their score chip. */
  name: string;
  preset: LobbyFeedbackPreset;
}

/** Places each live preset on its sender's seat, or with the watchers; senders the room no longer knows are dropped. */
export function tacticsSays(
  messages: readonly LobbyFeedbackDisplay[],
  seats: readonly { playerId: string }[],
  players: readonly RoomPlayer[],
): TacticsSay[] {
  const says: TacticsSay[] = [];
  for (const message of messages) {
    const seat = seats.findIndex((entry) => entry.playerId === message.playerId);
    const player = players.find((entry) => entry.id === message.playerId);
    if (seat < 0 && !player?.spectator) continue;
    says.push({
      sequence: message.sequence, playerId: message.playerId, seat: seat < 0 ? null : seat,
      name: player?.name ?? '', preset: message.preset,
    });
  }
  return says.sort((left, right) => left.sequence - right.sequence);
}
