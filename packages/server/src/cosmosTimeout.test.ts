import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CosmosClient } from '@azure/cosmos';
import { cosmosAttempt, isTransientCosmosError } from './cosmosRetry';

// A local endpoint that accepts connections and never answers, like the stalled request behind the s1 lease loss.
let server: Server;
let endpoint: string;
const open = new Set<Socket>();

beforeAll(async () => {
  server = createServer(() => {});
  server.on('connection', (socket) => { open.add(socket); socket.on('close', () => open.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const socket of open) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function container(requestTimeout: number) {
  return new CosmosClient({
    endpoint, key: Buffer.from('neonfall-test-key').toString('base64'),
    connectionPolicy: { requestTimeout, enableEndpointDiscovery: false },
  }).database('neonfall').container('scores');
}

describe('Cosmos SDK against a stalled endpoint', () => {
  it('gives up at the connection policy timeout with a transient error', async () => {
    const started = Date.now();
    const error = await container(300).item('id', 'partition').read().catch((failure: unknown) => failure);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(isTransientCosmosError(error)).toBe(true);
  });

  it('ends a whole operation, SDK retries included, when the attempt signal aborts', async () => {
    const started = Date.now();
    const error = await cosmosAttempt((options) => container(60_000).items.query('SELECT * FROM c', options).fetchAll(), 300)
      .catch((failure: unknown) => failure);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(isTransientCosmosError(error)).toBe(true);
  });
});
