import { createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import pRetry from 'p-retry';
import type { RoomResumeStatusRequest, RoomResumeStatusResponse } from '@neonfall/contract/types';
import { validateRoomResumeStatusRequest, validateRoomResumeStatusResponse } from '@neonfall/contract/validators';
import type { AccountAuth } from '../auth/http';
import type { AccountPrincipal } from '../auth/session';
import { isRoomCode, MAX_ROOMS_PER_SHARD, ROOM_CODE_ALPHABET, shardOf } from '@neonfall/core/net';
import type { RoomRegistry, RoomRegistryCheckpoint } from '../rooms/RoomRegistry';
import {
  HANDOVER_PROOF_WINDOW_MS, isHandoverJob, isHandoverPeer, isHandoverProof, signHandoverRequest,
  verifyHandoverRequest, type HandoverEndpoint, type HandoverJob, type HandoverPeer, type HandoverProof,
} from './protocol';
import { HandoverConflict, type HandoverRecord, type HandoverStore } from './store';
import { RateLimiter } from '../rateLimit';
import { ProcessLease, PROCESS_LEASE_POLL_MS } from './ProcessLease';
import { errorFields, log } from '../log';
import { measureBlocking } from '../blocking';

export type HandoverState = 'warming' | 'standby' | 'restoring' | 'ready' | 'handoff' | 'drained';
export type HandoverAction = 'begin' | 'prepare' | 'release' | 'complete' | 'abort';

export interface HandoverHealth {
  ready: boolean;
  state: HandoverState;
  instance: string;
  partition: string;
  generation: string;
  handoffId?: string;
  successor?: { instance: string; generation: string };
}

export type ResumeStatusRequest = RoomResumeStatusRequest;

export type HandoverRegistry = Pick<RoomRegistry,
  'maintenance' | 'freezeForHandoff' | 'restoreFromHandoff' | 'resumeAfterHandoff' | 'retireAfterHandoff' | 'resumeStatus'>;

export interface HandoverCoordinatorOptions {
  endpoint: Omit<HandoverEndpoint, 'url'>;
  roomNamespace: string;
  peers: readonly HandoverPeer[];
  key: Uint8Array;
  store: HandoverStore;
  registry: HandoverRegistry;
  now?: () => number;
  monotonicNow?: () => number;
  fetch?: typeof fetch;
  bootstrapActive?: boolean;
  standby?: boolean;
  /** Cold recovery: claim ownership once per distinct nonce, whatever the record says. */
  resetNonce?: string;
  legacyAccepting?: boolean;
  drainPendingWork?: () => Promise<void>;
  /** Returns a reason while live work that cannot move (a running tournament) forbids a handover. */
  busy?: () => string | null;
  /**
   * Ends the process after it loses its lease outside a completed handover. A fenced process can never
   * serve again, and /health stays up, so without this nothing restarts it; a fresh process reclaims.
   */
  exit?: () => void;
}

export const HANDOVER_TTL_MS = 60 * 60 * 1000;
export const HANDOVER_MAX_CHECKPOINT_BYTES = 16 * 1024 * 1024;
export const HANDOVER_CHUNK_BYTES = 128 * 1024;
export const HANDOVER_MAX_CHUNKS = MAX_ROOMS_PER_SHARD + HANDOVER_MAX_CHECKPOINT_BYTES / HANDOVER_CHUNK_BYTES;
export const HANDOVER_MAX_DOCUMENT_BYTES = 1_900_000;
export const HANDOVER_REQUEST_MAX_BYTES = 4096;
const HANDOVER_DRAIN_POLL_MS = 500;
const HANDOVER_MAX_DRAIN_POLLS = HANDOVER_TTL_MS / HANDOVER_DRAIN_POLL_MS;
/** Above the worst score verification (54 s budget, 6x wall factor) and below the deploy's 10-minute handover wait. */
export const HANDOVER_DRAIN_LIMIT_MS = 6 * 60_000;
const HANDOVER_COMPLETE_ATTEMPTS = 6;
const MAX_NONCES = 20_000;
const HANDOVER_MANAGEMENT_RATE = { capacity: 20, refillMs: 1000, maxKeys: 1000 } as const;
export const HANDOVER_PROOF_HEADERS = {
  issuedAt: 'x-neonfall-handover-time',
  nonce: 'x-neonfall-handover-nonce',
  signature: 'x-neonfall-handover-signature',
} as const;

interface OwnerValue {
  owner: Omit<HandoverEndpoint, 'url'>;
  phase: 'active' | 'freezing' | 'prepared' | 'successorReady' | 'fenced';
  handoffId?: string;
  successor?: Omit<HandoverEndpoint, 'url'>;
  cancelledHandoffId?: string;
  resetNonce?: string;
}

interface ManifestValue {
  version: 1;
  job: HandoverJob;
  capturedAt: number;
  expiresAt: number;
  bytes: number;
  sha256: string;
  registry: Pick<RoomRegistryCheckpoint, 'version' | 'shardId' | 'roomNamespace'>;
  rooms: Array<{ code: string; bytes: number; chunks: number; sha256: string }>;
  committed: true;
}

interface ChunkValue {
  roomCode: string;
  index: number;
  data: string;
  sha256: string;
  capturedAt: number;
  expiresAt: number;
}

interface ManagementReply {
  status: 'accepted' | 'prepared' | 'ready' | 'drained' | 'fenced';
}

type SelfIdentity = Omit<HandoverEndpoint, 'url'>;

/**
 * Coordinates planned shard transfer. It never serializes rooms itself: checkpoints
 * are opaque values returned by RoomRegistry.freezeForHandoff().
 */
export class HandoverCoordinator {
  private readonly identity: SelfIdentity;
  private readonly roomNamespace: string;
  private readonly peers: readonly HandoverPeer[];
  private readonly key: Uint8Array;
  private readonly store: HandoverStore;
  private readonly registry: HandoverRegistry;
  private readonly now: () => number;
  private readonly fetcher: typeof fetch;
  private readonly bootstrapActive: boolean;
  private readonly standby: boolean;
  private readonly resetNonce: string | undefined;
  private readonly legacyAccepting: boolean;
  private readonly drainPendingWork: () => Promise<void>;
  private readonly busy: () => string | null;
  private readonly exit: (() => void) | undefined;
  private disposed = false;
  private readonly nonces = new Map<string, number>();
  private readonly managementRequests: RateLimiter;
  private currentState: HandoverState;
  private handoffId = '';
  private activeJob: HandoverJob | undefined;
  private cancelledHandoffId: string | undefined;
  private completedHandoffId: string | undefined;
  private successor: OwnerValue['successor'];
  private ownerEtag: string | undefined;
  private task: Promise<void> | undefined;
  private preparing: Promise<void> | undefined;
  private completing: Promise<void> | undefined;
  private releasing: Promise<void> | undefined;
  private initializing: Promise<void> | undefined;
  private readonly processLease: ProcessLease;
  private processFenced = false;
  private leaseTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: HandoverCoordinatorOptions) {
    this.identity = {
      shard: options.endpoint.shard,
      instance: options.endpoint.instance,
      partition: options.endpoint.partition,
      generation: options.endpoint.generation,
    };
    this.roomNamespace = options.roomNamespace;
    this.peers = options.peers.map((peer) => ({ ...peer }));
    this.key = Buffer.from(options.key);
    this.store = options.store;
    this.registry = options.registry;
    this.now = options.now ?? Date.now;
    this.managementRequests = new RateLimiter({ ...HANDOVER_MANAGEMENT_RATE, now: this.now });
    this.fetcher = options.fetch ?? fetch;
    this.bootstrapActive = options.bootstrapActive ?? false;
    this.standby = options.standby ?? false;
    this.resetNonce = options.resetNonce;
    this.legacyAccepting = options.legacyAccepting ?? true;
    this.drainPendingWork = options.drainPendingWork ?? (async () => {});
    this.busy = options.busy ?? (() => null);
    this.exit = options.exit;
    this.currentState = this.standby ? 'standby' : 'warming';
    this.processLease = new ProcessLease(this.store, this.ownerPartition(), this.identity.instance,
      options.monotonicNow ?? (() => performance.now()));
    if (this.key.byteLength !== 32 || !validRoomNamespace(this.roomNamespace) || !validIdentity(this.identity) ||
        this.peers.length > 32 || this.peers.some((peer) => !isHandoverPeer(peer) ||
          peer.shard !== this.identity.shard || peer.partition !== this.identity.partition ||
          sameStableIdentity(peer, this.identity)) ||
        this.peers.some((peer, index) => this.peers.slice(0, index).some((other) => sameStableIdentity(peer, other)))) {
      throw new Error('Invalid handover key, topology identity, room namespace, or peer allowlist.');
    }
    if (!('maintenance' in this.registry) || typeof this.registry.freezeForHandoff !== 'function' ||
        typeof this.registry.restoreFromHandoff !== 'function' || typeof this.registry.resumeAfterHandoff !== 'function' ||
        typeof this.registry.retireAfterHandoff !== 'function' || typeof this.registry.resumeStatus !== 'function') {
      throw new Error('Configured handover requires the RoomRegistry checkpoint API.');
    }
  }

  private get state(): HandoverState {
    return this.currentState;
  }

  private set state(next: HandoverState) {
    if (next === this.currentState) return;
    log.info('handoverState', { from: this.currentState, to: next, ...(this.handoffId ? { handoffId: this.handoffId } : {}) });
    this.currentState = next;
  }

  get health(): HandoverHealth {
    const runtimeAllowed = this.runtimeAllowed;
    return {
      ready: runtimeAllowed && this.legacyAccepting && this.state === 'ready' && this.ownerEtag !== undefined,
      state: this.state,
      instance: this.identity.instance,
      partition: this.identity.partition,
      generation: this.identity.generation,
      ...(this.handoffId ? { handoffId: this.handoffId } : {}),
      ...(this.successor ? { successor: { instance: this.successor.instance, generation: this.successor.generation } } : {}),
    };
  }

  get accepting(): boolean {
    return this.runtimeAllowed && this.legacyAccepting && this.state === 'ready' && this.ownerEtag !== undefined &&
      !this.registry.maintenance;
  }

  get runtimeAllowed(): boolean {
    const valid = this.processLease.valid;
    if (this.processLease.lost && !this.processFenced) {
      log.error('handoverLeaseLost', { state: this.state });
      this.processFenced = true;
      this.ownerEtag = undefined;
      if (this.state !== 'drained') {
        this.state = 'warming';
        this.registry.retireAfterHandoff();
        if (this.exit && !this.disposed) {
          log.error('processExitAfterLeaseLoss', {});
          this.exit();
        }
      }
    }
    return valid && !this.processFenced;
  }

  startMaintenance(): void {
    if (this.leaseTimer || this.processFenced) return;
    const maintain = () => {
      void this.runtimeAllowed;
      void this.initialize().catch((error: unknown) => log.warn('handoverMaintenanceFailed', errorFields(error)));
    };
    maintain();
    this.leaseTimer = setInterval(maintain, PROCESS_LEASE_POLL_MS);
    this.leaseTimer.unref();
  }

  dispose(): void {
    this.disposed = true;
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    this.leaseTimer = undefined;
    this.processLease.stop();
    void this.runtimeAllowed;
  }

  /**
   * For SIGTERM, as when Container Apps scales to zero or replaces a revision: fences this process and
   * releases its lease, so the next process of this instance claims at once instead of after
   * PROCESS_LEASE_WAIT_MS. Never ends the process itself; the caller exits afterwards.
   */
  async shutdown(): Promise<void> {
    this.disposed = true;
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    this.leaseTimer = undefined;
    try {
      await this.processLease.release();
    } finally {
      void this.runtimeAllowed;
    }
  }

  /** Existing installs with no handover configuration never construct this class. */
  initialize(): Promise<void> {
    if (this.initializing) return this.initializing;
    this.initializing = this.initializeOnce().finally(() => { this.initializing = undefined; });
    return this.initializing;
  }

  private async initializeOnce(): Promise<void> {
    if (this.processFenced || this.state === 'drained') return;
    if (this.ownerEtag || this.activeJob) {
      await this.processLease.maintain();
      void this.runtimeAllowed;
      return;
    }
    const partition = this.ownerPartition();
    let current = await this.store.read<OwnerValue>(partition, 'owner');
    const claims = (record: HandoverRecord<OwnerValue> | null) => this.resetPending(record) || (record
      ? record.value.phase === 'active' && sameStableIdentity(record.value.owner, this.identity)
      : !this.standby && this.bootstrapActive);
    if (!claims(current)) {
      // A record naming the sibling makes this process the next handover target.
      if (!current || !sameStableIdentity(current.value.owner, this.identity)) {
        if (this.state === 'warming') this.state = 'standby';
        await this.processLease.maintain();
      }
      return;
    }
    if (!await this.processLease.maintain(current === null || this.resetPending(current)) || !this.runtimeAllowed) return;
    current = await this.store.read<OwnerValue>(partition, 'owner');
    if (!this.runtimeAllowed || !claims(current)) return;
    const reset = this.resetPending(current);
    if (current) {
      const value: OwnerValue = reset
        ? { owner: this.identity, phase: 'active', resetNonce: this.resetNonce! }
        : { ...current.value, owner: this.identity };
      const etag = await this.store.replace(this.record(partition, 'owner', value), requireEtag(current));
      if (!this.runtimeAllowed) return;
      this.ownerEtag = etag;
      this.cancelledHandoffId = reset ? undefined : current.value.cancelledHandoffId;
      this.completedHandoffId = reset ? undefined : current.value.handoffId;
      this.state = 'ready';
      return;
    }
    const owner: OwnerValue = {
      owner: this.identity, phase: 'active', ...(this.resetNonce ? { resetNonce: this.resetNonce } : {}),
    };
    try {
      const etag = await this.store.create(this.record(partition, 'owner', owner));
      if (!this.runtimeAllowed) return;
      this.ownerEtag = etag;
      this.handoffId = '';
      this.state = 'ready';
    } catch (error) {
      if (!(error instanceof HandoverConflict)) throw error;
      this.state = 'warming';
    }
  }

  private resetPending(record: HandoverRecord<OwnerValue> | null): boolean {
    return this.resetNonce !== undefined && record?.value.resetNonce !== this.resetNonce;
  }

  canCreateRooms(legacyAccepting: boolean): boolean {
    return legacyAccepting && this.accepting;
  }

  resumeAvailability(): 'ready' | 'restoring' | 'unavailable' {
    if (this.accepting) return 'ready';
    if (this.state === 'handoff' || this.state === 'restoring' || this.state === 'warming' ||
        (this.state === 'ready' && this.handoffId !== '')) return 'restoring';
    return 'unavailable';
  }

  async handleManagement(
    action: HandoverAction,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    const caller = request.socket?.remoteAddress ?? 'unknown';
    this.managementRequests.sweep();
    if (!this.managementRequests.take(caller)) {
      response.setHeader('Retry-After', String(Math.ceil(this.managementRequests.retryAfterMs(caller) / 1000)));
      return sendJson(response, 429, { status: 'fenced' } satisfies ManagementReply);
    }
    const body = await readSignedBody(request);
    if (!body) return sendJson(response, 400, { status: 'fenced' } satisfies ManagementReply);
    const proof = proofFromHeaders(request.headers);
    if (!proof || !this.authenticateManagement(action, body.text, proof)) {
      log.warn('handoverManagementUnauthorized', { action });
      return sendJson(response, 401, { status: 'fenced' } satisfies ManagementReply);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(body.text); } catch { return sendJson(response, 400, { status: 'fenced' } satisfies ManagementReply); }
    if (!isHandoverJob(parsed)) return sendJson(response, 400, { status: 'fenced' } satisfies ManagementReply);
    try {
      const reply = await this.dispatch(action, parsed);
      log.info('handoverManagement', { action, handoffId: parsed.handoffId, status: reply.status });
      sendJson(response, ['begin', 'prepare', 'release'].includes(action) ? 202 : 200, reply);
    } catch (error) {
      log.warn('handoverManagementRejected', { action, handoffId: parsed.handoffId, state: this.state, ...errorFields(error) });
      sendJson(response, 409, { status: 'fenced' } satisfies ManagementReply);
    }
  }

  async resumeStatus(
    proof: ResumeStatusRequest,
    request: IncomingMessage,
    auth?: AccountAuth,
  ): Promise<RoomResumeStatusResponse> {
    if (!isValidResumeStatusRequest(proof)) return validatedResumeStatusResponse({ status: 'unavailable' });
    let principal: AccountPrincipal | undefined;
    if (proof.accountSessionId !== undefined) {
      if (!auth) return validatedResumeStatusResponse({ status: 'unavailable' });
      try {
        principal = await auth.verifyRequest(request);
        if (principal.sessionId !== proof.accountSessionId) return validatedResumeStatusResponse({ status: 'unavailable' });
      } catch {
        return validatedResumeStatusResponse({ status: 'unavailable' });
      }
    }
    if (this.state === 'drained' && this.successor) {
      return validatedResumeStatusResponse({
        status: 'restoring', instance: this.successor.instance, generation: this.successor.generation,
      });
    }
    if (!this.accepting) {
      return this.state === 'handoff' && this.successor
        ? validatedResumeStatusResponse({
          status: 'restoring', instance: this.successor.instance, generation: this.successor.generation,
        })
        : validatedResumeStatusResponse({ status: this.resumeAvailability() });
    }
    try {
      const found = this.registry.resumeStatus(proof, principal);
      return found
        ? validatedResumeStatusResponse({ status: 'ready', instance: this.identity.instance, generation: this.identity.generation })
        : validatedResumeStatusResponse({ status: 'unavailable' });
    } catch {
      return validatedResumeStatusResponse({ status: 'unavailable' });
    }
  }

  private async dispatch(action: HandoverAction, job: HandoverJob): Promise<ManagementReply> {
    void this.runtimeAllowed;
    if (this.processFenced) throw new Error('Process ownership was lost.');
    if (action === 'begin') {
      this.assertSelf(job.target);
      this.assertPeer(job.source);
      if (this.activeJob) {
        this.assertBoundJob(job);
        if (this.state !== 'restoring' && this.state !== 'ready') throw new Error('Target handoff is no longer active.');
        return { status: 'accepted' };
      }
      if (!this.legacyAccepting || this.state !== 'standby' || this.task) throw new Error('Target is not standby.');
      if (!await this.processLease.maintain() || !this.runtimeAllowed || this.activeJob || this.state !== 'standby') {
        throw new Error('Target process ownership is unavailable.');
      }
      this.activeJob = freezeJob(job);
      this.handoffId = job.handoffId;
      this.cancelledHandoffId = undefined;
      this.state = 'restoring';
      this.task = this.runTarget(job).finally(() => { this.task = undefined; });
      void this.task.catch((error: unknown) => this.failed('target', job.handoffId, error));
      return { status: 'accepted' };
    }
    if (action === 'prepare') {
      this.assertSelf(job.source);
      this.assertPeer(job.target);
      if (!this.activeJob || !sameJob(this.activeJob, job)) {
        if (this.state !== 'ready' || !this.accepting) throw new Error('Source is not available for a new handoff.');
        const busy = this.busy();
        if (busy) throw new Error(busy);
        this.activeJob = freezeJob(job);
      } else this.assertBoundJob(job);
      if ((this.state !== 'ready' && this.state !== 'handoff') ||
          (this.state === 'handoff' && this.handoffId !== job.handoffId) ||
          (this.state === 'ready' && !this.accepting) ||
          this.cancelledHandoffId === job.handoffId) throw new Error('Source is not available for this handoff.');
      if (!this.preparing) {
        this.preparing = this.prepareSource(job).finally(() => { this.preparing = undefined; });
        void this.preparing.catch((error: unknown) => this.failed('prepare', job.handoffId, error));
      }
      return { status: 'accepted' };
    }
    if (action === 'release') {
      this.assertSelf(job.source);
      this.assertPeer(job.target);
      this.assertBoundJob(job);
      if (this.state !== 'handoff' || this.handoffId !== job.handoffId) throw new Error('Source is not prepared for this handoff.');
      if (!this.releasing) {
        void this.releaseSource(job).catch((error: unknown) => this.state === 'drained'
          ? log.warn('handoverReleaseRetryFailed', { handoffId: job.handoffId, ...errorFields(error) })
          : this.failed('release', job.handoffId, error));
      }
      return { status: 'accepted' };
    }
    if (action === 'complete') {
      this.assertSelf(job.target);
      this.assertPeer(job.source);
      this.assertBoundJob(job);
      await this.completeTarget(job);
      return { status: 'ready' };
    }
    this.assertSelf(this.endpointForRole(job));
    this.assertPeer(this.peerForRole(job));
    this.assertBoundJob(job);
    if (this.completedHandoffId === job.handoffId) throw new Error('Handover is already complete.');
    if (sameIdentity(job.source, this.identity)) {
      if (!await this.recoverSourceBeforeClaim(job)) await this.abortFenced(job);
    } else {
      await this.abortTarget(job);
    }
    return { status: 'fenced' };
  }

  private async prepareSource(job: HandoverJob): Promise<void> {
    if (this.state === 'handoff' && this.handoffId === job.handoffId) {
      if (await this.readManifest(job)) {
        this.assertCurrentHandoff(job);
        return;
      }
    }
    if (!this.accepting || !this.ownerEtag) throw new Error('Source is not active.');
    this.handoffId = job.handoffId;
    this.successor = job.target;
    this.state = 'handoff';
    const ownerPartition = this.ownerPartition();
    let frozen = false;
    let ownershipClaimed = false;
    try {
      const ownerRecord = await this.store.read<OwnerValue>(ownerPartition, 'owner');
      this.assertCurrentHandoff(job);
      if (!ownerRecord || ownerRecord.value.phase !== 'active' || !sameIdentity(ownerRecord.value.owner, this.identity)) {
        throw new Error('Source ownership is unavailable.');
      }
      this.ownerEtag = await this.store.replace(
        this.record(ownerPartition, 'owner', { owner: this.identity, phase: 'freezing', handoffId: job.handoffId, successor: job.target }),
        requireEtag(ownerRecord),
      );
      ownershipClaimed = true;
      this.assertCurrentHandoff(job);
      const checkpoint = measureBlocking('handoverFreeze', () => this.registry.freezeForHandoff());
      frozen = true;
      const capturedAt = this.now();
      await this.writeCheckpoint(job, checkpoint, capturedAt);
      log.info('handoverCheckpointWritten', { handoffId: job.handoffId, rooms: checkpoint.rooms.length });
      this.assertCurrentHandoff(job);
      const prepared = await this.store.read<OwnerValue>(ownerPartition, 'owner');
      this.assertCurrentHandoff(job);
      if (!prepared || prepared.value.phase !== 'freezing' || prepared.value.handoffId !== job.handoffId) throw new Error('Source claim changed.');
      this.ownerEtag = await this.store.replace(
        this.record(ownerPartition, 'owner', { ...prepared.value, phase: 'prepared' }), requireEtag(prepared),
      );
      this.assertCurrentHandoff(job);
    } catch (error) {
      if (frozen && ownershipClaimed && await this.recoverSourceBeforeClaim(job)) return;
      if (!frozen) {
        try { this.registry.freezeForHandoff(); } catch { /* The registry remains admission-fenced. */ }
      }
      await this.fenceOwner(ownerPartition, job.handoffId);
      throw error;
    }
  }

  private releaseSource(job: HandoverJob): Promise<void> {
    if (this.releasing) return this.releasing;
    this.releasing = this.releaseSourceOnce(job).finally(() => { this.releasing = undefined; });
    return this.releasing;
  }

  private async releaseSourceOnce(job: HandoverJob): Promise<void> {
    if (this.state === 'drained' && this.handoffId === job.handoffId) return;
    if (this.state !== 'handoff' || this.handoffId !== job.handoffId || !this.ownerEtag) throw new Error('Source is not prepared.');
    const ownerPartition = this.ownerPartition();
    const owner = await this.store.read<OwnerValue>(ownerPartition, 'owner');
    this.assertCurrentHandoff(job);
    if (!owner || owner.value.phase !== 'successorReady' || owner.value.handoffId !== job.handoffId ||
        !sameIdentity(owner.value.owner, job.target)) throw new Error('Successor has not acquired ownership.');
    await this.completePeerWithRetry(job);
    this.assertCurrentHandoff(job);
    await this.drainPendingWork();
    this.assertCurrentHandoff(job);
    this.registry.retireAfterHandoff();
    this.state = 'drained';
    this.completedHandoffId = job.handoffId;
    const current = await this.store.read<OwnerValue>(ownerPartition, 'owner');
    this.assertCurrentHandoff(job);
    if (!current || current.value.phase !== 'successorReady' || current.value.handoffId !== job.handoffId ||
        !sameIdentity(current.value.owner, job.target)) throw new Error('Successor claim changed.');
    await this.completePeerWithRetry(job);
  }

  private async completePeerWithRetry(job: HandoverJob): Promise<ManagementReply> {
    return pRetry(() => this.callPeer(job.target, 'complete', job), {
      retries: HANDOVER_COMPLETE_ATTEMPTS - 1,
      factor: 2,
      minTimeout: HANDOVER_DRAIN_POLL_MS,
      maxTimeout: 4_000,
      randomize: true,
      onFailedAttempt: () => { this.assertCurrentHandoff(job); },
    });
  }

  private async runTarget(job: HandoverJob): Promise<void> {
    let targetClaimed = false;
    try {
      const ownerPartition = this.ownerPartition();
      const sourceReply = await this.callPeer(job.source, 'prepare', job);
      this.assertCurrentHandoff(job);
      if (sourceReply.status !== 'accepted' && sourceReply.status !== 'prepared') throw new Error('Source did not accept preparation.');
      await this.waitForSourcePrepared(job);
      this.assertCurrentHandoff(job);
      const prepared = await this.store.read<OwnerValue>(ownerPartition, 'owner');
      this.assertCurrentHandoff(job);
      if (!prepared || prepared.value.phase !== 'prepared' || prepared.value.handoffId !== job.handoffId ||
          !sameIdentity(prepared.value.owner, job.source) || !sameIdentity(prepared.value.successor!, job.target)) {
        throw new Error('Source ownership was not prepared for this generation.');
      }
      this.ownerEtag = await this.store.replace(
        this.record(ownerPartition, 'owner', {
          owner: this.identity, phase: 'restoring', handoffId: job.handoffId, successor: job.source,
        }), requireEtag(prepared),
      );
      targetClaimed = true;
      this.assertCurrentHandoff(job);
      const checkpoint = await this.readCheckpoint(job);
      this.assertCurrentHandoff(job);
      this.registry.restoreFromHandoff(checkpoint);
      const targetOwner = await this.store.read<OwnerValue>(ownerPartition, 'owner');
      this.assertCurrentHandoff(job);
      if (!targetOwner || targetOwner.value.handoffId !== job.handoffId ||
          !sameIdentity(targetOwner.value.owner, this.identity)) throw new Error('Target claim changed.');
      this.ownerEtag = await this.store.replace(
        this.record(ownerPartition, 'owner', { ...targetOwner.value, phase: 'successorReady' }), requireEtag(targetOwner),
      );
      this.assertCurrentHandoff(job);
      if (!this.legacyAccepting) throw new Error('Target shard is not accepting handover.');
      this.state = 'ready';
      const released = await this.callPeer(job.source, 'release', job);
      this.assertCurrentHandoff(job);
      if (released.status !== 'accepted' && released.status !== 'drained') throw new Error('Source did not accept release.');
      await this.waitForSourceDrained(job);
      this.assertCurrentHandoff(job);
      await this.completeTarget(job);
    } catch (error) {
      if (!targetClaimed) {
        try { await this.callPeer(job.source, 'abort', job); } catch { /* Source remains fenced unless its CAS proves recovery safe. */ }
      }
      throw error;
    }
  }

  /** A failed background step fences this side; both the cause and a failed fence are logged. */
  private failed(step: 'target' | 'prepare' | 'release', handoffId: string, error: unknown): Promise<void> {
    log.error('handoverFailed', { step, handoffId, state: this.state, ...errorFields(error) });
    return this.fence(handoffId).catch((fenceError: unknown) =>
      log.error('handoverFenceFailed', { step, handoffId, ...errorFields(fenceError) }));
  }

  private async waitForSourcePrepared(job: HandoverJob): Promise<void> {
    const partition = this.ownerPartition();
    const deadline = this.now() + HANDOVER_TTL_MS;
    for (let poll = 0; poll < HANDOVER_MAX_DRAIN_POLLS; poll++) {
      if (this.now() >= deadline) throw new Error('Checkpoint preparation exceeded handover lifetime.');
      const current = await this.store.read<OwnerValue>(partition, 'owner');
      this.assertCurrentHandoff(job);
      if (!current || !sameIdentity(current.value.owner, job.source)) throw new Error('Source ownership changed during preparation.');
      if (current.value.cancelledHandoffId === job.handoffId) throw new Error('Source cancelled this handoff.');
      if (current.value.handoffId !== job.handoffId) {
        if (current.value.phase !== 'active') throw new Error('A different source handoff is in progress.');
      } else if (current.value.phase === 'prepared' && sameIdentity(current.value.successor!, job.target)) {
        return;
      } else if (current.value.phase !== 'active' && current.value.phase !== 'freezing') {
        throw new Error('Source preparation was fenced.');
      }
      await new Promise<void>((resolve) => setTimeout(resolve, HANDOVER_DRAIN_POLL_MS));
    }
    throw new Error('Checkpoint preparation exceeded handover lifetime.');
  }

  private async waitForSourceDrained(job: HandoverJob): Promise<void> {
    const source = this.peer(job.source);
    const deadline = this.now() + HANDOVER_TTL_MS;
    for (let poll = 0; poll < HANDOVER_MAX_DRAIN_POLLS; poll++) {
      if (this.now() >= deadline) throw new Error('Handover drain exceeded checkpoint lifetime.');
      this.assertCurrentHandoff(job);
      const response = await this.fetcher(`${source.url}/health`, { signal: AbortSignal.timeout(5000) });
      this.assertCurrentHandoff(job);
      if (!response.ok) throw new Error('Source health is unavailable.');
      const health: unknown = await response.json();
      this.assertCurrentHandoff(job);
      if (!isRecord(health) || health.handoffId !== job.handoffId ||
          health.instance !== job.source.instance || health.generation !== job.source.generation ||
          health.partition !== job.source.partition) throw new Error('Source handover identity changed.');
      if (health.state === 'drained') return;
      if (health.state !== 'handoff') throw new Error('Source left the handover state before draining.');
      await new Promise<void>((resolve) => setTimeout(resolve, HANDOVER_DRAIN_POLL_MS));
    }
    throw new Error('Handover drain exceeded checkpoint lifetime.');
  }

  private completeTarget(job: HandoverJob): Promise<void> {
    if (this.completing) return this.completing;
    this.completing = this.completeTargetOnce(job).finally(() => { this.completing = undefined; });
    return this.completing;
  }

  private async completeTargetOnce(job: HandoverJob): Promise<void> {
    if (this.completedHandoffId === job.handoffId) return;
    this.assertCurrentHandoff(job);
    if (!this.legacyAccepting || this.handoffId !== job.handoffId ||
        (this.state !== 'restoring' && this.state !== 'ready') || !this.ownerEtag) {
      throw new Error('Target is not restored.');
    }
    const source = this.peer(job.source);
    const status = await this.fetcher(`${source.url}/health`, { signal: AbortSignal.timeout(5000) });
    this.assertCurrentHandoff(job);
    if (!status.ok) throw new Error('Source health is unavailable.');
    const health: unknown = await status.json();
    this.assertCurrentHandoff(job);
    if (!isRecord(health) || health.handoffId !== job.handoffId || health.instance !== job.source.instance ||
      health.partition !== job.source.partition || health.generation !== job.source.generation) throw new Error('Source is not drained.');
    if (health.state === 'handoff') return;
    if (health.state !== 'drained') throw new Error('Source is not drained.');
    const partition = this.ownerPartition();
    const current = await this.store.read<OwnerValue>(partition, 'owner');
    this.assertCurrentHandoff(job);
    if (!current || current.value.handoffId !== job.handoffId || current.value.phase !== 'successorReady') {
      if (current?.value.phase === 'active' && sameIdentity(current.value.owner, this.identity)) return;
      throw new Error('Target claim is not ready.');
    }
    this.ownerEtag = await this.store.replace(
      this.record(partition, 'owner', { ...current.value, phase: 'active', owner: this.identity }), requireEtag(current),
    );
    this.assertCurrentHandoff(job);
    this.registry.resumeAfterHandoff();
    this.state = 'ready';
    this.completedHandoffId = job.handoffId;
  }

  private async abortFenced(job: HandoverJob): Promise<void> {
    if (this.handoffId && this.handoffId !== job.handoffId && this.state !== 'ready' && this.state !== 'standby') {
      throw new Error('Another handoff is active.');
    }
    this.cancelledHandoffId = job.handoffId;
    this.handoffId = job.handoffId;
    this.state = 'handoff';
    try { this.registry.freezeForHandoff(); } catch { /* Remain fenced if the registry cannot confirm freeze. */ }
    await this.fenceOwner(this.ownerPartition(), job.handoffId);
  }

  private async abortTarget(job: HandoverJob): Promise<void> {
    this.cancelledHandoffId = job.handoffId;
    this.handoffId = job.handoffId;
    this.state = 'handoff';
    try { this.registry.freezeForHandoff(); } catch { /* Remain fenced if the registry cannot confirm freeze. */ }
    try { await this.callPeer(job.source, 'abort', job); } catch { /* A failed peer abort must not resume either side. */ }
    await this.fenceOwner(this.ownerPartition(), job.handoffId);
  }

  private async recoverSourceBeforeClaim(job: HandoverJob): Promise<boolean> {
    if (!this.runtimeAllowed) return false;
    if (this.cancelledHandoffId === job.handoffId && this.state === 'ready' && this.accepting) return true;
    if (!this.activeJob || !sameJob(this.activeJob, job) ||
        this.state !== 'handoff' || this.handoffId !== job.handoffId) return false;

    this.cancelledHandoffId = job.handoffId;
    const partition = this.ownerPartition();
    let current: HandoverRecord<OwnerValue> | null;
    try { current = await this.store.read<OwnerValue>(partition, 'owner'); }
    catch { return false; }
    if (!this.runtimeAllowed || !current || !sameIdentity(current.value.owner, this.identity) || current.value.handoffId !== job.handoffId ||
        !current.value.successor || !sameIdentity(current.value.successor, job.target) ||
        !['freezing', 'prepared', 'fenced'].includes(current.value.phase)) return false;

    try {
      this.ownerEtag = await this.store.replace(this.record(partition, 'owner', {
        owner: this.identity, phase: 'active', cancelledHandoffId: job.handoffId,
      }), requireEtag(current));
    } catch { return false; }

    if (!this.runtimeAllowed) return false;
    this.state = 'ready';
    this.handoffId = '';
    this.successor = undefined;
    try {
      this.registry.resumeAfterHandoff();
      return true;
    } catch {
      this.state = 'handoff';
      this.handoffId = job.handoffId;
      this.successor = job.target;
      try { await this.fenceOwner(partition, job.handoffId); } catch { /* Keep the local owner unavailable. */ }
      return false;
    }
  }

  private async writeCheckpoint(job: HandoverJob, checkpoint: RoomRegistryCheckpoint, capturedAt: number): Promise<void> {
    if (!checkpoint || checkpoint.version !== 1 || checkpoint.shardId !== job.source.shard ||
        checkpoint.roomNamespace !== this.roomNamespace || checkpoint.rooms.length > MAX_ROOMS_PER_SHARD) {
      throw new Error('Registry checkpoint metadata is invalid.');
    }
    const serialized = JSON.stringify(checkpoint);
    if (serialized === undefined) throw new Error('Checkpoint is not serializable.');
    const bytes = Buffer.from(serialized);
    if (bytes.byteLength > HANDOVER_MAX_CHECKPOINT_BYTES) throw new Error('Checkpoint exceeds handover bound.');
    const roomCodes = new Set<string>();
    const rooms: Array<{ code: string; bytes: Buffer; chunks: number; sha256: string }> = [];
    let chunkCount = 0;
    for (const room of checkpoint.rooms) {
        if (!room || !isRoomCode(room.code) || shardOf(room.code) !== job.source.shard ||
          !this.roomNamespace.includes(room.code[1] as string) || roomCodes.has(room.code)) {
        throw new Error('Registry checkpoint has invalid room identity.');
      }
      roomCodes.add(room.code);
      const roomJson = JSON.stringify(room);
      if (roomJson === undefined) throw new Error('Room checkpoint is not serializable.');
      const roomBytes = Buffer.from(roomJson);
      const chunks = Math.max(1, Math.ceil(roomBytes.byteLength / HANDOVER_CHUNK_BYTES));
      chunkCount += chunks;
      if (chunkCount > HANDOVER_MAX_CHUNKS || roomBytes.byteLength > HANDOVER_MAX_CHECKPOINT_BYTES) {
        throw new Error('Checkpoint has too many room chunks.');
      }
      rooms.push({ code: room.code, bytes: roomBytes, chunks, sha256: sha256(roomBytes) });
    }
    const namespace = this.handoffPartition(job);
    let checkpointCapturedAt = capturedAt;
    let expiresAt = checkpointCapturedAt + HANDOVER_TTL_MS;
    const firstRoom = rooms[0];
    const firstChunkId = firstRoom ? roomChunkId(firstRoom.code, 0) : null;
    const previousFirst = firstChunkId ? await this.store.read<ChunkValue>(namespace, firstChunkId) : null;
    if (previousFirst) {
      if (previousFirst.value.roomCode !== firstRoom!.code || previousFirst.value.index !== 0 ||
          previousFirst.value.expiresAt !== previousFirst.expiresAt ||
          previousFirst.value.capturedAt + HANDOVER_TTL_MS !== previousFirst.value.expiresAt ||
          previousFirst.expiresAt === undefined || previousFirst.expiresAt <= this.now()) {
        throw new Error('Partial checkpoint expiry is invalid.');
      }
      checkpointCapturedAt = previousFirst.value.capturedAt;
      expiresAt = previousFirst.value.expiresAt;
    }
    const descriptors: ManifestValue['rooms'] = [];
    for (const room of rooms) {
      for (let index = 0; index < room.chunks; index++) {
        const chunkBytes = room.bytes.subarray(index * HANDOVER_CHUNK_BYTES, (index + 1) * HANDOVER_CHUNK_BYTES);
        const data = chunkBytes.toString('base64');
        const value: ChunkValue = {
          roomCode: room.code, index, data, sha256: sha256(chunkBytes), capturedAt: checkpointCapturedAt, expiresAt,
        };
        const record = this.record(namespace, roomChunkId(room.code, index), value, expiresAt);
        if (Buffer.byteLength(JSON.stringify(record)) > HANDOVER_MAX_DOCUMENT_BYTES) {
          throw new Error('Room checkpoint document exceeds Cosmos bound.');
        }
        try { await this.store.create(record); }
        catch (error) {
          if (!(error instanceof HandoverConflict)) throw error;
          const prior = await this.store.read<ChunkValue>(namespace, record.id);
          if (!prior || prior.value.roomCode !== room.code || prior.value.index !== index ||
              prior.value.data !== data || prior.value.sha256 !== value.sha256 ||
              prior.value.capturedAt !== checkpointCapturedAt || prior.value.expiresAt !== expiresAt ||
              prior.expiresAt !== expiresAt) throw error;
        }
      }
      descriptors.push({ code: room.code, bytes: room.bytes.byteLength, chunks: room.chunks, sha256: room.sha256 });
    }
    const manifest: ManifestValue = {
      version: 1, job, capturedAt: checkpointCapturedAt, expiresAt, bytes: bytes.byteLength, sha256: sha256(bytes),
      registry: { version: checkpoint.version, shardId: checkpoint.shardId, roomNamespace: checkpoint.roomNamespace },
      rooms: descriptors, committed: true,
    };
    const manifestRecord = this.record(namespace, 'manifest', manifest, expiresAt);
    if (Buffer.byteLength(JSON.stringify(manifestRecord)) > HANDOVER_MAX_DOCUMENT_BYTES) throw new Error('Handover manifest exceeds Cosmos bound.');
    try { await this.store.create(manifestRecord); }
    catch (error) {
      if (!(error instanceof HandoverConflict)) throw error;
      const prior = await this.store.read<ManifestValue>(namespace, 'manifest');
      if (!prior || JSON.stringify(prior.value) !== JSON.stringify(manifest)) throw error;
    }
  }

  private async readCheckpoint(job: HandoverJob): Promise<RoomRegistryCheckpoint> {
    const namespace = this.handoffPartition(job);
    const manifest = await this.store.read<ManifestValue>(namespace, 'manifest');
    if (!manifest || manifest.value.version !== 1 || !manifest.value.committed || manifest.value.expiresAt <= this.now() ||
        !sameJob(manifest.value.job, job) || manifest.value.capturedAt + HANDOVER_TTL_MS !== manifest.value.expiresAt ||
        !Number.isSafeInteger(manifest.value.bytes) || manifest.value.bytes < 0 ||
        manifest.value.bytes > HANDOVER_MAX_CHECKPOINT_BYTES || !Array.isArray(manifest.value.rooms) ||
        manifest.value.rooms.length > MAX_ROOMS_PER_SHARD || !isRecord(manifest.value.registry) ||
        manifest.value.registry.version !== 1 || manifest.value.registry.shardId !== job.source.shard ||
        manifest.value.registry.roomNamespace !== this.roomNamespace) {
      throw new Error('No valid committed checkpoint.');
    }
    const codes = new Set<string>();
    const rooms: unknown[] = [];
    let totalBytes = 0;
    let totalChunks = 0;
    for (const descriptor of manifest.value.rooms) {
      if (!isRecord(descriptor) || typeof descriptor.code !== 'string' || !isRoomCode(descriptor.code) ||
          shardOf(descriptor.code) !== job.source.shard || codes.has(descriptor.code) ||
          !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes <= 0 ||
          descriptor.bytes > HANDOVER_MAX_CHECKPOINT_BYTES || !Number.isSafeInteger(descriptor.chunks) ||
          descriptor.chunks !== Math.ceil(descriptor.bytes / HANDOVER_CHUNK_BYTES) ||
          descriptor.chunks <= 0 || typeof descriptor.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(descriptor.sha256)) {
        throw new Error('Room checkpoint manifest is invalid.');
      }
      codes.add(descriptor.code);
      totalBytes += descriptor.bytes;
      totalChunks += descriptor.chunks;
      if (totalBytes > HANDOVER_MAX_CHECKPOINT_BYTES || totalChunks > HANDOVER_MAX_CHUNKS) {
        throw new Error('Checkpoint exceeds handover bounds.');
      }
      const parts: Buffer[] = [];
      for (let index = 0; index < descriptor.chunks; index++) {
        const chunk = await this.store.read<ChunkValue>(namespace, roomChunkId(descriptor.code, index));
        if (!chunk || chunk.value.roomCode !== descriptor.code || chunk.value.index !== index ||
            typeof chunk.value.data !== 'string' || chunk.expiresAt !== manifest.value.expiresAt ||
            chunk.value.capturedAt !== manifest.value.capturedAt || chunk.value.expiresAt !== manifest.value.expiresAt ||
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(chunk.value.data)) {
          throw new Error('Room checkpoint chunk is missing or malformed.');
        }
        const decoded = Buffer.from(chunk.value.data, 'base64');
        if (decoded.byteLength > HANDOVER_CHUNK_BYTES || sha256(decoded) !== chunk.value.sha256) {
          throw new Error('Room checkpoint chunk hash mismatch.');
        }
        parts.push(decoded);
      }
      const roomBytes = Buffer.concat(parts);
      if (roomBytes.byteLength !== descriptor.bytes || sha256(roomBytes) !== descriptor.sha256) {
        throw new Error('Room checkpoint hash mismatch.');
      }
      let room: unknown;
      try { room = JSON.parse(roomBytes.toString('utf8')) as unknown; }
      catch { throw new Error('Room checkpoint is invalid JSON.'); }
      if (!isRecord(room) || room.code !== descriptor.code) throw new Error('Room checkpoint identity mismatch.');
      rooms.push(room);
    }
    const checkpoint: unknown = {
      ...manifest.value.registry,
      rooms,
    };
    const bytes = Buffer.from(JSON.stringify(checkpoint));
    if (bytes.byteLength !== manifest.value.bytes || sha256(bytes) !== manifest.value.sha256) {
      throw new Error('Checkpoint manifest hash mismatch.');
    }
    // RoomRegistry.restoreFromHandoff validates every decoded room and nested runtime before installation.
    return checkpoint as RoomRegistryCheckpoint;
  }

  private async readManifest(job: HandoverJob): Promise<boolean> {
    const manifest = await this.store.read<ManifestValue>(this.handoffPartition(job), 'manifest');
    return Boolean(manifest?.value.version === 1 && manifest.value.committed &&
      manifest.value.expiresAt > this.now() && sameJob(manifest.value.job, job));
  }

  private async fenceOwner(partition: string, handoffId: string): Promise<void> {
    if (!this.runtimeAllowed) return;
    const current = await this.store.read<OwnerValue>(partition, 'owner');
    if (!this.runtimeAllowed || !current || !sameIdentity(current.value.owner, this.identity) ||
        (current.value.handoffId !== handoffId && !(current.value.phase === 'active' &&
          this.state === 'handoff' && this.handoffId === handoffId))) return;
    if (current.value.phase === 'fenced') return;
    try {
      this.ownerEtag = await this.store.replace(
        this.record(partition, 'owner', { ...current.value, phase: 'fenced', handoffId }), requireEtag(current),
      );
    } catch (error) {
      if (!(error instanceof HandoverConflict)) throw error;
    }
  }

  private async fence(handoffId: string): Promise<void> {
    if (this.processFenced) return;
    if (this.completedHandoffId === handoffId) return;
    if (this.handoffId && this.handoffId !== handoffId) return;
    this.state = 'handoff';
    this.handoffId = handoffId;
    try { this.registry.freezeForHandoff(); } catch { /* Admission remains closed even if room state is partial. */ }
    await this.fenceOwner(this.ownerPartition(), handoffId);
  }

  private async callPeer(peer: HandoverEndpoint, action: HandoverAction, job: HandoverJob): Promise<ManagementReply> {
    const url = `${this.peer(peer).url}/internal/handover/${action}`;
    const body = JSON.stringify(job);
    const issuedAt = this.now();
    const nonce = randomBytes(18).toString('base64url');
    const signature = signHandoverRequest(this.key, 'POST', `/internal/handover/${action}`, issuedAt, nonce, body);
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: 'POST', signal: AbortSignal.timeout(5000),
        headers: {
          'content-type': 'application/json', [HANDOVER_PROOF_HEADERS.issuedAt]: String(issuedAt),
          [HANDOVER_PROOF_HEADERS.nonce]: nonce, [HANDOVER_PROOF_HEADERS.signature]: signature,
        },
        body,
      });
    } catch (error) {
      log.warn('handoverPeerCallFailed', { action, peer: peer.instance, handoffId: job.handoffId, ...errorFields(error) });
      throw error;
    }
    const text = await response.text();
    if (!response.ok || Buffer.byteLength(text) > 1024) {
      log.warn('handoverPeerCallFailed', { action, peer: peer.instance, handoffId: job.handoffId, status: response.status });
      throw new Error('Peer handover request failed.');
    }
    let reply: unknown;
    try { reply = JSON.parse(text); } catch { throw new Error('Peer handover reply is invalid.'); }
    if (!isRecord(reply) || !isManagementStatus(reply.status)) {
      throw new Error('Peer handover reply is invalid.');
    }
    return { status: reply.status };
  }

  private authenticateManagement(action: HandoverAction, body: string, proof: HandoverProof): boolean {
    const path = `/internal/handover/${action}`;
    if (!verifyHandoverRequest(this.key, 'POST', path, body, proof, this.now())) return false;
    // The proof window is inclusive, so keep each nonce through its final accepted millisecond.
    for (const [nonce, expiresAt] of this.nonces) if (expiresAt < this.now()) this.nonces.delete(nonce);
    if (this.nonces.has(proof.nonce) || this.nonces.size >= MAX_NONCES) return false;
    this.nonces.set(proof.nonce, proof.issuedAt + HANDOVER_PROOF_WINDOW_MS);
    return true;
  }

  private assertSelf(endpoint: HandoverEndpoint): void {
    if (!sameIdentity(endpoint, this.identity)) throw new Error('Job names a different local generation.');
  }

  private assertPeer(endpoint: HandoverEndpoint): void {
    this.peer(endpoint);
  }

  private assertCurrentHandoff(job: HandoverJob): void {
    if (!this.runtimeAllowed) throw new Error('Process ownership was lost.');
    if (this.handoffId !== job.handoffId || this.cancelledHandoffId === job.handoffId) {
      throw new Error('Handover was cancelled or superseded.');
    }
  }

  private peer(endpoint: HandoverEndpoint): HandoverPeer {
    const found = this.peers.find((peer) => sameStableIdentity(peer, endpoint) && peer.url === endpoint.url &&
      (peer.generation === undefined || peer.generation === endpoint.generation));
    if (!found) throw new Error('Handover peer is not allowlisted.');
    return found;
  }

  private assertBoundJob(job: HandoverJob): void {
    if (!this.activeJob || !sameJob(this.activeJob, job)) throw new Error('Handover job is not the authorized active job.');
  }

  private endpointForRole(job: HandoverJob): HandoverEndpoint {
    return sameIdentity(job.source, this.identity) ? job.source : job.target;
  }

  private peerForRole(job: HandoverJob): HandoverEndpoint {
    return sameIdentity(job.source, this.identity) ? job.target : job.source;
  }

  private ownerPartition(): string {
    return `handover:${this.identity.partition}:${this.roomNamespace}:ownership`;
  }

  private handoffPartition(job: HandoverJob): string {
    return `handover:${job.source.shard}:${job.source.partition}:${job.handoffId}`;
  }

  private record<T>(partition: string, id: string, value: T, expiresAt?: number): HandoverRecord<T> {
    const record: HandoverRecord<T> = { id, leaderboardId: partition, value };
    return expiresAt === undefined ? record : { ...record, expiresAt };
  }
}

