import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { shardPrefix } from '@neonfall/core/net';
import type { RoomCheckpoint } from '../rooms/Room';
import type { RoomRegistryCheckpoint } from '../rooms/RoomRegistry';
import {
  createHandoverProof, HANDOVER_MAX_CHECKPOINT_BYTES, HANDOVER_REQUEST_MAX_BYTES, HandoverCoordinator, PendingHandoverWork,
  type HandoverAction, type HandoverRegistry,
  type ResumeStatusRequest,
} from './HandoverCoordinator';
import { type HandoverEndpoint, type HandoverJob, type HandoverPeer } from './protocol';
import { MemoryHandoverStore, type HandoverRecord, type HandoverStore } from './store';
import { ProcessLease, PROCESS_LEASE_MS, PROCESS_LEASE_WAIT_MS, PROCESS_LEASE_RENEW_MS } from './ProcessLease';
import { captureLogs } from '../log';

const KEY = Buffer.alloc(32, 31);
const NOW = 100_000;

class FakeRegistry implements HandoverRegistry {
  maintenance = false;
  frozen = 0;
  restored: unknown;
  resumed = 0;
  retired = 0;
  readonly initialCheckpoint: RoomRegistryCheckpoint;

  constructor(checkpoint: RoomRegistryCheckpoint) {
    this.initialCheckpoint = checkpoint;
  }

  freezeForHandoff(): RoomRegistryCheckpoint {
    this.maintenance = true;
    this.frozen++;
    return structuredClone(this.initialCheckpoint);
  }

  restoreFromHandoff(checkpoint: RoomRegistryCheckpoint): void {
    this.maintenance = true;
    this.restored = structuredClone(checkpoint);
  }

  resumeAfterHandoff(): void {
    this.maintenance = false;
    this.resumed++;
  }

  retireAfterHandoff(): void {
    this.maintenance = true;
    this.retired++;
  }

  resumeStatus(proof: ResumeStatusRequest): boolean {
    return proof.code === 'A23456' && proof.resumeToken === 'a-private-room-token-123';
  }
}

interface Captured {
  status: number;
  body: unknown;
}

function endpoint(shard: number, instance: string, generation: string, url: string, partition = 'main'): HandoverEndpoint {
  return { shard, instance, generation, partition, url };
}

function registryCheckpoint(shard: number, roomData?: unknown): RoomRegistryCheckpoint {
  const roomDataList = roomData === undefined ? [] : Array.isArray(roomData) ? roomData : [roomData];
  return {
    version: 1, shardId: shard, roomNamespace: 'ABC',
    rooms: roomDataList.map((data, index) => ({
      code: `${shardPrefix(shard)}A234${'56789'[index]}`, testData: data,
    } as unknown as RoomCheckpoint)),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function signedCall(
  coordinator: HandoverCoordinator,
  action: HandoverAction,
  job: HandoverJob,
  now = NOW,
  nonce = 'abcdefghijklmnopqr',
): Promise<Captured> {
  const body = JSON.stringify(job);
  return signedBodyCall(coordinator, action, body, now, nonce);
}

async function signedBodyCall(
  coordinator: HandoverCoordinator,
  action: HandoverAction,
  body: string,
  now = NOW,
  nonce = 'abcdefghijklmnopqr',
  chunks: Array<string | Buffer> = [body],
): Promise<Captured> {
  const path = `/internal/handover/${action}`;
  const proof = createHandoverProof(KEY, path, body, now, nonce);
  const stream = Readable.from(chunks) as unknown as IncomingMessage;
  stream.method = 'POST';
  stream.url = path;
  stream.headers = {
    'content-type': 'application/json', 'x-neonfall-handover-time': String(proof.issuedAt),
    'x-neonfall-handover-nonce': proof.nonce, 'x-neonfall-handover-signature': proof.signature,
  };
  let status = 0;
  let result: Captured | undefined;
  const response = {
    setHeader: () => {},
    writeHead: (code: number) => { status = code; return response; },
    end: (value?: string) => { result = { status, body: value ? JSON.parse(value) as unknown : null }; },
  } as unknown as ServerResponse;
  await coordinator.handleManagement(action, stream, response);
  if (!result) throw new Error('Management request did not finish.');
  return result;
}

function peerFetch(coordinators: Map<string, HandoverCoordinator>): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const coordinator = coordinators.get(url.origin);
    if (!coordinator) return new Response('', { status: 503 });
    if (url.pathname === '/health') return new Response(JSON.stringify(coordinator.health), { status: 200 });
    const action = url.pathname.slice('/internal/handover/'.length) as HandoverAction;
    const body = typeof init?.body === 'string' ? init.body : '';
    const headers = new Headers(init?.headers);
    const stream = Readable.from([body]) as unknown as IncomingMessage;
    stream.method = 'POST';
    stream.url = url.pathname;
    stream.headers = Object.fromEntries(headers.entries());
    let status = 0;
    let payload = '';
    const response = {
      setHeader: () => {},
      writeHead: (code: number) => { status = code; return response; },
      end: (value?: string) => { payload = value ?? ''; },
    } as unknown as ServerResponse;
    await coordinator.handleManagement(action, stream, response);
    return new Response(payload, { status: status || 500 });
  };
}

function newCoordinator(
  identity: HandoverEndpoint,
  peers: HandoverPeer[],
  store: HandoverStore,
  registry: FakeRegistry,
  options: {
    bootstrapActive?: boolean; standby?: boolean; resetNonce?: string; drainPendingWork?: () => Promise<void>;
    fetch?: typeof fetch; now?: () => number; monotonicNow?: () => number;
  } = {},
): HandoverCoordinator {
  return new HandoverCoordinator({
    endpoint: identity, peers, roomNamespace: 'ABC', key: KEY, store, registry,
    now: () => NOW, monotonicNow: options.now ?? (() => NOW), ...options,
  });
}

