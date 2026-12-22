import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { readJsonBody, type BodyResult } from './body';

/** Sends a partial body, aborts it, and reads the body after `delayMs`, as a handler awaiting auth would. */
async function readAfterAbort(delayMs: number): Promise<BodyResult | 'pending'> {
  let received!: (request: IncomingMessage) => void;
  const arrived = new Promise<IncomingMessage>((resolve) => { received = resolve; });
  const server = createServer((request) => received(request));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = httpRequest({
      port: (server.address() as AddressInfo).port, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '100' },
    });
    client.on('error', () => {});
    client.write('{"partial":');
    const request = await arrived;
    const closed = new Promise((resolve) => request.once('close', resolve));
    if (delayMs > 0) {
      client.destroy();
      await closed;
    } else {
      setTimeout(() => client.destroy(), 20);
    }
    return await Promise.race([
      readJsonBody(request),
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 2000)),
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('readJsonBody', () => {
  it('settles when the client aborted before the body was read', async () => {
    expect(await readAfterAbort(1)).toEqual({ ok: false, error: 'aborted' });
  });

  it('settles when the client aborts while the body is being read', async () => {
    expect(await readAfterAbort(0)).toEqual({ ok: false, error: 'aborted' });
  });

  it('gives up on a client that stops sending its body', async () => {
    let received!: (request: IncomingMessage) => void;
    const arrived = new Promise<IncomingMessage>((resolve) => { received = resolve; });
    const server = createServer((request) => received(request));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = httpRequest({
        port: (server.address() as AddressInfo).port, method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '100' },
      });
      client.on('error', () => {});
      client.write('{"partial":');
      const request = await arrived;
      expect(await readJsonBody(request, 1024, 50)).toEqual({ ok: false, error: 'aborted' });
      expect(request.destroyed).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
