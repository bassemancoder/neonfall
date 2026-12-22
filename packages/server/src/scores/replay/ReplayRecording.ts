import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { isReplayId, PUBLIC_REPLAY_MAX_BYTES } from '@neonfall/core/net';
import { measureBlocking } from '../../blocking';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
export const MAX_COMPRESSED_REPLAY_BYTES = 1024 * 1024;
export const MAX_REPLAY_DOCUMENT_BYTES = 1_900_000;
const MAX_RECORDING_BYTES = PUBLIC_REPLAY_MAX_BYTES - 8192;

export interface StoredReplay<Version extends number = number> {
  replayId: string;
  replayVersion: Version;
  replayData: string;
}

export async function encodeReplayRecording<Version extends number>(recording: { version: Version }): Promise<StoredReplay<Version>> {
  const raw = measureBlocking('replayEncode', () => Buffer.from(JSON.stringify(recording)));
  if (raw.length > MAX_RECORDING_BYTES) throw new Error('Replay too large');
  const compressed = await compress(raw);
  if (compressed.length > MAX_COMPRESSED_REPLAY_BYTES) throw new Error('Replay too large');
  return { replayId: randomUUID(), replayVersion: recording.version, replayData: compressed.toString('base64') };
}

export async function decodeReplayRecording(stored: StoredReplay, version: number): Promise<unknown> {
  if (stored.replayVersion !== version || !isReplayId(stored.replayId) || typeof stored.replayData !== 'string' ||
    stored.replayData.length > Math.ceil(MAX_COMPRESSED_REPLAY_BYTES / 3) * 4) throw new Error('Unsupported replay');
  const compressed = Buffer.from(stored.replayData, 'base64');
  if (compressed.length > MAX_COMPRESSED_REPLAY_BYTES || compressed.toString('base64') !== stored.replayData) {
    throw new Error('Invalid replay encoding');
  }
  const raw = await decompress(compressed, { maxOutputLength: MAX_RECORDING_BYTES });
  return measureBlocking('replayDecode', () => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as unknown);
}