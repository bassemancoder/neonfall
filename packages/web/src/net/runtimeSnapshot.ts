import type { MatchSnapshot } from '@neonfall/core/game';
import { decodeSnapshotCells, type ServerMessage } from '@neonfall/core/net';
import type { ServerSnapshot as ContractServerSnapshot } from '@neonfall/contract/types';

/** A validated wire snapshot with its base64 cells decoded; null when any board's cells are malformed. */
export function toRuntimeSnapshot(
  message: ContractServerSnapshot,
): Extract<ServerMessage, { type: 'snapshot' }> | null {
  const boards: MatchSnapshot['boards'] = [];
  for (const board of message.snapshot.boards) {
    const cells = decodeSnapshotCells(board.cells, board.dimensions);
    if (!cells) return null;
    boards.push({ ...board, cells });
  }
  return {
    type: 'snapshot',
    snapshot: { ...message.snapshot, boards },
    events: message.events,
  };
}
