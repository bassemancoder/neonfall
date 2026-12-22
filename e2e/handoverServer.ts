import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOM_CODE_ALPHABET } from '@neonfall/core/net';
import { createRouter, type Router, type RouterDeps } from '../packages/server/src/http/router';
import { SocketServer } from '../packages/server/src/net/SocketServer';
import { Leaderboard } from '../packages/server/src/scores/Leaderboard';
import { NO_COUNTRIES } from '../packages/server/src/scores/geo';
import { RateLimiter } from '../packages/server/src/rateLimit';
import { MemoryScoreStore } from '../packages/server/src/scores/store/ScoreStore';
import { VerificationQueue } from '../packages/server/src/scores/verify';
import { HandoverCoordinator } from '../packages/server/src/handover/HandoverCoordinator';
import { MemoryHandoverStore } from '../packages/server/src/handover/store';
import type { HandoverEndpoint } from '../packages/server/src/handover/protocol';
import { RoomRegistry } from '../packages/server/src/rooms/RoomRegistry';

export const HANDOVER_TEST_KEY = Buffer.alloc(32, 73);
export const HANDOVER_NAMESPACE_A = ROOM_CODE_ALPHABET.slice(0, 16);
export const HANDOVER_NAMESPACE_B = ROOM_CODE_ALPHABET.slice(16);

export const HANDOVER_TEST_INSTANCES = [
  { instance: 's1a', partition: 'partition-a', namespace: HANDOVER_NAMESPACE_A, generation: 'ga-e2e', active: true, peer: 's1b' },
  { instance: 's1b', partition: 'partition-a', namespace: HANDOVER_NAMESPACE_A, generation: 'gb-e2e', active: false, peer: 's1a' },
  { instance: 's1c', partition: 'partition-b', namespace: HANDOVER_NAMESPACE_B, generation: 'gc-e2e', active: false, peer: 's1d' },
  { instance: 's1d', partition: 'partition-b', namespace: HANDOVER_NAMESPACE_B, generation: 'gd-e2e', active: false, peer: 's1c' },
] as const;

export function handoverUrlsFromEnvironment(environment: NodeJS.ProcessEnv = process.env): string[] {
  const basePort = Number(environment.NEONFALL_E2E_SERVER_PORT);
  const extraPorts = (environment.NEONFALL_E2E_HANDOVER_PORTS ?? '').split(',').map(Number);
  const ports = [basePort, ...extraPorts];
  if (!environment.NEONFALL_E2E_RUN_ID || ports.length !== HANDOVER_TEST_INSTANCES.length ||
      ports.some((port) => !Number.isSafeInteger(port) || port < 1 || port > 65535) ||
      new Set(ports).size !== ports.length || ports.some((port) => port === 4173 || port === 8787)) {
    throw new Error('Invalid isolated handover E2E server ports.');
  }
  return ports.map((port) => `http://127.0.0.1:${port}`);
}

export function handoverShardMap(urls: readonly string[]): { shards: Array<Record<string, unknown>> } {
  if (urls.length !== HANDOVER_TEST_INSTANCES.length) throw new Error('The handover map requires four configured instances.');
  return {
    shards: [{
      id: 1,
      url: urls[0],
      accepting: true,
      instances: HANDOVER_TEST_INSTANCES.map((instance, index) => ({
        instance: instance.instance,
        url: urls[index],
        partition: instance.partition,
        namespace: instance.namespace,
      })),
    }],
  };
}

interface RunningInstance {
  instance: typeof HANDOVER_TEST_INSTANCES[number];
  registry: RoomRegistry;
  server: Server;
  sockets: SocketServer;
  setRoute: (route: Router) => void;
  setCoordinator: (coordinator: HandoverCoordinator) => void;
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolveListen);
  });
}

async function closeInstances(instances: RunningInstance[]): Promise<void> {
  await Promise.all(instances.map(async ({ server, sockets }) => {
    sockets.dispose();
    if (!server.listening) return;
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }));
}