export interface HandoverEnvironment {
  endpoint: Omit<HandoverEndpoint, 'url'>;
  roomNamespace: string;
  peers: HandoverPeer[];
  bootstrapActive: boolean;
  standby: boolean;
  resetNonce?: string;
}

/** Returns null only for the legacy, entirely-unconfigured startup path. */
export function handoverEnvironmentFrom(environment: NodeJS.ProcessEnv, version = 'dev'): HandoverEnvironment | null {
  const values = [environment.NEONFALL_INSTANCE,
    environment.NEONFALL_PARTITION, environment.NEONFALL_ROOM_NAMESPACE, environment.NEONFALL_HANDOVER_PEERS];
  if (values.every((value) => value === undefined)) return null;
  if (values.some((value) => value === undefined || value.length === 0)) throw new Error('Incomplete handover topology configuration.');
  const shard = Number(environment.SHARD_ID ?? 0);
  // Unique per boot: two instances running the same build still need distinct generations.
  const generation = environment.NEONFALL_GENERATION || `${version}.${randomBytes(4).toString('hex')}`;
  const endpoint = {
    shard, instance: environment.NEONFALL_INSTANCE!, generation,
    partition: environment.NEONFALL_PARTITION!,
  };
  if (!Number.isInteger(shard) || shard < 0 || shard > 31 || !validIdentity(endpoint) ||
      !validRoomNamespace(environment.NEONFALL_ROOM_NAMESPACE!)) throw new Error('Invalid handover topology identity.');
  let peers: unknown;
  try { peers = JSON.parse(environment.NEONFALL_HANDOVER_PEERS!); } catch { throw new Error('Invalid NEONFALL_HANDOVER_PEERS JSON.'); }
  if (!Array.isArray(peers) || peers.length > 32 || peers.some((peer) => !isHandoverPeer(peer)) ||
      peers.some((peer) => peer.shard !== endpoint.shard || peer.partition !== endpoint.partition ||
        sameStableIdentity(peer, endpoint)) ||
      peers.some((peer, index) => peers.slice(0, index).some((other) => sameStableIdentity(peer, other)))) {
    throw new Error('Invalid handover peer allowlist.');
  }
  const bootstrap = environment.NEONFALL_HANDOVER_BOOTSTRAP_ACTIVE;
  const standby = environment.NEONFALL_HANDOVER_STANDBY;
  if ((bootstrap !== undefined && bootstrap !== 'true' && bootstrap !== 'false') ||
      (standby !== undefined && standby !== 'true' && standby !== 'false') ||
      (bootstrap === 'true' && standby === 'true')) throw new Error('Invalid handover startup capability.');
  const resetNonce = environment.NEONFALL_HANDOVER_RESET || undefined;
  if (resetNonce !== undefined && !validNamespace(resetNonce)) throw new Error('Invalid NEONFALL_HANDOVER_RESET nonce.');
  return {
    endpoint, roomNamespace: environment.NEONFALL_ROOM_NAMESPACE!, peers: peers as HandoverPeer[],
    bootstrapActive: bootstrap === 'true', standby: standby === 'true', ...(resetNonce ? { resetNonce } : {}),
  };
}

