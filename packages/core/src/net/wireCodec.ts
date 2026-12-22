import { deflateSync, inflateSync, strFromU8, strToU8 } from 'fflate';

/** Room socket frames are binary: raw deflate (RFC 1951, no zlib header) of the UTF-8 JSON message. */
export const WIRE_DEFLATE_LEVEL = 1;
/** Largest decoded client message the server accepts, the same bound its 8 KiB socket payload limit set for JSON text. */
export const MAX_CLIENT_MESSAGE_BYTES = 8 * 1024;
/** Without a supplied buffer fflate allocates and zeroes 128 KiB per deflate block, ten times the work of inflating. */
const SCRATCH_BYTES = 256 * 1024;
let scratch: Uint8Array | null = null;

export function encodeWireText(text: string): Uint8Array<ArrayBuffer> {
  return deflateSync(strToU8(text), { level: WIRE_DEFLATE_LEVEL });
}

/** Throws on a frame that is not valid raw deflate. */
export function decodeWireText(frame: Uint8Array): string {
  scratch ??= new Uint8Array(SCRATCH_BYTES);
  // fflate truncates silently at the end of a supplied buffer, so a full one may be cut short.
  const inflated = inflateSync(frame, { out: scratch });
  return strFromU8(inflated.byteLength < scratch.byteLength ? inflated : inflateSync(frame));
}

/** Decodes a browser socket event's data (binaryType 'arraybuffer'); text frames are refused. */
export function decodeWireFrame(data: unknown): string {
  if (!(data instanceof ArrayBuffer)) throw new TypeError('Room frames must be binary.');
  return decodeWireText(new Uint8Array(data));
}
