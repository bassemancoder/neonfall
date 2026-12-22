import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { PING_INTERVAL_MS, type ServerMessage } from '@neonfall/core/net';
import { RateLimiter } from '../rateLimit';
import { clientIp } from './clientIp';
import { Connection, HEARTBEAT_TIMEOUT_MS, type ConnectionDeps } from './Connection';
import { createSocketSender, decodeClientFrame, MAX_BUFFERED_BYTES } from './transport';
import { errorFields, log } from '../log';
import { traffic } from '../traffic';
import { measureBlocking } from '../blocking';

export const DEFAULT_SOCKET_LIMITS = {
  maxConnections: 256,
  maxConnectionsPerIp: 16,
  upgradeBurst: 20,
  upgradeRefillMs: 1000,
  joinTimeoutMs: 10_000,
  heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS,
  maxMessagesPerSecond: 300,
  maxBytesPerSecond: 128 * 1024,
  maxBufferedBytes: MAX_BUFFERED_BYTES,
};

export type SocketLimits = typeof DEFAULT_SOCKET_LIMITS;

const SOCKET_OPTIONS = {
  noServer: true, maxPayload: 8 * 1024, perMessageDeflate: false,
  autoPong: false, maxFragments: 128, maxBufferedChunks: 128,
};

/** Pages before binary frames send JSON text and can only read a text reply. */
const OUTDATED_CLIENT_ERROR = JSON.stringify({
  type: 'error', code: 'versionMismatch', message: 'This client uses an incompatible network version. Reload to update.',
} satisfies ServerMessage);

const ENVIRONMENT_KEYS: Record<keyof SocketLimits, string> = {
  maxConnections: 'WS_MAX_CONNECTIONS',
  maxConnectionsPerIp: 'WS_MAX_CONNECTIONS_PER_IP',
  upgradeBurst: 'WS_UPGRADE_BURST',
  upgradeRefillMs: 'WS_UPGRADE_REFILL_MS',
  joinTimeoutMs: 'WS_JOIN_TIMEOUT_MS',
  heartbeatTimeoutMs: 'WS_HEARTBEAT_TIMEOUT_MS',
  maxMessagesPerSecond: 'WS_MAX_MESSAGES_PER_SECOND',
  maxBytesPerSecond: 'WS_MAX_BYTES_PER_SECOND',
  maxBufferedBytes: 'WS_MAX_BUFFERED_BYTES',
};

export function socketLimitsFromEnvironment(environment: NodeJS.ProcessEnv): SocketLimits {
  const limits = { ...DEFAULT_SOCKET_LIMITS };
  for (const key of Object.keys(ENVIRONMENT_KEYS) as Array<keyof SocketLimits>) {
    const value = environment[ENVIRONMENT_KEYS[key]];
    if (value === undefined) continue;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`Invalid ${ENVIRONMENT_KEYS[key]}.`);
    limits[key] = parsed;
  }
  return limits;
}

export interface SocketServerOptions {
  allowedOrigins: readonly string[];
  trustProxy?: boolean;
  now: () => number;
  limits?: Partial<SocketLimits>;
  admission?: () => boolean;
  connection: (request: IncomingMessage, ip: string) => Omit<ConnectionDeps, 'now' | 'heartbeatTimeoutMs'>;
}

interface Client {
  connection: Connection;
  joinDeadline: number;
  resetAt: number;
  messages: number;
  bytes: number;
  drop: () => void;
}

export class SocketServer {
  private readonly server: Server;
  private readonly options: SocketServerOptions;
  private readonly limits: SocketLimits;
  private readonly sockets = new WebSocketServer(SOCKET_OPTIONS);
  private readonly clients = new Map<WebSocket, Client>();
  private readonly addresses = new Map<string, number>();
  private readonly attempts: RateLimiter;
  private readonly timer: ReturnType<typeof setInterval>;
  private count = 0;
  private disposed = false;