export function handoverKeyFromSecret(secret: string): Buffer {
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret) || Buffer.from(secret, 'base64url').byteLength !== 32) {
    throw new Error('AUTH_SESSION_SECRET must be a 32-byte base64url key for handover.');
  }
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'base64url'), Buffer.alloc(0), 'neonfall-handover-v1', 32));
}

/**
 * Build the script proof. Send the exact UTF-8 JSON body with POST to `path`; put the
 * returned fields in HANDOVER_PROOF_HEADERS. Signature input is
 * `POST\n${path}\n${issuedAt}\n${nonce}\n${body}` and expires after 60 seconds.
 */
export function createHandoverProof(key: Uint8Array, path: string, body: string, issuedAt: number, nonce: string): HandoverProof {
  return { issuedAt, nonce, signature: signHandoverRequest(key, 'POST', path, issuedAt, nonce, body) };
}

async function readSignedBody(request: IncomingMessage): Promise<{ text: string } | null> {
  if (request.headers['content-type']?.toLowerCase() !== 'application/json' || request.headers['content-encoding']) return null;
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let length = 0;
    let done = false;
    const cleanup = () => {
      request.removeListener('data', onData);
      request.removeListener('end', onEnd);
      request.removeListener('error', onError);
      request.removeListener('aborted', onAborted);
    };
    const finish = (value: { text: string } | null) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      length += bytes.byteLength;
      if (length > HANDOVER_REQUEST_MAX_BYTES) {
        request.resume();
        finish(null);
      } else chunks.push(bytes);
    };
    const onEnd = () => finish({ text: Buffer.concat(chunks).toString('utf8') });
    const onError = () => finish(null);
    const onAborted = () => finish(null);
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
    request.on('aborted', onAborted);
  });
}