async function startFixture(): Promise<RunningInstance[]> {
  if (process.env.COSMOS_ENDPOINT || process.env.GOOGLE_CLIENT_SECRET) {
    throw new Error('Handover E2E fixture must use isolated memory stores and no account credentials.');
  }
  const urls = handoverUrlsFromEnvironment();
  const ports = urls.map((url) => Number(new URL(url).port));
  const sharedStore = new MemoryHandoverStore();
  const instances: RunningInstance[] = [];
  let random = 0;

  // One fixture process hosts four independently bound servers; this is network integration,
  // not proof of operating-system process or crash isolation.
  try {
    for (const instance of HANDOVER_TEST_INSTANCES) {
      const now = () => Date.now();
      let coordinator: HandoverCoordinator | undefined;
      const registry = new RoomRegistry({
        shardId: 1,
        roomNamespace: instance.namespace,
        randomInt: (bound) => random++ % bound,
        token: randomUUID,
        now,
        runtimeAllowed: () => coordinator?.runtimeAllowed ?? false,
      });
      let route: Router | undefined;
      const server = createServer((request, response) => {
        if (route) route(request, response);
        else { response.writeHead(503); response.end(); }
      });
      server.once('close', () => coordinator?.dispose());
      const sockets = new SocketServer(server, {
        allowedOrigins: [],
        now,
        admission: () => coordinator?.accepting ?? false,
        connection: () => ({ registry, now }),
      });
      instances.push({ instance, registry, server, sockets,
        setRoute: (next) => { route = next; },
        setCoordinator: (next) => { coordinator = next; },
      });
    }

    for (const [index, running] of instances.entries()) {
      const peerIndex = HANDOVER_TEST_INSTANCES.findIndex((candidate) => candidate.instance === running.instance.peer);
      const peer = HANDOVER_TEST_INSTANCES[peerIndex]!;
      const endpoint: HandoverEndpoint = {
        shard: 1,
        instance: running.instance.instance,
        partition: running.instance.partition,
        generation: running.instance.generation,
        url: urls[index]!,
      };
      const coordinator = new HandoverCoordinator({
        endpoint,
        roomNamespace: running.instance.namespace,
        peers: [{
          shard: 1,
          instance: peer.instance,
          partition: peer.partition,
          generation: peer.generation,
          url: urls[peerIndex]!,
        }],
        key: HANDOVER_TEST_KEY,
        store: sharedStore,
        registry: running.registry,
        bootstrapActive: running.instance.active,
        standby: !running.instance.active,
      });
      const now = () => Date.now();
      const deps: RouterDeps = {
        registry: running.registry,
        leaderboard: new Leaderboard({
          store: new MemoryScoreStore(), queue: new VerificationQueue(2), now, cacheMs: 0, budgetMs: 2_000,
        }),
        countries: NO_COUNTRIES,
        submissions: new RateLimiter({ capacity: 20, refillMs: 1_000, now }),
        reads: new RateLimiter({ capacity: 100, refillMs: 1_000, now }),
        roomCreations: new RateLimiter({ capacity: 20, refillMs: 1_000, now }),
        shardId: 1,
        version: 'handover-e2e',
        accepting: true,
        allowedOrigins: [],
        handover: coordinator,
      };
      running.setCoordinator(coordinator);
      running.setRoute(createRouter(deps));
      if (running.instance.active) await coordinator.initialize();
      coordinator.startMaintenance();
    }

    await Promise.all(instances.map((instance, index) => listen(instance.server, ports[index]!)));
    return instances;
  } catch (error) {
    await closeInstances(instances);
    throw error;
  }
}

if (process.env.NEONFALL_E2E_HANDOVER_SERVER === '1' &&
    process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const instances = await startFixture();
  console.log('Four-instance handover E2E fixture is listening.');
  let closing: Promise<void> | undefined;
  const stop = (): void => {
    closing ??= closeInstances(instances).finally(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