  constructor(server: Server, options: SocketServerOptions) {
    this.server = server;
    this.options = options;
    this.limits = { ...DEFAULT_SOCKET_LIMITS, ...options.limits };
    for (const [key, value] of Object.entries(this.limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid socket limit: ${key}.`);
    }
    this.attempts = new RateLimiter({
      capacity: this.limits.upgradeBurst, refillMs: this.limits.upgradeRefillMs, now: options.now,
    });
    server.on('upgrade', this.upgrade);
    server.once('close', this.dispose);
    this.timer = setInterval(() => this.sweep(), Math.min(PING_INTERVAL_MS, this.limits.joinTimeoutMs, this.limits.heartbeatTimeoutMs));
    this.timer.unref();
  }

  get size(): number {
    return this.count;
  }

  sweep(): void {
    this.attempts.sweep();
    const now = this.options.now();
    for (const [socket, client] of this.clients) {
      if (client.connection.joined) {
        if (!client.connection.heartbeat()) this.stop(socket, 'heartbeat');
      } else if (now >= client.joinDeadline) this.stop(socket, 'joinTimeout');
    }
  }

  dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.timer);
    this.server.off('upgrade', this.upgrade);
    this.server.off('close', this.dispose);
    for (const socket of this.clients.keys()) this.stop(socket, 'shutdown');
    this.sockets.close();
  };

  private stop(socket: WebSocket, reason?: string): void {
    if (reason && this.clients.has(socket)) traffic.add(`socket stopped ${reason}`);
    socket.terminate();
    this.clients.get(socket)?.drop();
  }

  private upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on('error', () => socket.destroy());
    const reject = (status: 403 | 429 | 503, cause: string) => {
      traffic.add(`socket rejected ${cause}`);
      if (status !== 429) log.info('socketRejected', { status, cause });
      const reason = { 403: 'Forbidden', 429: 'Too Many Requests', 503: 'Service Unavailable' }[status];
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\nRetry-After: 1\r\n\r\n`, () => socket.destroy());
    };
    if (this.disposed) return reject(503, 'disposed');
    if (this.options.admission && !this.options.admission()) return reject(503, 'notAccepting');
    const origin = request.headers.origin;
    if (this.options.allowedOrigins.length && (origin === undefined || !this.options.allowedOrigins.includes(origin))) {
      return reject(403, 'origin');
    }
    const ip = clientIp(request.headers['x-forwarded-for'], request.socket.remoteAddress, this.options.trustProxy);
    if (this.count >= this.limits.maxConnections) return reject(503, 'capacity');
    if ((this.addresses.get(ip) ?? 0) >= this.limits.maxConnectionsPerIp) return reject(429, 'perAddress');
    if (!this.attempts.take(ip)) return reject(429, 'upgradeRate');

    this.count++;
    this.addresses.set(ip, (this.addresses.get(ip) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.count--;
      const remaining = this.addresses.get(ip)! - 1;
      if (remaining === 0) this.addresses.delete(ip);
      else this.addresses.set(ip, remaining);
    };
    socket.once('close', release);
    try {
      this.sockets.handleUpgrade(request, socket, head, (accepted) => {
        const connection = new Connection({
          ...this.options.connection(request, ip), now: this.options.now,
          heartbeatTimeoutMs: this.limits.heartbeatTimeoutMs,
          closeSocket: () => this.stop(accepted),
        }, createSocketSender(accepted, this.limits.maxBufferedBytes));
        const now = this.options.now();
        const client: Client = {
          connection, joinDeadline: now + this.limits.joinTimeoutMs, resetAt: now + 1000, messages: 0, bytes: 0,
          drop: () => {
            if (!this.clients.delete(accepted)) return;
            release();
            connection.close();
          },
        };
        this.clients.set(accepted, client);
        traffic.add('socket accepted');
        const take = (raw: RawData): boolean => {
          if (!this.clients.has(accepted) || accepted.readyState !== WebSocket.OPEN) return false;
          const at = this.options.now();
          if (at >= client.resetAt) {
            client.resetAt = at + 1000;
            client.messages = 0;
            client.bytes = 0;
          }
          client.messages++;
          client.bytes += Array.isArray(raw) ? raw.reduce((total, chunk) => total + chunk.byteLength, 0) : raw.byteLength;
          if (client.messages > this.limits.maxMessagesPerSecond || client.bytes > this.limits.maxBytesPerSecond) {
            log.info('socketFlooded', { messages: client.messages, bytes: client.bytes });
            this.stop(accepted, 'flood');
            return false;
          }
          return true;
        };
        accepted.on('message', (raw: RawData, isBinary: boolean) => {
          if (!take(raw)) return;
          if (!isBinary) {
            traffic.add('socket textFrame');
            accepted.send(OUTDATED_CLIENT_ERROR, { binary: false });
            accepted.close();
            return;
          }
          let message: unknown;
          try {
            message = JSON.parse(decodeClientFrame(raw));
          } catch {
            traffic.add('socket badFrame');
            return;
          }
          try {
            measureBlocking('socketMessage', () => connection.handle(message));
          } catch (error) {
            log.error('socketHandlerFailed', errorFields(error));
          }
        });
        accepted.on('ping', (raw: Buffer) => {
          if (!take(raw)) return;
          if (accepted.bufferedAmount + raw.byteLength + 2 > this.limits.maxBufferedBytes) {
            this.stop(accepted, 'buffer');
            return;
          }
          accepted.pong(raw, false, (error) => { if (error) this.stop(accepted, 'pongError'); });
        });
        accepted.on('pong', take);
        accepted.once('close', client.drop);
        accepted.once('error', () => this.stop(accepted, 'error'));
      });
    } catch (error) {
      log.warn('socketUpgradeFailed', errorFields(error));
      release();
      socket.destroy();
    }
  };
}