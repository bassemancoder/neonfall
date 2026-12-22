import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { ServerMessage } from '@neonfall/core/net';
import { MAX_CLIENT_MESSAGE_BYTES, WIRE_DEFLATE_LEVEL } from '@neonfall/core/net/wireCodec';
import type { RawData, WebSocket } from 'ws';
import { traffic } from '../traffic';

export const MAX_BUFFERED_BYTES = 256 * 1024;
const MAX_SERVER_MESSAGE_BYTES = 4 * 1024 * 1024;

/** The shared immutable compressed payload belongs to this broadcast, never a later one. */
export type SendServerMessage = (message: ServerMessage, encoded?: Buffer) => void;

export function encodeServerMessage(message: ServerMessage): Buffer {
  return deflateRawSync(Buffer.from(serverMessageJson(message), 'utf8'), { level: WIRE_DEFLATE_LEVEL });
}

/** The JSON that encodeServerMessage compresses, with snapshot cells as base64. */
export function serverMessageJson(message: ServerMessage): string {
  const wire = message.type === 'snapshot' ? { ...message, snapshot: { ...message.snapshot,
    boards: message.snapshot.boards.map((board) => ({ ...board,
      cells: Buffer.from(board.cells.buffer, board.cells.byteOffset, board.cells.byteLength).toString('base64'),
    })),
  } } : message;
  return JSON.stringify(wire);
}

/** Throws when the frame is not raw deflate or inflates beyond the client message bound. */
export function decodeClientFrame(frame: RawData): string {
  return inflateRawSync(frameBytes(frame), { maxOutputLength: MAX_CLIENT_MESSAGE_BYTES }).toString('utf8');
}

/** The client side of the wire format, for Node peers such as the network benchmark and socket tests. */
export function encodeClientFrame(message: unknown): Buffer {
  return deflateRawSync(Buffer.from(JSON.stringify(message), 'utf8'), { level: WIRE_DEFLATE_LEVEL });
}

export function decodeServerFrame(frame: RawData): unknown {
  return JSON.parse(inflateRawSync(frameBytes(frame), { maxOutputLength: MAX_SERVER_MESSAGE_BYTES }).toString('utf8'));
}

function frameBytes(raw: RawData): Buffer {
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
}

export function createSocketSender(
  socket: Pick<WebSocket, 'readyState' | 'OPEN' | 'send' | 'bufferedAmount' | 'terminate'>,
  maxBufferedBytes = MAX_BUFFERED_BYTES,
): SendServerMessage {
  let stopped = false;
  return (message, encoded) => {
    if (stopped || socket.readyState !== socket.OPEN) return;
    const payload = encoded ?? encodeServerMessage(message);
    if (socket.bufferedAmount + payload.byteLength > maxBufferedBytes) {
      stopped = true;
      traffic.add('socket backpressure');
      socket.terminate();
      return;
    }
    socket.send(payload, { binary: true });
  };
}
