import { randomUUID } from 'node:crypto';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { join } from 'node:path';

const PORT_KEYS = ['NEONFALL_E2E_WEB_PORT', 'NEONFALL_E2E_SERVER_PORT'] as const;

function testPort(env: NodeJS.ProcessEnv, key: typeof PORT_KEYS[number]): number {
  const raw = env[key];
  if (raw === undefined) return 0;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${key} must be an integer between 1 and 65535.`);
  }
  return port;
}

/**
 * Config is evaluated again in Playwright's child processes. Publish the chosen
 * ports and artifact identity before they spawn, rather than allocating per worker.
 */
export async function configureE2ERun(env: NodeJS.ProcessEnv = process.env): Promise<{
  webPort: number;
  serverPort: number;
  outputDir: string;
}> {
  const ports = PORT_KEYS.map((key) => testPort(env, key));
  if (ports[0] !== 0 && ports[0] === ports[1]) {
    throw new Error('E2E web and server ports must be different.');
  }

  let runId = env.NEONFALL_E2E_RUN_ID;
  if (runId !== undefined) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(runId) ||
        ports.includes(0)) {
      throw new Error('Invalid inherited E2E run configuration.');
    }
  } else {
    const reservations: Server[] = [];
    try {
      // Hold both sockets together, reserving explicit overrides first so an
      // automatic allocation cannot claim the other server's requested port.
      const order = [0, 1].sort((left, right) => Number(ports[right] !== 0) - Number(ports[left] !== 0));
      for (const index of order) {
        const server = createServer();
        reservations.push(server);
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen({ port: ports[index], exclusive: true }, resolve);
        }).catch((cause: unknown) => {
          throw new Error(`Cannot reserve ${PORT_KEYS[index]} (${ports[index] || 'automatic'}).`, { cause });
        });
        ports[index] = (server.address() as AddressInfo).port;
      }
    } finally {
      await Promise.all(reservations.filter((server) => server.listening).map((server) =>
        new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
      ));
    }
    runId = randomUUID();
    env.NEONFALL_E2E_RUN_ID = runId;
    for (const [index, key] of PORT_KEYS.entries()) env[key] = String(ports[index]);
  }

  return { webPort: ports[0], serverPort: ports[1], outputDir: join('test-results', runId) };
}

/**
 * Extra backend ports for suites that run more than one shard. Like the main pair they are
 * chosen once in the runner process and inherited by every re-evaluation of the config.
 */
export async function reserveExtraPorts(
  key: string, count: number, exclude: readonly number[], env: NodeJS.ProcessEnv = process.env,
): Promise<number[]> {
  const raw = env[key];
  if (raw !== undefined) {
    const ports = raw.split(',').map(Number);
    if (ports.length !== count || new Set([...ports, ...exclude]).size !== count + exclude.length ||
        ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new Error(`${key} must list ${count} distinct ports not used by the run.`);
    }
    return ports;
  }
  const reservations: Server[] = [];
  const ports: number[] = [];
  try {
    while (ports.length < count) {
      const server = createServer();
      reservations.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen({ port: 0, exclusive: true }, resolve);
      });
      const port = (server.address() as AddressInfo).port;
      if (!exclude.includes(port)) ports.push(port);
    }
  } finally {
    await Promise.all(reservations.filter((server) => server.listening).map((server) =>
      new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
    ));
  }
  env[key] = ports.join(',');
  return ports;
}
