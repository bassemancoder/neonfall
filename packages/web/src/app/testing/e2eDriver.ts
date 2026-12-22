import type { InputAction } from '@neonfall/core/engine/actions';
import type { MatchSnapshot } from '@neonfall/core/game';
import type { MatchWorkerMessage, WorkerToMain } from '@neonfall/core/host';
import type { E2EClockReply } from '../../worker/e2eClock';

interface WorkerPort {
  postMessage(message: unknown): void;
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

export interface E2ECheckpoint {
  sessionId: string;
  revision: number;
  tick: number;
}

export interface E2EInputMark {
  sessionId: string;
  sequence: number;
}

interface FrameGeometry {
  width: number;
  height: number;
  cssWidth: number;
  cssHeight: number;
  dpr: number;
  alpha: number;
}

interface FrameReceipt extends E2ECheckpoint, FrameGeometry {
  frame: number;
  layoutRevision: number;
}

interface DriverSession {
  id: string;
  worker: WorkerPort;
  listener: EventListener;
  configured: boolean;
  running: boolean;
  resumeRequested: boolean;
  checkpoint: E2ECheckpoint | null;
  frame: FrameReceipt | null;
  reply: Extract<E2EClockReply, { type: 'e2e:clockAdvanced' }> | null;
  inputSequence: number;
  inputs: Array<{ sequence: number; playerId: string; actions: readonly InputAction[] }>;
}

export class E2EDriver {
  private session: DriverSession | null = null;
  private readonly snapshots = new WeakMap<MatchSnapshot, E2ECheckpoint>();
  private readonly waiters = new Set<() => void>();
  private readonly events: Array<Record<string, unknown>> = [];
  private requestId = 0;
  private pendingAdvance: object | null = null;
  private frameNumber = 0;
  private layoutRevision = 0;
  private layoutKey = '';

  connect(worker: WorkerPort): void {
    if (this.session) this.disconnect(this.session.worker);
    const session: DriverSession = {
      id: crypto.randomUUID(), worker, listener: (event) => this.receive(session, (event as MessageEvent<WorkerToMain | E2EClockReply>).data),
      configured: false, running: false, resumeRequested: false, checkpoint: null,
      frame: null, reply: null, inputSequence: 0, inputs: [],
    };
    this.session = session;
    worker.addEventListener('message', session.listener);
    worker.postMessage({ type: 'e2e:configureClock', sessionId: session.id });
    this.record('connected');
    this.notify();
  }

  posted(worker: WorkerPort, message: MatchWorkerMessage): void {
    const session = this.session;
    if (!session || session.worker !== worker) return;
    if (message.type === 'dispose') { this.disconnect(worker); return; }
    if (message.type === 'resume') session.resumeRequested = true;
    if (message.type === 'pause') { session.resumeRequested = false; session.running = false; }
    if (message.type === 'input') {
      const input = { sequence: ++session.inputSequence, playerId: message.playerId, actions: [...message.actions] };
      session.inputs.push(input);
      if (session.inputs.length > 64) session.inputs.shift();
      this.record('input-posted', input);
    } else this.record(message.type);
    this.notify();
  }

  ready(): Promise<E2ECheckpoint> {
    return this.wait('worker readiness', () => {
      const session = this.session;
      return session?.configured && session.running && session.checkpoint ? session.checkpoint : undefined;
    }, 15000);
  }

  markInput(): E2EInputMark {
    if (!this.session) throw new Error('No E2E match session');
    return { sessionId: this.session.id, sequence: this.session.inputSequence };
  }

  input(mark: E2EInputMark, playerId: string, action: InputAction): Promise<boolean> {
    return this.wait('input delivery', () => {
      const session = this.requireSession(mark.sessionId);
      return session.inputs.some((input) => input.sequence > mark.sequence && input.playerId === playerId && input.actions.includes(action))
        ? true : undefined;
    });
  }

