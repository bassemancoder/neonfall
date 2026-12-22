import type { IncomingMessage } from 'node:http';
import { gunzip } from 'node:zlib';
import { measureBlocking } from '../blocking';

/** A replay compresses hard, so anything larger than this is not a real submission. */
export const MAX_BODY_BYTES = 512 * 1024;

/** Bounds the damage a gzip bomb can do: the compressed cap alone would not. */
export const MAX_INFLATED_BYTES = 4 * 1024 * 1024;

/** Backstop for a body that stops arriving; a 512 KiB replay needs only about 9 KB/s to fit. */
export const BODY_READ_TIMEOUT_MS = 60_000;

export type BodyError = 'tooLarge' | 'badEncoding' | 'badJson' | 'badType' | 'aborted';

export type BodyResult = { ok: true; value: unknown } | { ok: false; error: BodyError };

function readCapped(request: IncomingMessage, maxBytes: number, timeoutMs: number): Promise<Buffer | null | 'aborted'> {
  return new Promise((settle) => {
    // A request destroyed while its handler awaited never emits end or error again.
    if (request.destroyed || request.readableAborted) {
      settle('aborted');
      return;
    }
    const resolve = (result: Buffer | null | 'aborted'): void => {
      clearTimeout(timer);
      settle(result);
    };
    const timer = setTimeout(() => {
      request.destroy();
      resolve('aborted');
    }, timeoutMs);
    timer.unref();
    const chunks: Buffer[] = [];
    let size = 0;

    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        request.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('close', () => { if (!request.complete) resolve('aborted'); });
    request.on('error', () => resolve('aborted'));
  });
}

function inflate(raw: Buffer): Promise<Buffer | null> {
  return new Promise((resolve) => {
    gunzip(raw, { maxOutputLength: MAX_INFLATED_BYTES }, (error, result) => {
      resolve(error ? null : result);
    });
  });
}

/**
 * Reads a JSON request body, gzipped or not. Every limit is enforced while reading, so
 * an oversized or hostile body is dropped before it can be held in memory or parsed.
 */
export async function readJsonBody(
  request: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
  timeoutMs = BODY_READ_TIMEOUT_MS,
): Promise<BodyResult> {
  const type = request.headers['content-type'] ?? '';
  if (!type.toLowerCase().startsWith('application/json')) return { ok: false, error: 'badType' };

  const encoding = (request.headers['content-encoding'] ?? '').toLowerCase();
  if (encoding !== '' && encoding !== 'gzip') return { ok: false, error: 'badEncoding' };

  const raw = await readCapped(request, maxBytes, timeoutMs);
  if (raw === 'aborted') return { ok: false, error: 'aborted' };
  if (!raw) return { ok: false, error: 'tooLarge' };

  const body = encoding === 'gzip' ? await inflate(raw) : raw;
  if (!body) return { ok: false, error: 'tooLarge' };

  try {
    return { ok: true, value: measureBlocking('requestJson', () => JSON.parse(body.toString('utf8')) as unknown) };
  } catch {
    return { ok: false, error: 'badJson' };
  }
}