function proofFromHeaders(headers: IncomingMessage['headers']): HandoverProof | null {
  const issuedAt = Number(headers[HANDOVER_PROOF_HEADERS.issuedAt]);
  const proof = {
    issuedAt, nonce: headers[HANDOVER_PROOF_HEADERS.nonce], signature: headers[HANDOVER_PROOF_HEADERS.signature],
  };
  return isHandoverProof(proof) ? proof : null;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

export function isValidResumeStatusRequest(value: unknown): value is ResumeStatusRequest {
  if (!validateRoomResumeStatusRequest(value)) return false;
  return value.resumeToken.length >= 16 &&
    (value.resumeGeneration === undefined || Number.isSafeInteger(value.resumeGeneration)) &&
    (value.rejoin !== true || (value.resumeMatchId !== undefined && value.resumeGeneration !== undefined));
}

function validatedResumeStatusResponse(value: unknown): RoomResumeStatusResponse {
  if (!validateRoomResumeStatusResponse(value)) throw new Error('Invalid resume-status response.');
  return value;
}

function isManagementStatus(value: unknown): value is ManagementReply['status'] {
  return value === 'accepted' || value === 'prepared' || value === 'ready' || value === 'drained' || value === 'fenced';
}

function validIdentity(value: SelfIdentity): boolean {
  return Number.isInteger(value.shard) && value.shard >= 0 && value.shard <= 31 &&
    INSTANCE_PARTITION_ID.test(value.instance) && INSTANCE_PARTITION_ID.test(value.partition) &&
    validNamespace(value.generation);
}

const INSTANCE_PARTITION_ID = /^[a-z0-9-]{1,32}$/;

function validNamespace(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

function validRoomNamespace(value: string): boolean {
  return value.length > 0 && [...value].every((character, index) =>
    ROOM_CODE_ALPHABET.includes(character) && value.indexOf(character) === index);
}

function sameIdentity(a: Pick<HandoverEndpoint, 'shard' | 'instance' | 'partition' | 'generation'>,
  b: Pick<HandoverEndpoint, 'shard' | 'instance' | 'partition' | 'generation'>): boolean {
  return a.shard === b.shard && a.instance === b.instance && a.partition === b.partition && a.generation === b.generation;
}

function sameStableIdentity(a: Pick<HandoverPeer, 'shard' | 'instance' | 'partition'>,
  b: Pick<HandoverPeer, 'shard' | 'instance' | 'partition'>): boolean {
  return a.shard === b.shard && a.instance === b.instance && a.partition === b.partition;
}

function freezeJob(job: HandoverJob): HandoverJob {
  return Object.freeze({
    handoffId: job.handoffId,
    source: Object.freeze({ ...job.source }),
    target: Object.freeze({ ...job.target }),
  });
}

function sameJob(a: HandoverJob, b: HandoverJob): boolean {
  return a.handoffId === b.handoffId && sameIdentity(a.source, b.source) && a.source.url === b.source.url &&
    sameIdentity(a.target, b.target) && a.target.url === b.target.url;
}

function requireEtag(record: HandoverRecord): string {
  if (typeof record._etag !== 'string' || record._etag.length === 0) throw new Error('Missing handover ETag.');
  return record._etag;
}

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Tracks asynchronous score work until every bounded retry and final status callback settles. */
export class PendingHandoverWork {
  private readonly pending = new Set<Promise<unknown>>();

  track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work)).catch(() => {});
    return work;
  }

  /** Stops waiting after `limitMs`, so one never-settling request cannot hold a source in handoff. */
  async drain(limitMs = HANDOVER_DRAIN_LIMIT_MS): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<'expired'>((resolve) => { timer = setTimeout(() => resolve('expired'), limitMs); });
    try {
      while (this.pending.size > 0) {
        const settled = Promise.all(Array.from(this.pending, (work) => work.catch(() => undefined)));
        if (await Promise.race([settled, expired]) === 'expired') {
          log.warn('handoverDrainAbandoned', { pending: this.pending.size, limitMs });
          return;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  get size(): number {
    return this.pending.size;
  }
}

function roomChunkId(code: string, index: number): string {
  return `room:${code}:${String(index).padStart(3, '0')}`;
}