  advance(ticks: number): Promise<E2ECheckpoint> {
    const session = this.session;
    if (!session?.configured || !session.running) throw new Error('E2E clock is not ready');
    if (this.pendingAdvance) throw new Error('An E2E step is already pending');
    const attempt = {};
    this.pendingAdvance = attempt;
    const requestId = ++this.requestId;
    const completion = this.wait('simulation checkpoint', () => {
      const current = this.requireSession(session.id);
      if (current.reply?.requestId !== requestId) return undefined;
      if (current.reply.error) throw new Error(current.reply.error);
      if (!current.checkpoint) throw new Error('No snapshot for completed E2E step');
      return current.checkpoint;
    }).finally(() => { if (this.pendingAdvance === attempt) this.pendingAdvance = null; });
    this.record('advance-requested', { requestId, ticks });
    session.worker.postMessage({ type: 'e2e:advanceClock', sessionId: session.id, requestId, ticks });
    return completion;
  }

  painted(checkpoint: E2ECheckpoint, afterFrame = 0): Promise<FrameReceipt> {
    return this.wait('render checkpoint', () => {
      const session = this.requireSession(checkpoint.sessionId);
      if (session.checkpoint?.revision !== checkpoint.revision) throw new Error('E2E checkpoint was superseded');
      return session.frame?.revision === checkpoint.revision && session.frame.frame > afterFrame ? session.frame : undefined;
    });
  }

  rendered(snapshot: MatchSnapshot, geometry: FrameGeometry): void {
    const checkpoint = this.snapshots.get(snapshot);
    const session = this.session;
    if (!session || checkpoint?.sessionId !== session.id || checkpoint.revision !== session.checkpoint?.revision) return;
    const layoutKey = JSON.stringify([geometry.width, geometry.height, geometry.cssWidth, geometry.cssHeight, geometry.dpr]);
    if (layoutKey !== this.layoutKey) { this.layoutKey = layoutKey; this.layoutRevision++; }
    const previous = session.frame;
    session.frame = { ...checkpoint, ...geometry, frame: ++this.frameNumber, layoutRevision: this.layoutRevision };
    if (previous?.revision !== checkpoint.revision || previous.layoutRevision !== this.layoutRevision) {
      this.record('rendered', session.frame);
    }
    this.notify();
  }

  diagnostics(): Record<string, unknown> {
    return {
      sessionId: this.session?.id ?? null, configured: this.session?.configured ?? false,
      running: this.session?.running ?? false, checkpoint: this.session?.checkpoint ?? null,
      frame: this.session?.frame ?? null, inputSequence: this.session?.inputSequence ?? 0,
      events: this.events.map((event) => ({ ...event })),
    };
  }

  private receive(session: DriverSession, message: WorkerToMain | E2EClockReply): void {
    if (session !== this.session) return;
    if (message.type === 'e2e:clockReady' && message.sessionId === session.id) session.configured = true;
    if (message.type === 'e2e:clockAdvanced' && message.sessionId === session.id) {
      session.reply = message;
      this.record('advance-completed', { requestId: message.requestId, ticks: message.ticks, error: message.error });
    }
    if (message.type === 'paused') session.running = !message.paused && session.resumeRequested;
    if (message.type === 'snapshot') {
      session.checkpoint = { sessionId: session.id, revision: (session.checkpoint?.revision ?? 0) + 1, tick: message.snapshot.tick };
      this.snapshots.set(message.snapshot, session.checkpoint);
      if (message.snapshot.finished) session.running = false;
      this.record('snapshot', session.checkpoint);
    }
    this.notify();
  }

  private disconnect(worker: WorkerPort): void {
    const session = this.session;
    if (!session || session.worker !== worker) return;
    worker.removeEventListener('message', session.listener);
    this.record('disposed');
    this.session = null;
    this.notify();
  }

  private requireSession(id: string): DriverSession {
    if (this.session?.id !== id) throw new Error('E2E match session changed');
    return this.session;
  }

  private record(event: string, details: object = {}): void {
    this.events.push({ at: performance.now(), event, sessionId: this.session?.id ?? null, ...details });
    if (this.events.length > 128) this.events.shift();
  }

  private notify(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  private wait<Result>(description: string, read: () => Result | undefined, timeout = 5000): Promise<Result> {
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); this.waiters.delete(check); };
      const check = () => {
        try {
          const result = read();
          if (result === undefined) return;
          cleanup();
          resolve(result);
        } catch (error) { cleanup(); reject(error); }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for ${description}: ${JSON.stringify(this.diagnostics())}`));
      }, timeout);
      this.waiters.add(check);
      check();
    });
  }
}

declare global {
  interface Window {
    __neonfallE2E?: E2EDriver;
  }
}