describe('planned shard handover', () => {
  it('recovers the same deployed owner after restart without overlapping admission', async () => {
    let now = NOW;
    const identity = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const store = new MemoryHandoverStore(() => now);
    const originalRegistry = new FakeRegistry(registryCheckpoint(0));
    const original = newCoordinator(identity, [], store, originalRegistry, { bootstrapActive: true, now: () => now });
    await original.initialize();
    expect(original.accepting).toBe(true);
    const originalOwner = (await store.read('handover:main:ABC:ownership', 'owner'))!;

    const replacementRegistry = new FakeRegistry(registryCheckpoint(0));
    const replacement = newCoordinator(identity, [], store, replacementRegistry, { standby: true, now: () => now });
    await replacement.initialize();
    expect(replacement.accepting).toBe(false);
    now += PROCESS_LEASE_WAIT_MS;
    await replacement.initialize();
    expect(replacement.accepting).toBe(true);
    expect(original.accepting).toBe(false);
    expect(originalRegistry.retired).toBe(1);
    expect(replacementRegistry.restored).toBeUndefined();
    await expect(store.replace(originalOwner, originalOwner._etag!)).rejects.toThrow('changed concurrently');
  });

  it.each(['freezing', 'prepared', 'restoring', 'successorReady', 'fenced'] as const)(
    'does not reclaim a restarted owner in the %s phase', async (phase) => {
      let now = NOW;
      const identity = endpoint(0, 'source', 'generation-source', 'https://source.example');
      const store = new MemoryHandoverStore(() => now);
      const original = newCoordinator(identity, [], store, new FakeRegistry(registryCheckpoint(0)),
        { bootstrapActive: true, now: () => now });
      await original.initialize();
      const owner = (await store.read('handover:main:ABC:ownership', 'owner'))!;
      await store.replace({ ...owner, value: { owner: identity, phase } }, owner._etag!);
      const restarted = newCoordinator(identity, [], store, new FakeRegistry(registryCheckpoint(0)),
        { standby: true, now: () => now });
      await restarted.initialize();
      now += PROCESS_LEASE_WAIT_MS;
      await restarted.initialize();
      expect(restarted.accepting).toBe(false);
    },
  );

  it('keeps renewing owners exclusive and admits only one competing restart', async () => {
    let now = NOW;
    const identity = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const store = new MemoryHandoverStore(() => now);
    const original = newCoordinator(identity, [], store, new FakeRegistry(registryCheckpoint(0)),
      { bootstrapActive: true, now: () => now });
    await original.initialize();
    const replacements = Array.from({ length: 2 }, () => newCoordinator(identity, [], store,
      new FakeRegistry(registryCheckpoint(0)), { standby: true, now: () => now }));
    await Promise.all(replacements.map((replacement) => replacement.initialize()));
    for (let renewal = 0; renewal < 4; renewal++) {
      now += PROCESS_LEASE_RENEW_MS;
      await original.initialize();
      await Promise.all(replacements.map((replacement) => replacement.initialize()));
      expect(original.accepting).toBe(true);
      expect(replacements.map((replacement) => replacement.accepting)).toEqual([false, false]);
    }
    now += PROCESS_LEASE_WAIT_MS - 1;
    await Promise.all(replacements.map((replacement) => replacement.initialize()));
    expect(replacements.map((replacement) => replacement.accepting)).toEqual([false, false]);
    now++;
    await Promise.all(replacements.map((replacement) => replacement.initialize()));
    expect(replacements.filter((replacement) => replacement.accepting)).toHaveLength(1);
    await original.initialize();
    expect(original.accepting).toBe(false);
  });

  it('expires exactly on the monotonic deadline and ignores wall-clock jumps', async () => {
    let monotonic = 0;
    let wall = NOW;
    const identity = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const registry = new FakeRegistry(registryCheckpoint(0));
    const coordinator = newCoordinator(identity, [], new MemoryHandoverStore(() => wall), registry,
      { bootstrapActive: true, now: () => wall, monotonicNow: () => monotonic });
    await coordinator.initialize();
    wall += 86_400_000;
    monotonic = PROCESS_LEASE_MS - 1;
    expect(coordinator.accepting).toBe(true);
    wall = -86_400_000;
    monotonic++;
    expect(coordinator.runtimeAllowed).toBe(false);
    expect(coordinator.health.ready).toBe(false);
    expect(registry.retired).toBe(1);
    await coordinator.initialize();
    expect(coordinator.accepting).toBe(false);
    expect(registry.retired).toBe(1);
  });

  it('does not revive an expired process when a late renewal succeeds', async () => {
    let now = NOW;
    const store = new MemoryHandoverStore(() => now);
    const identity = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const registry = new FakeRegistry(registryCheckpoint(0));
    const coordinator = newCoordinator(identity, [], store, registry, { bootstrapActive: true, now: () => now });
    await coordinator.initialize();
    const release = deferred<void>();
    const replace = store.replace.bind(store);
    vi.spyOn(store, 'replace').mockImplementationOnce(async (record, etag) => {
      await release.promise;
      return replace(record, etag);
    });
    now += PROCESS_LEASE_RENEW_MS;
    const renewal = coordinator.initialize();
    now += PROCESS_LEASE_MS;
    expect(coordinator.runtimeAllowed).toBe(false);
    release.resolve();
    await renewal;
    expect(coordinator.accepting).toBe(false);
    expect(registry.retired).toBe(1);
  });

  it('recovers a promoted standby but never boots a different owner or generation', async () => {
    let now = NOW;
    const store = new MemoryHandoverStore(() => now);
    const sourceIdentity = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const targetIdentity = endpoint(0, 'target', 'generation-target', 'https://target.example');
    const peers = new Map<string, HandoverCoordinator>();
    const fetcher = vi.fn(peerFetch(peers));
    const source = newCoordinator(sourceIdentity, [targetIdentity], store, new FakeRegistry(registryCheckpoint(0)),
      { bootstrapActive: true, now: () => now, fetch: fetcher });
    const target = newCoordinator(targetIdentity, [sourceIdentity], store, new FakeRegistry(registryCheckpoint(0)),
      { standby: true, now: () => now, fetch: fetcher });
    peers.set(sourceIdentity.url, source);
    peers.set(targetIdentity.url, target);
    await source.initialize();
    const job = { handoffId: 'promote-and-restart', source: sourceIdentity, target: targetIdentity };
    expect((await signedCall(target, 'begin', job, now, 'promoted-restart-begin')).status).toBe(202);
    await vi.waitFor(() => expect(target.accepting).toBe(true));
    expect((await signedCall(target, 'abort', job, now, 'promoted-restart-abort')).status).toBe(409);
    fetcher.mockClear();
    expect((await signedCall(target, 'complete', job, now, 'promoted-restart-complete')).status).toBe(200);
    expect(fetcher).not.toHaveBeenCalled();
    const recoveredRegistry = new FakeRegistry(registryCheckpoint(0));
    const recovered = newCoordinator(targetIdentity, [sourceIdentity], store, recoveredRegistry,
      { standby: true, now: () => now });
    await recovered.initialize();
    expect(recovered.accepting).toBe(false);
    now += PROCESS_LEASE_WAIT_MS;
    await recovered.initialize();
    expect(recovered.accepting).toBe(true);
    expect(target.accepting).toBe(false);
    expect(recoveredRegistry.restored).toBeUndefined();
    const sibling = newCoordinator(sourceIdentity, [targetIdentity], store, new FakeRegistry(registryCheckpoint(0)),
      { bootstrapActive: true, now: () => now });
    await sibling.initialize();
    now += PROCESS_LEASE_WAIT_MS;
    await sibling.initialize();
    expect(sibling.accepting).toBe(false);
    expect(sibling.health.state).toBe('standby');
    const rebuilt = newCoordinator({ ...targetIdentity, generation: 'next-build' }, [sourceIdentity], store,
      new FakeRegistry(registryCheckpoint(0)), { now: () => now });
    await rebuilt.initialize();
    now += PROCESS_LEASE_WAIT_MS;
    await rebuilt.initialize();
    expect(rebuilt.accepting).toBe(true);
    expect((await store.read<{ owner: HandoverEndpoint }>('handover:main:ABC:ownership', 'owner'))?.value.owner)
      .toMatchObject({ instance: 'target', generation: 'next-build' });
    now += PROCESS_LEASE_RENEW_MS;
    await recovered.initialize();
    expect(recovered.accepting).toBe(false);
  });

  it('starts the non-owner sibling in standby, ready to become the next target', async () => {
    let now = NOW;
    const store = new MemoryHandoverStore(() => now);
    const a = endpoint(0, 'a', 'generation-a', 'https://a.example');
    const b = endpoint(0, 'b', 'generation-b', 'https://b.example');
    const stable = ({ generation: _generation, ...peer }: HandoverEndpoint) => peer;
    const fresh = newCoordinator(b, [stable(a)], store, new FakeRegistry(registryCheckpoint(0)), { now: () => now });
    await fresh.initialize();
    expect(fresh.health.state).toBe('standby');
    expect(await store.read('handover:main:ABC:ownership', 'owner')).toBeNull();

    const peers = new Map<string, HandoverCoordinator>();
    const fetcher = peerFetch(peers);
    const owner = newCoordinator(a, [stable(b)], store, new FakeRegistry(registryCheckpoint(0)),
      { bootstrapActive: true, now: () => now, fetch: fetcher });
    await owner.initialize();
    expect(owner.accepting).toBe(true);
    const next = newCoordinator({ ...b, generation: 'generation-b2' }, [stable(a)], store, new FakeRegistry(registryCheckpoint(0)),
      { now: () => now, fetch: fetcher });
    peers.set(a.url, owner);
    peers.set(b.url, next);
    await next.initialize();
    expect(next.health.state).toBe('standby');
    // Long enough for the rebuilt standby to take over the earlier standby process's lease.
    for (let step = 0; step < Math.ceil(PROCESS_LEASE_WAIT_MS / PROCESS_LEASE_RENEW_MS); step++) {
      now += PROCESS_LEASE_RENEW_MS;
      await owner.initialize();
      await next.initialize();
    }
    const job = { handoffId: 'a-to-b', source: a, target: { ...b, generation: 'generation-b2' } };
    expect((await signedCall(next, 'begin', job, now, 'standby-begin-nonce')).status).toBe(202);
    await vi.waitFor(() => expect(next.accepting).toBe(true));
    expect(owner.health.state).toBe('drained');

    const restartedA = newCoordinator({ ...a, generation: 'generation-a2' }, [stable(b)], store,
      new FakeRegistry(registryCheckpoint(0)), { bootstrapActive: true, now: () => now });
    await restartedA.initialize();
    expect(restartedA.health.state).toBe('standby');
  });

  it('claims a stuck partition once per cold-reset nonce', async () => {
    let now = NOW;
    const store = new MemoryHandoverStore(() => now);
    const a = endpoint(0, 'a', 'generation-a', 'https://a.example');
    const b = endpoint(0, 'b', 'generation-b', 'https://b.example');
    const partition = 'handover:main:ABC:ownership';
    await store.create({ id: 'owner', leaderboardId: partition, value: { owner: b, phase: 'successorReady', handoffId: 'stuck' } });
    const reset = newCoordinator({ ...a, generation: 'cold-1' }, [b], store, new FakeRegistry(registryCheckpoint(0)),
      { bootstrapActive: true, resetNonce: 'cold-nonce', now: () => now });
    await reset.initialize();
    expect(reset.accepting).toBe(true);
    expect((await store.read<{ resetNonce: string; phase: string }>(partition, 'owner'))?.value)
      .toMatchObject({ phase: 'active', resetNonce: 'cold-nonce' });

    const current = (await store.read(partition, 'owner'))!;
    await store.replace({ ...current, value: { ...(current.value as object), owner: b } }, current._etag!);
    const repeat = newCoordinator({ ...a, generation: 'cold-2' }, [b], store, new FakeRegistry(registryCheckpoint(0)),
      { bootstrapActive: true, resetNonce: 'cold-nonce', now: () => now });
    now += PROCESS_LEASE_WAIT_MS;
    await repeat.initialize();
    now += PROCESS_LEASE_WAIT_MS;
    await repeat.initialize();
    expect(repeat.accepting).toBe(false);
    expect(repeat.health.state).toBe('standby');
  });

  it('bounds lease writes and fences conflicts, disposal and failed renewal deadlines', async () => {
    let now = 0;
    const store = new MemoryHandoverStore(() => now);
    const writes = vi.spyOn(store, 'replace');
    const lease = new ProcessLease(store, 'lease-test', 'instance', () => now, async (ms) => { now += ms; });
    expect(await lease.maintain()).toBe(true);
    for (now = 1; now < PROCESS_LEASE_RENEW_MS; now += 100) await lease.maintain();
    expect(writes).not.toHaveBeenCalled();
    now = PROCESS_LEASE_RENEW_MS;
    expect(await lease.maintain()).toBe(true);
    expect(writes).toHaveBeenCalledTimes(1);
    writes.mockRejectedValue(new Error('Store unavailable'));
    now += PROCESS_LEASE_RENEW_MS;
    await lease.maintain();
    expect(lease.valid).toBe(true);
    now = PROCESS_LEASE_RENEW_MS + PROCESS_LEASE_MS;
    expect(lease.valid).toBe(false);
    expect(await lease.maintain()).toBe(false);
    writes.mockRestore();

    const conflict = new ProcessLease(store, 'conflict-test', 'instance', () => now);
    expect(await conflict.maintain()).toBe(true);
    const record = (await store.read('conflict-test', 'process:instance'))!;
    await store.replace({ ...record, value: { processId: 'replacement' } }, record._etag!);
    now += PROCESS_LEASE_RENEW_MS;
    expect(await conflict.maintain()).toBe(false);
    expect(conflict.lost).toBe(true);

    const pendingCreate = deferred<string>();
    const createStarted = deferred<void>();
    const delayed = new ProcessLease({
      read: async () => null,
      create: () => { createStarted.resolve(); return pendingCreate.promise; },
      replace: store.replace.bind(store),
    }, 'disposed-test', 'instance', () => now);
    const acquiring = delayed.maintain();
    await createStarted.promise;
    delayed.stop();
    pendingCreate.resolve('created-after-stop');
    expect(await acquiring).toBe(false);
    expect(delayed.valid).toBe(false);
  });

  describe('lease release on shutdown', () => {
    it('lets the next process of the instance claim at once, and only one of competing restarts', async () => {
      const now = 0;
      const store = new MemoryHandoverStore(() => now);
      const original = new ProcessLease(store, 'release-test', 'instance', () => now);
      expect(await original.maintain()).toBe(true);
      const waiting = new ProcessLease(store, 'release-test', 'instance', () => now);
      expect(await waiting.maintain()).toBe(false);
      const logs = captureLogs();
      try {
        expect(await original.release()).toBe(true);
        expect(logs.records.map((record) => record.event)).toContain('processLeaseReleased');
      } finally {
        logs.restore();
      }
      expect(original.valid).toBe(false);
      expect(original.lost).toBe(true);
      expect((await store.read<{ released?: boolean }>('release-test', 'process:instance'))?.value.released).toBe(true);

      const competitor = new ProcessLease(store, 'release-test', 'instance', () => now);
      const claims = await Promise.all([waiting.maintain(), competitor.maintain()]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect((await store.read<{ released?: boolean }>('release-test', 'process:instance'))?.value.released).toBeUndefined();
      expect(await original.maintain()).toBe(false);
    });

    it('releases nothing once the lease was lost, and ignores a malformed release marker', async () => {
      let now = 0;
      const store = new MemoryHandoverStore(() => now);
      const replaced = new ProcessLease(store, 'release-lost', 'instance', () => now);
      expect(await replaced.maintain()).toBe(true);
      const record = (await store.read('release-lost', 'process:instance'))!;
      await store.replace({ ...record, value: { version: 1, processId: 'b'.repeat(48) } }, record._etag!);
      expect(await replaced.release()).toBe(false);
      expect(replaced.lost).toBe(true);
      const next = new ProcessLease(store, 'release-lost', 'instance', () => now);
      expect(await next.maintain()).toBe(false);

      const expired = new ProcessLease(store, 'release-expired', 'instance', () => now);
      expect(await expired.maintain()).toBe(true);
      now += PROCESS_LEASE_MS;
      expect(await expired.release()).toBe(false);
      expect((await store.read<{ released?: boolean }>('release-expired', 'process:instance'))?.value.released).toBeUndefined();

      const malformed = (await store.read('release-expired', 'process:instance'))!;
      await store.replace({ ...malformed, value: { version: 1, processId: 'c'.repeat(48), released: 'yes' } }, malformed._etag!);
      const blocked = new ProcessLease(store, 'release-expired', 'instance', () => now);
      expect(await blocked.maintain()).toBe(false);
      now += PROCESS_LEASE_WAIT_MS;
      expect(await blocked.maintain()).toBe(false);
    });

    it('waits for an in-flight renewal before releasing with its new ETag', async () => {
      let now = 0;
      const store = new MemoryHandoverStore(() => now);
      const renewal = deferred<void>();
      const replace = store.replace.bind(store);
      const lease = new ProcessLease({
        read: store.read.bind(store),
        create: store.create.bind(store),
        replace: async (record, etag) => {
          if (!(record.value as { released?: boolean }).released) await renewal.promise;
          return replace(record, etag);
        },
      }, 'release-pending', 'instance', () => now);
      expect(await lease.maintain()).toBe(true);
      now = PROCESS_LEASE_RENEW_MS;
      const renewing = lease.maintain();
      const releasing = lease.release();
      renewal.resolve();
      expect(await renewing).toBe(true);
      expect(await releasing).toBe(true);
      expect((await store.read<{ released?: boolean }>('release-pending', 'process:instance'))?.value.released).toBe(true);
    });

    it('fences a shut-down owner without exiting, and its restart reclaims without waiting', async () => {
      const now = NOW;
      const identity = endpoint(0, 'source', 'generation-source', 'https://source.example');
      const store = new MemoryHandoverStore(() => now);
      const registry = new FakeRegistry(registryCheckpoint(0));
      const exit = vi.fn();
      const original = new HandoverCoordinator({
        endpoint: identity, peers: [], roomNamespace: 'ABC', key: KEY, store, registry, bootstrapActive: true,
        now: () => NOW, monotonicNow: () => now, exit,
      });
      await original.initialize();
      expect(original.accepting).toBe(true);
      await original.shutdown();
      expect(original.accepting).toBe(false);
      expect(original.runtimeAllowed).toBe(false);
      expect(registry.retired).toBe(1);
      expect(exit).not.toHaveBeenCalled();

      const restarted = newCoordinator({ ...identity, generation: 'generation-restart' }, [], store,
        new FakeRegistry(registryCheckpoint(0)), { now: () => now });
      await restarted.initialize();
      expect(restarted.accepting).toBe(true);
      expect((await store.read<{ owner: HandoverEndpoint }>('handover:main:ABC:ownership', 'owner'))?.value.owner)
        .toMatchObject({ instance: 'source', generation: 'generation-restart' });
    });

    it('lets a restarted standby take its lease at once, so the next handover need not wait', async () => {
      const now = NOW;
      const store = new MemoryHandoverStore(() => now);
      const a = endpoint(0, 'a', 'generation-a', 'https://a.example');
      const b = endpoint(0, 'b', 'generation-b', 'https://b.example');
      const stable = ({ generation: _generation, ...peer }: HandoverEndpoint) => peer;
      const peers = new Map<string, HandoverCoordinator>();
      const fetcher = peerFetch(peers);
      const owner = newCoordinator(a, [stable(b)], store, new FakeRegistry(registryCheckpoint(0)),
        { bootstrapActive: true, now: () => now, fetch: fetcher });
      await owner.initialize();
      const standby = newCoordinator(b, [stable(a)], store, new FakeRegistry(registryCheckpoint(0)), { now: () => now });
      await standby.initialize();
      expect(standby.health.state).toBe('standby');
      await standby.shutdown();

      const next = newCoordinator({ ...b, generation: 'generation-b2' }, [stable(a)], store,
        new FakeRegistry(registryCheckpoint(0)), { now: () => now, fetch: fetcher });
      peers.set(a.url, owner);
      peers.set(b.url, next);
      await next.initialize();
      const job = { handoffId: 'released-standby', source: a, target: { ...b, generation: 'generation-b2' } };
      expect((await signedCall(next, 'begin', job, now, 'released-standby-begin')).status).toBe(202);
      await vi.waitFor(() => expect(next.accepting).toBe(true));
      expect(owner.health.state).toBe('drained');
    });
  });

  describe('lease renewal retries', () => {
    const timeout = () => Object.assign(new Error('Request timed out'), { name: 'TimeoutError', code: 'TimeoutError' });

    async function renewingLease(partition: string) {
      let now = 0;
      const store = new MemoryHandoverStore(() => now);
      const sleeps: number[] = [];
      const lease = new ProcessLease(store, partition, 'instance', () => now, async (ms) => { sleeps.push(ms); now += ms; });
      expect(await lease.maintain()).toBe(true);
      now = PROCESS_LEASE_RENEW_MS;
      return { store, lease, sleeps, advance: (ms: number) => { now += ms; }, at: () => now };
    }

    it('keeps the lease when a stalled attempt is followed by a successful one', async () => {
      const { store, lease, sleeps, advance } = await renewingLease('retry-success');
      const replace = store.replace.bind(store);
      const writes = vi.spyOn(store, 'replace')
        .mockImplementationOnce(async () => { advance(5000); throw timeout(); })
        .mockImplementation(replace);
      expect(await lease.maintain()).toBe(true);
      expect(writes).toHaveBeenCalledTimes(2);
      expect(sleeps).toEqual([250]);
      expect(lease.valid).toBe(true);
    });

    it('recognizes its own timed-out write that landed, even across maintenance calls', async () => {
      const landedThenTimedOut = (replace: HandoverStore['replace']) => async <T>(record: HandoverRecord<T>, etag: string) => {
        await replace(record, etag);
        throw timeout();
      };
      // Within one renewal: the retry meets a 412, and the record still names this process.
      const within = await renewingLease('retry-landed');
      const replace = within.store.replace.bind(within.store);
      const writes = vi.spyOn(within.store, 'replace').mockImplementationOnce(landedThenTimedOut(replace))
        .mockImplementation(replace);
      expect(await within.lease.maintain()).toBe(true);
      expect(writes).toHaveBeenCalledTimes(2);
      expect(within.lease.lost).toBe(false);
      within.advance(PROCESS_LEASE_RENEW_MS);
      expect(await within.lease.maintain()).toBe(true);
      expect(writes).toHaveBeenCalledTimes(3);

      // Across renewals: every retry times out, and the next renewal's 412 is reconciled.
      const across = await renewingLease('retry-landed-later');
      const acrossReplace = across.store.replace.bind(across.store);
      const acrossWrites = vi.spyOn(across.store, 'replace').mockImplementationOnce(landedThenTimedOut(acrossReplace))
        .mockRejectedValueOnce(timeout()).mockRejectedValueOnce(timeout()).mockRejectedValueOnce(timeout())
        .mockRejectedValueOnce(timeout()).mockRejectedValueOnce(timeout()).mockImplementation(acrossReplace);
      expect(await across.lease.maintain()).toBe(true);
      expect(acrossWrites).toHaveBeenCalledTimes(6);
      across.advance(1000);
      expect(await across.lease.maintain()).toBe(true);
      expect(across.lease.lost).toBe(false);
      across.advance(PROCESS_LEASE_RENEW_MS);
      expect(await across.lease.maintain()).toBe(true);
    });

    it('treats a conflict after an unanswered write as lost when another process owns the record', async () => {
      const { store, lease } = await renewingLease('retry-stolen');
      const replace = store.replace.bind(store);
      vi.spyOn(store, 'replace').mockImplementationOnce(async (record, etag) => {
        await replace({ ...record, value: { version: 1, processId: 'f'.repeat(48) } }, etag);
        throw timeout();
      }).mockImplementation(replace);
      expect(await lease.maintain()).toBe(false);
      expect(lease.lost).toBe(true);
    });

    it('stops after six attempts and never starts one that cannot finish before the lease ends', async () => {
      const capped = await renewingLease('retry-cap');
      const cappedWrites = vi.spyOn(capped.store, 'replace').mockRejectedValue(timeout());
      expect(await capped.lease.maintain()).toBe(true);
      expect(cappedWrites).toHaveBeenCalledTimes(6);

      const slow = await renewingLease('retry-deadline');
      const starts: number[] = [];
      vi.spyOn(slow.store, 'replace').mockImplementation(async () => {
        starts.push(slow.at());
        slow.advance(5000);
        throw timeout();
      });
      slow.advance(12_000); // the first renewal starts late, as after a slow poll
      await slow.lease.maintain();
      const deadline = PROCESS_LEASE_MS;
      expect(starts.length).toBeLessThan(6);
      expect(Math.max(...starts) + 5000).toBeLessThan(deadline);
      expect(slow.lease.valid).toBe(slow.at() < deadline);
    });
  });

  it('exits once after losing its lease, but not when disposed', async () => {
    let now = NOW;
    const identity = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const store = new MemoryHandoverStore(() => now);
    const exit = vi.fn();
    const owner = new HandoverCoordinator({
      endpoint: identity, peers: [], roomNamespace: 'ABC', key: KEY, store,
      registry: new FakeRegistry(registryCheckpoint(0)), now: () => NOW, monotonicNow: () => now,
      bootstrapActive: true, exit,
    });
    await owner.initialize();
    expect(owner.accepting).toBe(true);
    now += PROCESS_LEASE_MS;
    expect(owner.runtimeAllowed).toBe(false);
    expect(owner.runtimeAllowed).toBe(false);
    await owner.initialize();
    expect(exit).toHaveBeenCalledTimes(1);

    const disposedExit = vi.fn();
    const disposed = new HandoverCoordinator({
      endpoint: identity, peers: [], roomNamespace: 'ABC', key: KEY, store: new MemoryHandoverStore(() => now),
      registry: new FakeRegistry(registryCheckpoint(0)), now: () => NOW, monotonicNow: () => now,
      bootstrapActive: true, exit: disposedExit,
    });
    await disposed.initialize();
    disposed.dispose();
    expect(disposed.runtimeAllowed).toBe(false);
    expect(disposedExit).not.toHaveBeenCalled();
  });

  it('does not recover an owner with a missing or malformed process lease', async () => {
    let now = NOW;
    const identity = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const store = new MemoryHandoverStore(() => now);
    const partition = 'handover:main:ABC:ownership';
    await store.create({ id: 'owner', leaderboardId: partition, value: { owner: identity, phase: 'active' } });
    const coordinator = newCoordinator(identity, [], store, new FakeRegistry(registryCheckpoint(0)),
      { bootstrapActive: true, now: () => now });
    await coordinator.initialize();
    now += PROCESS_LEASE_WAIT_MS;
    await coordinator.initialize();
    expect(coordinator.accepting).toBe(false);
    expect(await store.read(partition, 'process:source')).toBeNull();
    await store.create({ id: 'process:source', leaderboardId: partition, value: { version: 999, processId: 'invalid' } });
    await coordinator.initialize();
    now += PROCESS_LEASE_WAIT_MS;
    await coordinator.initialize();
    expect(coordinator.accepting).toBe(false);
  });

  it('renews metadata on one maintenance timer and disposes without checkpoint writes', async () => {
    vi.useFakeTimers();
    let monotonic = 0;
    const store = new MemoryHandoverStore();
    const writes = vi.spyOn(store, 'replace');
    const registry = new FakeRegistry(registryCheckpoint(0));
    const coordinator = newCoordinator(endpoint(0, 'source', 'generation-source', 'https://source.example'),
      [], store, registry, { bootstrapActive: true, monotonicNow: () => monotonic });
    try {
      coordinator.startMaintenance();
      await coordinator.initialize();
      coordinator.startMaintenance();
      expect(vi.getTimerCount()).toBe(1);
      monotonic += PROCESS_LEASE_RENEW_MS;
      await vi.advanceTimersByTimeAsync(PROCESS_LEASE_RENEW_MS);
      expect(coordinator.accepting).toBe(true);
      expect(writes.mock.calls.map(([record]) => record.id)).toEqual(['process:source']);
      expect(registry.frozen).toBe(0);
      coordinator.dispose();
      expect(vi.getTimerCount()).toBe(0);
      expect(coordinator.accepting).toBe(false);
      monotonic += PROCESS_LEASE_WAIT_MS;
      await vi.advanceTimersByTimeAsync(PROCESS_LEASE_WAIT_MS);
      expect(writes).toHaveBeenCalledTimes(1);
    } finally {
      coordinator.dispose();
      vi.useRealTimers();
    }
  });

  it('accepts string and Buffer request chunks and enforces the UTF-8 byte limit', async () => {
    const a = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const c = endpoint(0, 'target', 'generation-target', 'https://target.example');
    const job: HandoverJob = { handoffId: 'bounded-body', source: a, target: c };
    const bodyAtLimit = JSON.stringify(job).padEnd(HANDOVER_REQUEST_MAX_BYTES, ' ');
    expect(Buffer.byteLength(bodyAtLimit, 'utf8')).toBe(HANDOVER_REQUEST_MAX_BYTES);

    for (const chunks of [[bodyAtLimit], [Buffer.from(bodyAtLimit)]]) {
      const source = newCoordinator(a, [c], new MemoryHandoverStore(() => NOW),
        new FakeRegistry(registryCheckpoint(0)), { bootstrapActive: true });
      await source.initialize();
      expect(await signedBodyCall(source, 'prepare', bodyAtLimit, NOW,
        `body-chunk-${chunks[0] instanceof Buffer ? 'buffer' : 'string'}-01`, chunks))
        .toMatchObject({ status: 202, body: { status: 'accepted' } });
    }

    const source = newCoordinator(a, [c], new MemoryHandoverStore(() => NOW),
      new FakeRegistry(registryCheckpoint(0)), { bootstrapActive: true });
    await source.initialize();
    const oversizedUtf8Body = `{"padding":"${'é'.repeat(HANDOVER_REQUEST_MAX_BYTES / 2)}"}`;
    expect(oversizedUtf8Body.length).toBeLessThan(HANDOVER_REQUEST_MAX_BYTES);
    expect(Buffer.byteLength(oversizedUtf8Body, 'utf8')).toBeGreaterThan(HANDOVER_REQUEST_MAX_BYTES);
    expect(await signedBodyCall(source, 'prepare', oversizedUtf8Body, NOW, 'utf8-size-nonce-001'))
      .toMatchObject({ status: 400, body: { status: 'fenced' } });
    expect(await signedCall(source, 'prepare', job, NOW, 'utf8-size-nonce-001'))
      .toMatchObject({ status: 202, body: { status: 'accepted' } });
  });

  it('removes body listeners when a management request is aborted', async () => {
    const a = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const c = endpoint(0, 'target', 'generation-target', 'https://target.example');
    const source = newCoordinator(a, [c], new MemoryHandoverStore(() => NOW),
      new FakeRegistry(registryCheckpoint(0)), { bootstrapActive: true });
    const request = new Readable({ read: () => {} }) as unknown as IncomingMessage;
    request.method = 'POST';
    request.url = '/internal/handover/prepare';
    request.headers = { 'content-type': 'application/json' };
    let status = 0;
    const response = {
      setHeader: () => {}, writeHead: (code: number) => { status = code; }, end: () => {},
    } as unknown as ServerResponse;
    const handling = source.handleManagement('prepare', request, response);
    request.emit('aborted');
    await handling;
    expect(status).toBe(400);
    expect(['data', 'end', 'error', 'aborted'].map((event) => request.listenerCount(event))).toEqual([0, 0, 0, 0]);
  });

  it('restores the opaque room checkpoint paused, waits for hosted score promises, then retires and resumes', async () => {
    const store = new MemoryHandoverStore(() => NOW);
    const a = endpoint(0, 'instance-a', 'generation-a', 'https://a.example');
    const c = endpoint(0, 'instance-c', 'generation-c', 'https://c.example');
    const job: HandoverJob = { handoffId: 'move-a-c', source: a, target: c };
    const sourceRegistry = new FakeRegistry(registryCheckpoint(0, [
      { gameTick: 765, checkpoint: 'actual-engine-payload' }, { gameTick: 231, visibility: 'private' },
    ]));
    const targetRegistry = new FakeRegistry(registryCheckpoint(0));
    const coordinators = new Map<string, HandoverCoordinator>();
    const drainStarted = deferred<void>();
    const finishPending = deferred<void>();
    const pendingScores = new PendingHandoverWork();
    const scorePromise = deferred<void>();
    pendingScores.track(scorePromise.promise);
    const sourceWithDrain = newCoordinator(a, [{ shard: c.shard, instance: c.instance, partition: c.partition, url: c.url }], store, sourceRegistry, {
      bootstrapActive: true,
      fetch: peerFetch(coordinators),
      drainPendingWork: async () => { drainStarted.resolve(); await pendingScores.drain(); await finishPending.promise; },
    });
    coordinators.set(a.url, sourceWithDrain);
    const targetWithPeers = newCoordinator(c, [a], store, targetRegistry, { standby: true, fetch: peerFetch(coordinators) });
    coordinators.set(c.url, targetWithPeers);
    await sourceWithDrain.initialize();
    expect(sourceWithDrain.health).not.toHaveProperty('handoffId');

    expect((await signedCall(targetWithPeers, 'begin', job, NOW, 'begin-nonce-000001'))).toMatchObject({
      status: 202, body: { status: 'accepted' },
    });
    await drainStarted.promise;
    expect(sourceWithDrain.health.state).toBe('handoff');
    expect(targetWithPeers.health).toMatchObject({ state: 'ready', ready: true, handoffId: job.handoffId });
    expect(sourceRegistry.retired).toBe(0);
    expect(targetRegistry.resumed).toBe(0);
    expect(targetRegistry.restored).toEqual(sourceRegistry.initialCheckpoint);
    expect(targetWithPeers.accepting).toBe(false);

    scorePromise.resolve();
    finishPending.resolve();
    await vi.waitFor(() => expect(targetWithPeers.accepting).toBe(true));
    expect(sourceWithDrain.health.state).toBe('drained');
    expect(sourceRegistry.retired).toBe(1);
    expect(targetRegistry.resumed).toBe(1);
    expect(targetRegistry.maintenance).toBe(false);
    expect(targetRegistry.restored).toEqual(sourceRegistry.initialCheckpoint);
  });

  it('retries a timed-out target completion call before retiring the source', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const store = new MemoryHandoverStore(() => NOW);
      const sourceEndpoint = endpoint(0, 'instance-a', 'generation-a', 'https://a.example');
      const targetEndpoint = endpoint(0, 'instance-c', 'generation-c', 'https://c.example');
      const job: HandoverJob = { handoffId: 'retry-complete', source: sourceEndpoint, target: targetEndpoint };
      const sourceRegistry = new FakeRegistry(registryCheckpoint(0, { gameTick: 42 }));
      const targetRegistry = new FakeRegistry(registryCheckpoint(0));
      const coordinators = new Map<string, HandoverCoordinator>();
      const routePeer = peerFetch(coordinators);
      let completeCalls = 0;
      const fetcher: typeof fetch = async (input, init) => {
        if (new URL(String(input)).pathname === '/internal/handover/complete' && ++completeCalls === 1) {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }
        return routePeer(input, init);
      };
      const source = newCoordinator(sourceEndpoint, [targetEndpoint], store, sourceRegistry, {
        bootstrapActive: true, fetch: fetcher,
      });
      const target = newCoordinator(targetEndpoint, [sourceEndpoint], store, targetRegistry, {
        standby: true, fetch: fetcher,
      });
      coordinators.set(sourceEndpoint.url, source);
      coordinators.set(targetEndpoint.url, target);
      await source.initialize();

      expect(await signedCall(target, 'begin', job, NOW, 'retry-complete-0001'))
        .toMatchObject({ status: 202, body: { status: 'accepted' } });
      await vi.waitFor(() => expect(target.accepting).toBe(true));
      expect(completeCalls).toBeGreaterThanOrEqual(2);
      expect(source.health.state).toBe('drained');
      expect(sourceRegistry.retired).toBe(1);
      expect(targetRegistry.resumed).toBe(1);
    } finally {
      random.mockRestore();
    }
  });

  it('keeps two same-logical-id A-to-C and B-to-D jobs isolated by source partition and generation', async () => {
    const store = new MemoryHandoverStore(() => NOW);
    const a = endpoint(0, 'a', 'ga', 'https://a.example', 'partition-a');
    const b = endpoint(1, 'b', 'gb', 'https://b.example', 'partition-b');
    const c = endpoint(0, 'c', 'gc', 'https://c.example', 'partition-a');
    const d = endpoint(1, 'd', 'gd', 'https://d.example', 'partition-b');
    const registries = [new FakeRegistry(registryCheckpoint(0, { id: 'A', tick: 21 })),
      new FakeRegistry(registryCheckpoint(1, { id: 'B', tick: 42 })),
      new FakeRegistry(registryCheckpoint(0)), new FakeRegistry(registryCheckpoint(1))];
    const coordinators = new Map<string, HandoverCoordinator>();
    const fetcher = peerFetch(coordinators);
    const sources = [newCoordinator(a, [c], store, registries[0], { bootstrapActive: true, fetch: fetcher }),
      newCoordinator(b, [d], store, registries[1], { bootstrapActive: true, fetch: fetcher })];
    const targets = [newCoordinator(c, [a], store, registries[2], { standby: true, fetch: fetcher }),
      newCoordinator(d, [b], store, registries[3], { standby: true, fetch: fetcher })];
    coordinators.set(a.url, sources[0]);
    coordinators.set(b.url, sources[1]);
    coordinators.set(c.url, targets[0]);
    coordinators.set(d.url, targets[1]);
    await Promise.all(sources.map((source) => source.initialize()));
    const jobs = [
      { handoffId: 'same-logical-id', source: a, target: c },
      { handoffId: 'same-logical-id', source: b, target: d },
    ] satisfies HandoverJob[];
    await Promise.all(targets.map((target, index) => signedCall(target, 'begin', jobs[index], NOW, `begin-nonce-${index}00001`)));
    await vi.waitFor(() => expect(targets.every((target) => target.accepting)).toBe(true));
    expect((registries[2].restored as RoomRegistryCheckpoint).rooms.map((room) =>
      (room as RoomCheckpoint & { testData: unknown }).testData))
      .toEqual([{ id: 'A', tick: 21 }]);
    expect((registries[3].restored as RoomRegistryCheckpoint).rooms.map((room) =>
      (room as RoomCheckpoint & { testData: unknown }).testData))
      .toEqual([{ id: 'B', tick: 42 }]);
    expect(sources.map((source) => source.health.state)).toEqual(['drained', 'drained']);
  });

  it('rejects missing signatures and wrong target generations without freezing rooms', async () => {
    const store = new MemoryHandoverStore(() => NOW);
    const a = endpoint(0, 'a', 'ga', 'https://a.example');
    const c = endpoint(0, 'c', 'gc', 'https://c.example');
    const registry = new FakeRegistry(registryCheckpoint(0, { id: 1 }));
    const target = newCoordinator(c, [a], store, registry, { standby: true });
    const job: HandoverJob = { handoffId: 'move', source: a, target: c };
    const wrongGeneration: HandoverJob = { ...job, target: { ...c, generation: 'stale-generation' } };
    expect(await signedCall(target, 'begin', wrongGeneration, NOW, 'wrong-nonce-000001'))
      .toMatchObject({ status: 409, body: { status: 'fenced' } });
    expect(registry.frozen).toBe(0);
    expect(target.health.state).toBe('standby');
    const missing = Readable.from([JSON.stringify(job)]) as unknown as IncomingMessage;
    missing.method = 'POST';
    missing.url = '/internal/handover/begin';
    missing.headers = { 'content-type': 'application/json' };
    let status = 0;
    const response = {
      setHeader: () => {}, writeHead: (code: number) => { status = code; }, end: () => {},
    } as unknown as ServerResponse;
    await target.handleManagement('begin', missing, response);
    expect(status).toBe(401);
    expect(registry.frozen).toBe(0);
  });

  it('freezes the first signed fresh target generation and rejects altered repeats', async () => {
    const store = new MemoryHandoverStore(() => NOW);
    const a = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const targetUrl = 'https://target.example';
    const registry = new FakeRegistry(registryCheckpoint(0, { tick: 19 }));
    const source = newCoordinator(a, [{ shard: 0, instance: 'target', partition: 'main', url: targetUrl }],
      store, registry, { bootstrapActive: true });
    await source.initialize();
    const target = endpoint(0, 'target', 'fresh-target-generation', targetUrl);
    const job: HandoverJob = { handoffId: 'authorized-move', source: a, target };
    expect(await signedCall(source, 'prepare', job, NOW, 'fresh-prepare-0001'))
      .toMatchObject({ status: 202, body: { status: 'accepted' } });
    await vi.waitFor(async () => expect((await store.read<{ phase: string; successor?: HandoverEndpoint }>(
      'handover:main:ABC:ownership', 'owner'))?.value).toMatchObject({
      phase: 'prepared', successor: { instance: 'target', generation: 'fresh-target-generation' },
    }));

    const changedGeneration: HandoverJob = {
      ...job, target: { ...target, generation: 'different-target-generation' },
    };
    expect(await signedCall(source, 'prepare', changedGeneration, NOW, 'fresh-prepare-0002'))
      .toMatchObject({ status: 409, body: { status: 'fenced' } });
    expect(await signedCall(source, 'release', changedGeneration, NOW, 'fresh-release-0001'))
      .toMatchObject({ status: 409, body: { status: 'fenced' } });
    expect(registry.frozen).toBe(1);
  });

  it('rejects a fresh target generation when the peer allowlist pins a different generation', async () => {
    const store = new MemoryHandoverStore(() => NOW);
    const a = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const targetUrl = 'https://target.example';
    const registry = new FakeRegistry(registryCheckpoint(0, { tick: 3 }));
    const source = newCoordinator(a, [{
      shard: 0, instance: 'target', partition: 'main', generation: 'known-generation', url: targetUrl,
    }], store, registry, { bootstrapActive: true });
    await source.initialize();
    const job: HandoverJob = {
      handoffId: 'pinned-move', source: a,
      target: endpoint(0, 'target', 'fresh-generation', targetUrl),
    };
    expect(await signedCall(source, 'prepare', job, NOW, 'pinned-prepare-0001'))
      .toMatchObject({ status: 409, body: { status: 'fenced' } });
    expect(registry.frozen).toBe(0);
  });

  it('rejects an abort without an authorized handover and keeps the source available', async () => {
    const store = new MemoryHandoverStore(() => NOW);
    const a = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const c = endpoint(0, 'target', 'generation-target', 'https://target.example');
    const registry = new FakeRegistry(registryCheckpoint(0, { tick: 12 }));
    const source = newCoordinator(a, [c], store, registry, { bootstrapActive: true });
    await source.initialize();
    const job: HandoverJob = { handoffId: 'cancel-me', source: a, target: c };
    expect(await signedCall(source, 'abort', job, NOW, 'abort-nonce-000001'))
      .toMatchObject({ status: 409, body: { status: 'fenced' } });
    expect(registry.frozen).toBe(0);
    expect(registry.maintenance).toBe(false);
    expect(registry.resumed).toBe(0);
    expect(source.accepting).toBe(true);
    expect((await store.read<{ phase: string }>('handover:main:ABC:ownership', 'owner'))?.value.phase)
      .toBe('active');
  });

  it('prevents a late prepare callback from claiming a target after cancellation', async () => {
    const store = new MemoryHandoverStore(() => NOW);
    const a = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const c = endpoint(0, 'target', 'generation-target', 'https://target.example');
    const sourceRegistry = new FakeRegistry(registryCheckpoint(0, { tick: 8 }));
    const targetRegistry = new FakeRegistry(registryCheckpoint(0));
    const peers = new Map<string, HandoverCoordinator>();
    const fetchPeer = peerFetch(peers);
    const source = newCoordinator(a, [c], store, sourceRegistry, { bootstrapActive: true, fetch: fetchPeer });
    const prepareReply = deferred<void>();
    const delayedTargetFetch: typeof fetch = async (input, init) => {
      const response = await fetchPeer(input, init);
      if (new URL(String(input)).pathname === '/internal/handover/prepare') await prepareReply.promise;
      return response;
    };
    const target = newCoordinator(c, [a], store, targetRegistry, {
      standby: true, fetch: delayedTargetFetch,
    });
    peers.set(a.url, source);
    peers.set(c.url, target);
    await source.initialize();
    const job: HandoverJob = { handoffId: 'cancel-late-prepare', source: a, target: c };
    expect(await signedCall(target, 'begin', job, NOW, 'cancel-begin-00001'))
      .toMatchObject({ status: 202, body: { status: 'accepted' } });
    await vi.waitFor(async () => expect((await store.read<{ phase: string }>(
      'handover:main:ABC:ownership', 'owner'))?.value.phase).toBe('prepared'));
    expect(await signedCall(target, 'abort', job, NOW, 'cancel-abort-0001'))
      .toMatchObject({ status: 200, body: { status: 'fenced' } });
    prepareReply.resolve();
    await vi.waitFor(() => expect(target.health.state).toBe('handoff'));
    const owner = await store.read<{ owner: Omit<HandoverEndpoint, 'url'>; phase: string }>(
      'handover:main:ABC:ownership', 'owner');
    expect(owner?.value).toEqual({
      owner: { shard: a.shard, instance: a.instance, partition: a.partition, generation: a.generation },
      phase: 'active', cancelledHandoffId: job.handoffId,
    });
    expect(owner?.value.owner).not.toHaveProperty('url');
    expect(source.accepting).toBe(true);
    expect(sourceRegistry.maintenance).toBe(false);
    expect(sourceRegistry.resumed).toBe(1);
    expect(targetRegistry.restored).toBeUndefined();
    expect(targetRegistry.resumed).toBe(0);
    expect(target.accepting).toBe(false);
  });

  it('does not resume the source when an abort arrives after the target claims ownership', async () => {
    const memory = new MemoryHandoverStore(() => NOW);
    const sourceEndpoint = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const targetEndpoint = endpoint(0, 'target', 'generation-target', 'https://target.example');
    const sourceRegistry = new FakeRegistry(registryCheckpoint(0, { tick: 23 }));
    const targetRegistry = new FakeRegistry(registryCheckpoint(0));
    const manifestReadStarted = deferred<void>();
    const failManifestRead = deferred<void>();
    const targetStore: HandoverStore = {
      read: async <T>(partition: string, id: string) => {
        if (partition === 'handover:0:main:claimed-abort' && id === 'manifest') {
          manifestReadStarted.resolve();
          await failManifestRead.promise;
          throw new Error('Injected post-claim checkpoint read failure.');
        }
        return memory.read<T>(partition, id);
      },
      create: <T>(record: HandoverRecord<T>) => memory.create(record),
      replace: <T>(record: HandoverRecord<T>, etag: string) => memory.replace(record, etag),
    };
    const peers = new Map<string, HandoverCoordinator>();
    const fetchPeer = peerFetch(peers);
    const source = newCoordinator(sourceEndpoint, [targetEndpoint], memory, sourceRegistry, {
      bootstrapActive: true, fetch: fetchPeer,
    });
    const target = newCoordinator(targetEndpoint, [sourceEndpoint], targetStore, targetRegistry, {
      standby: true, fetch: fetchPeer,
    });
    peers.set(sourceEndpoint.url, source);
    peers.set(targetEndpoint.url, target);
    await source.initialize();

    const job: HandoverJob = { handoffId: 'claimed-abort', source: sourceEndpoint, target: targetEndpoint };
    expect(await signedCall(target, 'begin', job, NOW, 'claimed-begin-0001'))
      .toMatchObject({ status: 202, body: { status: 'accepted' } });
    await manifestReadStarted.promise;
    const claimed = await memory.read<{ owner: Omit<HandoverEndpoint, 'url'>; phase: string }>(
      'handover:main:ABC:ownership', 'owner');
    expect(claimed?.value).toMatchObject({
      owner: { instance: targetEndpoint.instance, generation: targetEndpoint.generation },
      phase: 'restoring', handoffId: job.handoffId,
    });

    expect(await signedCall(source, 'abort', job, NOW, 'claimed-abort-0001'))
      .toMatchObject({ status: 200, body: { status: 'fenced' } });
    expect(sourceRegistry.resumed).toBe(0);
    expect(sourceRegistry.maintenance).toBe(true);
    expect(source.accepting).toBe(false);
    expect((await memory.read<{ owner: Omit<HandoverEndpoint, 'url'>; phase: string }>(
      'handover:main:ABC:ownership', 'owner'))?.value).toMatchObject({
      owner: { instance: targetEndpoint.instance }, phase: 'restoring', handoffId: job.handoffId,
    });

    failManifestRead.reject(new Error('Injected post-claim checkpoint read failure.'));
    await vi.waitFor(() => expect(target.health.state).toBe('handoff'));
    expect(targetRegistry.resumed).toBe(0);
    expect(targetRegistry.maintenance).toBe(true);
    expect((await memory.read<{ owner: Omit<HandoverEndpoint, 'url'>; phase: string }>(
      'handover:main:ABC:ownership', 'owner'))?.value).toMatchObject({
      owner: { instance: targetEndpoint.instance }, phase: 'fenced', handoffId: job.handoffId,
    });
  });

  it('resumes the source after a pre-claim manifest failure and never bootstraps ownership after restart', async () => {
    const memory = new MemoryHandoverStore(() => NOW);
    const store: HandoverStore = {
      read: <T>(partition: string, id: string) => memory.read<T>(partition, id),
      create: <T>(record: HandoverRecord<T>) => record.id === 'manifest'
        ? Promise.reject(new Error('injected manifest failure')) : memory.create(record),
      replace: <T>(record: HandoverRecord<T>, etag: string) => memory.replace(record, etag),
    };
    const a = endpoint(0, 'a', 'ga', 'https://a.example');
    const c = endpoint(0, 'c', 'gc', 'https://c.example');
    const registry = new FakeRegistry(registryCheckpoint(0, { checkpoint: 'source' }));
    const source = newCoordinator(a, [c], store, registry, { bootstrapActive: true });
    await source.initialize();
    const initialOwner = await memory.read('handover:main:ABC:ownership', 'owner');
    expect(initialOwner?.expiresAt).toBeUndefined();
    const job: HandoverJob = { handoffId: 'partial', source: a, target: c };
    expect(await signedCall(source, 'prepare', job, NOW, 'partial-nonce-0001'))
      .toMatchObject({ status: 202, body: { status: 'accepted' } });
    await vi.waitFor(() => expect(source.accepting).toBe(true));
    const recoveredOwner = await memory.read<{ owner: Omit<HandoverEndpoint, 'url'>; phase: string;
      handoffId?: string; successor?: unknown }>('handover:main:ABC:ownership', 'owner');
    expect(recoveredOwner?.value).toEqual({
      owner: { shard: a.shard, instance: a.instance, partition: a.partition, generation: a.generation },
      phase: 'active', cancelledHandoffId: job.handoffId,
    });
    expect(registry.maintenance).toBe(false);
    expect(registry.resumed).toBe(1);
    expect(registry.frozen).toBe(1);
    expect(await memory.read('handover:0:main:partial', 'manifest')).toBeNull();

    const restarted = newCoordinator(a, [c], memory, new FakeRegistry(registryCheckpoint(0)), { bootstrapActive: true });
    await restarted.initialize();
    expect(restarted.health.state).toBe('warming');
    expect(restarted.accepting).toBe(false);

    const emptyRegistry = new FakeRegistry(registryCheckpoint(0));
    const unbootstrapped = newCoordinator(c, [a], new MemoryHandoverStore(() => NOW), emptyRegistry);
    await unbootstrapped.initialize();
    expect(unbootstrapped.health.state).toBe('standby');
    expect(unbootstrapped.accepting).toBe(false);
  });

  it('keeps the source fenced when the recovery CAS acknowledgement is ambiguous', async () => {
    const memory = new MemoryHandoverStore(() => NOW);
    let manifestFailed = false;
    const store: HandoverStore = {
      read: <T>(partition: string, id: string) => memory.read<T>(partition, id),
      create: <T>(record: HandoverRecord<T>) => {
        if (record.id === 'manifest') {
          manifestFailed = true;
          return Promise.reject(new Error('Injected manifest failure.'));
        }
        return memory.create(record);
      },
      replace: async <T>(record: HandoverRecord<T>, etag: string) => {
        const value = record.value as { phase?: string; cancelledHandoffId?: string };
        if (manifestFailed && record.id === 'owner' && value.phase === 'active' &&
            value.cancelledHandoffId === 'ambiguous-recovery') {
          await memory.replace(record, etag);
          throw new Error('Injected lost owner-CAS acknowledgement.');
        }
        return memory.replace(record, etag);
      },
    };
    const a = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const c = endpoint(0, 'target', 'generation-target', 'https://target.example');
    const registry = new FakeRegistry(registryCheckpoint(0, { tick: 31 }));
    const source = newCoordinator(a, [c], store, registry, { bootstrapActive: true });
    await source.initialize();
    const job: HandoverJob = { handoffId: 'ambiguous-recovery', source: a, target: c };

    expect(await signedCall(source, 'prepare', job, NOW, 'ambiguous-prepare-01'))
      .toMatchObject({ status: 202, body: { status: 'accepted' } });
    await vi.waitFor(async () => expect((await memory.read<{ phase: string }>(
      'handover:main:ABC:ownership', 'owner'))?.value.phase).toBe('fenced'));
    const owner = await memory.read<{ owner: Omit<HandoverEndpoint, 'url'>; phase: string; handoffId?: string }>(
      'handover:main:ABC:ownership', 'owner');
    expect(owner?.value).toMatchObject({
      owner: { instance: a.instance, generation: a.generation },
      phase: 'fenced', handoffId: job.handoffId,
    });
    expect(source.accepting).toBe(false);
    expect(registry.maintenance).toBe(true);
    expect(registry.resumed).toBe(0);
  });

  it('keeps only the non-expiring ownership control marker beyond checkpoint TTL', async () => {
    let now = NOW;
    const store = new MemoryHandoverStore(() => now);
    const a = endpoint(0, 'a', 'ga', 'https://a.example');
    const c = endpoint(0, 'c', 'gc', 'https://c.example');
    const source = newCoordinator(a, [c], store, new FakeRegistry(registryCheckpoint(0)), {
      bootstrapActive: true, now: () => now,
    });
    await source.initialize();
    now += 60 * 60 * 1000 + 1;

    const owner = await store.read<{ owner: HandoverEndpoint; phase: string }>(
      'handover:main:ABC:ownership', 'owner');
    expect(owner?.value).toEqual({
      owner: { shard: a.shard, instance: a.instance, partition: a.partition, generation: a.generation },
      phase: 'active',
    });
    expect(owner?.expiresAt).toBeUndefined();

    const restarted = newCoordinator(a, [c], store, new FakeRegistry(registryCheckpoint(0)), {
      bootstrapActive: true, now: () => now,
    });
    await restarted.initialize();
    expect(restarted.health.state).toBe('warming');
    expect(restarted.accepting).toBe(false);
  });

  it('rejects a corrupt checkpoint chunk and leaves the restored target paused', async () => {
    const memory = new MemoryHandoverStore(() => NOW);
    const sourceEndpoint = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const targetEndpoint = endpoint(0, 'target', 'generation-target', 'https://target.example');
    const sourceRegistry = new FakeRegistry(registryCheckpoint(0, { tick: 44 }));
    const targetRegistry = new FakeRegistry(registryCheckpoint(0));
    const corruptingStore: HandoverStore = {
      read: async <T>(partition: string, id: string) => {
        const record = await memory.read<T>(partition, id);
        if (!id.startsWith('room:') || !id.endsWith(':000') || !record) return record;
        const value = record.value as { data: string };
        return { ...record, value: { ...value, data: `${value.data.slice(0, -4)}AAAA` } as T };
      },
      create: <T>(record: HandoverRecord<T>) => memory.create(record),
      replace: <T>(record: HandoverRecord<T>, etag: string) => memory.replace(record, etag),
    };
    const peers = new Map<string, HandoverCoordinator>();
    const sourceWithPeers = newCoordinator(sourceEndpoint, [targetEndpoint], memory, sourceRegistry, {
      bootstrapActive: true, fetch: peerFetch(peers),
    });
    const targetWithPeers = newCoordinator(targetEndpoint, [sourceEndpoint], corruptingStore, targetRegistry, {
      standby: true, fetch: peerFetch(peers),
    });
    peers.set(sourceEndpoint.url, sourceWithPeers);
    peers.set(targetEndpoint.url, targetWithPeers);
    await sourceWithPeers.initialize();
    const job: HandoverJob = { handoffId: 'corrupt-chunk', source: sourceEndpoint, target: targetEndpoint };
    expect(await signedCall(targetWithPeers, 'begin', job, NOW, 'corrupt-nonce-0001'))
      .toMatchObject({ status: 202, body: { status: 'accepted' } });
    await vi.waitFor(() => expect(targetWithPeers.health.state).toBe('handoff'));
    expect(targetWithPeers.accepting).toBe(false);
    expect(targetRegistry.resumed).toBe(0);
    expect(targetRegistry.maintenance).toBe(true);
    expect(sourceRegistry.maintenance).toBe(true);
  });

  it('resumes the source after rejecting an oversized checkpoint without a committed manifest', async () => {
    const store = new MemoryHandoverStore(() => NOW);
    const a = endpoint(0, 'source', 'generation-source', 'https://source.example');
    const c = endpoint(0, 'target', 'generation-target', 'https://target.example');
    const registry = new FakeRegistry(registryCheckpoint(0, 'x'.repeat(HANDOVER_MAX_CHECKPOINT_BYTES + 1)));
    const source = newCoordinator(a, [c], store, registry, { bootstrapActive: true });
    await source.initialize();
    const job: HandoverJob = { handoffId: 'oversized', source: a, target: c };
    expect(await signedCall(source, 'prepare', job, NOW, 'oversized-nonce-01'))
      .toMatchObject({ status: 202, body: { status: 'accepted' } });
    await vi.waitFor(() => expect(source.accepting).toBe(true));
    expect((await store.read<{ phase: string; handoffId?: string; successor?: unknown;
      cancelledHandoffId?: string }>('handover:main:ABC:ownership', 'owner'))?.value)
      .toMatchObject({ phase: 'active', cancelledHandoffId: job.handoffId });
    expect(registry.maintenance).toBe(false);
    expect(registry.resumed).toBe(1);
    expect(await store.read('handover:0:main:oversized', 'manifest')).toBeNull();
  });

  it('waits for the entire asynchronous hosted-work promise, including after retry completion', async () => {
    const tracker = new PendingHandoverWork();
    const finished = deferred<void>();
    let settled = false;
    const work = finished.promise.then(() => { settled = true; });
    tracker.track(work);
    const drain = tracker.drain();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(tracker.size).toBe(1);
    finished.resolve();
    await drain;
    expect(settled).toBe(true);
    expect(tracker.size).toBe(0);
  });

  it('stops draining at its limit when tracked work never settles', async () => {
    const logs = captureLogs('warn');
    try {
      const tracker = new PendingHandoverWork();
      tracker.track(new Promise<never>(() => {}));
      await tracker.drain(20);
      expect(tracker.size).toBe(1);
      expect(logs.records).toEqual([expect.objectContaining({ event: 'handoverDrainAbandoned', pending: 1, limitMs: 20 })]);
    } finally {
      logs.restore();
    }
  });
});