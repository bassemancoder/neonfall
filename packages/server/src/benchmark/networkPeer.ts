import { randomInt, randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { validateServerMessage } from '@neonfall/contract/validators';
import { BotDirector } from '@neonfall/core/bot';
import type { MatchSnapshot } from '@neonfall/core/game';
import { decodeSnapshotCells, NETWORK_PROTOCOL_VERSION, type ClientMessage, type RoomState, type ServerMessage } from '@neonfall/core/net';
import { Samples } from '../performance';
import { SnapshotFollower } from '@neonfall/core/net/snapshotDelta';
import { decodeServerFrame, encodeClientFrame } from '../net/transport';
import type { NetworkOptions } from './networkOptions';

export class NetworkPeer {
  readonly socket: WebSocket;
  readonly gaps = new Samples();
  readonly tickRates = new Samples();
  readonly rtt = new Samples();
  readonly planning = new Samples();
  room: RoomState | null = null;
  snapshot: MatchSnapshot | null = null;
  playerId: string | null = null;
  joined = false;
  rounds = 0;
  snapshots = 0;
  inputs = 0;
  pieces = 0;
  lines = 0;
  bytesReceived = 0;
  bytesSent = 0;
  activeMs = 0;
  private bots: BotDirector | null = null;
  private readonly follower = new SnapshotFollower();
  private matchId: string | null = null;
  private closing = false;
  private fault: Error | null = null;
  private lastSnapshotAt = 0;
  private roundStartedAt = 0;
  private lastPieces = 0;
  private lastLines = 0;
  private rateStart: { at: number; tick: number } | null = null;
  private slowWindows = 0;
  private lastMessageAt = performance.now();
  private readonly listeners = new Set<() => void>();
  private readonly failRun: (error: Error) => void;
  private readonly options: NetworkOptions;

  constructor(options: NetworkOptions, code: string, fail: (error: Error) => void) {
    this.options = options;
    this.failRun = fail;
    this.socket = new WebSocket(options.target.replace(/^http/, 'ws'), {
      origin: options.origin, handshakeTimeout: 5_000, maxPayload: 256 * 1024,
      perMessageDeflate: false, followRedirects: false,
    });
    this.socket.on('open', () => {
      if (this.closing) return;
      this.send({ type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code,
        nickname: 'Anon-60003', clientId: randomUUID(), role: 'player', rotationMode: 'srs' });
    });
    this.socket.on('message', (raw, isBinary) => {
      if (this.closing || this.fault) return;
      try {
        if (!isBinary) throw new Error('Text frame');
        this.bytesReceived += Array.isArray(raw) ? raw.reduce((total, chunk) => total + chunk.byteLength, 0) : raw.byteLength;
        const value = decodeServerFrame(raw);
        if (!validateServerMessage(value)) throw new Error('Invalid server message');
        if (value.type === 'snapshot') {
          const boards = value.snapshot.boards.map((board) => {
            const count = board.dimensions.width * board.dimensions.height;
            if (count !== 400 || board.dimensions.width !== 10) throw new Error('Unexpected board geometry');
            const cells = decodeSnapshotCells(board.cells, board.dimensions);
            if (!cells) throw new Error('Invalid snapshot cell encoding');
            return { ...board, cells };
          });
          const snapshot = this.follower.full({ ...value.snapshot, boards });
          this.receive({ ...value, snapshot });
        } else if (value.type === 'snapshotDelta') {
          const snapshot = this.follower.delta(value.delta);
          if (snapshot) this.receive({ type: 'snapshot', snapshot, events: value.events });
        } else this.receive(value);
        this.lastMessageAt = performance.now();
        this.listeners.forEach((listener) => listener());
      } catch {
        this.fail(new Error('Invalid or unexpected server message'));
      }
    });
    this.socket.on('error', () => this.fail(new Error('WebSocket connection failed')));
    this.socket.on('unexpected-response', (request, response) => {
      this.fail(new Error(`WebSocket upgrade rejected (${response.statusCode ?? 0})`));
      response.resume();
      request.destroy();
    });
    this.socket.on('close', () => {
      if (!this.closing) this.fail(new Error('Unexpected WebSocket disconnect'));
      this.listeners.forEach((listener) => listener());
    });
  }

  private fail(error: Error): void {
    if (this.closing || this.fault) return;
    this.fault = error;
    this.failRun(error);
    this.listeners.forEach((listener) => listener());
  }

  private receive(message: ServerMessage): void {
    if (message.type === 'ping') { this.send({ type: 'pong', id: message.id }); return; }
    if (message.type === 'error') { this.fail(new Error(`Server rejected benchmark traffic (${message.code})`)); return; }
    if (message.type === 'joined') {
      if (message.protocolVersion !== NETWORK_PROTOCOL_VERSION || message.room.visibility !== 'private') throw new Error('Invalid admission');
      this.playerId = message.playerId;
      this.joined = true;
    }
    if (message.type === 'room' || message.type === 'joined') {
      this.room = message.room;
      if (message.room.maintenance || message.room.tournament || message.room.players.some((player) => player.bot || player.substituteBot)) {
        throw new Error('Unexpected room workload');
      }
      const ping = message.room.players.find((player) => player.id === this.playerId)?.ping;
      if (ping !== null && ping !== undefined) this.rtt.add(ping);
    }
    if (message.type === 'started') {
      if (!this.playerId || message.config.matchMode !== this.options.matchMode || message.config.gameMode !== 'marathon'
        || message.config.boards.length !== 2 || message.snapshotHz !== 20
        || message.leaderboardEligibility?.state !== 'unranked'
        || message.config.boards.some((board) => board.players.length !== 1 || board.powers || board.players.some((player) => player.bot))) {
        throw new Error('Unexpected started configuration');
      }
      this.bots = new BotDirector({ ...message.config, seed: randomInt(0x7fffffff), boards: message.config.boards.map((board) => ({
        ...board, players: board.players.map((player) => player.id === this.playerId
          ? { ...player, bot: { difficulty: 'hard' as const } } : player),
      })) });
      this.snapshot = null;
      this.matchId = message.config.matchId;
      this.rounds++;
      this.lastPieces = 0;
      this.lastLines = 0;
      this.lastSnapshotAt = 0;
      this.roundStartedAt = performance.now();
      this.rateStart = null;
      this.slowWindows = 0;
    }
    if (message.type !== 'snapshot') return;
    const snapshot = message.snapshot;
    if (!this.bots || snapshot.matchId !== this.matchId || snapshot.matchMode !== this.options.matchMode || snapshot.gameMode !== 'marathon') throw new Error('Unexpected snapshot');
    const previous = this.snapshot;
    if (previous && (snapshot.matchId !== previous.matchId || snapshot.tick < previous.tick)) throw new Error('Stale snapshot');
    const now = performance.now();
    if (previous && !previous.finished && snapshot.tick > previous.tick) {
      this.gaps.add(now - this.lastSnapshotAt);
      this.activeMs += now - this.lastSnapshotAt;
    }
    if (!this.rateStart) this.rateStart = { at: now, tick: snapshot.tick };
    if (now - this.rateStart.at >= 5_000 && !snapshot.finished) {
      const rate = (snapshot.tick - this.rateStart.tick) * 1_000 / (now - this.rateStart.at);
      this.tickRates.add(rate);
      this.slowWindows = rate < 58 ? this.slowWindows + 1 : 0;
      if (this.slowWindows >= 3) this.fail(new Error('Sustained simulation rate below 58 ticks/sec'));
      this.rateStart = { at: now, tick: snapshot.tick };
    }
    this.snapshot = snapshot;
    this.lastSnapshotAt = now;
    this.snapshots++;
    const board = snapshot.boards.find((entry) => entry.pilots.some((pilot) => pilot.playerId === this.playerId));
    if (!board) throw new Error('Missing owned board');
    this.pieces += Math.max(0, board.stats.piecesPlaced - this.lastPieces);
    this.lines += Math.max(0, board.stats.lines - this.lastLines);
    this.lastPieces = board.stats.piecesPlaced;
    this.lastLines = board.stats.lines;
    if (previous?.tick === snapshot.tick || snapshot.finished || this.fault) return;
    const planningStart = performance.now();
    const inputs = this.bots.observe(snapshot);
    this.planning.add(performance.now() - planningStart);
    for (const input of inputs) {
      if (input.playerId !== this.playerId || input.actions.length > 16) throw new Error('Unexpected planned input');
      this.inputs += input.actions.length;
      this.send({ type: 'input', matchId: snapshot.matchId, actions: [...input.actions] });
    }
  }

  send(message: ClientMessage): void {
    if (this.closing || this.fault) return;
    if (this.socket.readyState !== WebSocket.OPEN || this.socket.bufferedAmount > 16 * 1024) {
      this.fail(new Error('Client socket unavailable or backpressured'));
      return;
    }
    const payload = encodeClientFrame(message);
    this.bytesSent += payload.byteLength;
    this.socket.send(payload);
  }

  checkProgress(): void {
    const now = performance.now();
    if (now - this.lastMessageAt > 3_000) this.fail(new Error('No server messages for three seconds'));
    if (this.bots && !this.snapshot?.finished && now - (this.lastSnapshotAt || this.roundStartedAt) > 2_000) {
      this.fail(new Error('No gameplay snapshots for two seconds'));
    }
  }

  waitFor(predicate: () => boolean, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Room acknowledgement timed out')), 5_000);
      const finish = (error?: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', changed);
        this.listeners.delete(changed);
        if (error) reject(error); else resolve();
      };
      const changed = () => {
        if (signal.aborted) finish(signal.reason);
        else if (this.fault) finish(this.fault);
        else if (predicate()) finish();
      };
      this.listeners.add(changed);
      signal.addEventListener('abort', changed, { once: true });
      changed();
    });
  }

  async close(): Promise<boolean> {
    this.closing = true;
    this.bots = null;
    if (this.socket.readyState === WebSocket.CLOSED) return false;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.socket.terminate(); resolve(false); }, 2_000);
      this.socket.once('close', () => { clearTimeout(timer); resolve(true); });
      if (this.socket.readyState === WebSocket.OPEN) {
        this.socket.send(encodeClientFrame({ type: 'leave' } satisfies ClientMessage));
        this.socket.close();
      } else this.socket.terminate();
    });
  }

  report() {
    const rates = this.tickRates.snapshot();
    return { rounds: this.rounds, snapshots: this.snapshots, inputs: this.inputs, pieces: this.pieces, lines: this.lines,
      activeSeconds: this.activeMs / 1_000, bytesReceived: this.bytesReceived, bytesSent: this.bytesSent,
      snapshotGapMs: this.gaps.snapshot(), effectiveTickRate: { count: rates.count, p95: rates.p95Ms, p99: rates.p99Ms,
        average: rates.count ? rates.totalMs / rates.count : null }, serverMeasuredRttMs: this.rtt.snapshot(),
      clientPlanningMs: this.planning.snapshot() };
  }
}