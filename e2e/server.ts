import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { OAuth2Client, type GetTokenOptions } from 'google-auth-library';
import { SignJWT } from 'jose';
import { tournamentId } from '../packages/core/src/net/tournament';
import type { TournamentService } from '../packages/server/src/tournaments/TournamentService';
import type { RoomRegistry } from '../packages/server/src/rooms/RoomRegistry';

// Verifier-only shards carry no Google credentials at all, as in production.
const verifierOnly = !process.env.GOOGLE_CLIENT_ID && !process.env.GOOGLE_CLIENT_SECRET && !process.env.GOOGLE_REDIRECT_URI;
if (
  !process.env.NEONFALL_E2E_RUN_ID ||
  process.env.COSMOS_ENDPOINT ||
  (process.env.GOOGLE_CLIENT_SECRET !== 'neonfall-e2e-only' && !verifierOnly)
)
  throw new Error('The fake Google backend is for isolated E2E runs only.');

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
// Multi-shard suites pass one per-run key so every backend verifies the others' sessions.
const sharedSecret = process.env.NEONFALL_E2E_SESSION_SECRET;
if (sharedSecret !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(sharedSecret)) throw new Error('Invalid E2E session key.');
process.env.AUTH_SESSION_SECRET = sharedSecret ?? randomBytes(32).toString('base64url');
OAuth2Client.prototype.getToken = (async (options: string | GetTokenOptions) => {
  const code = typeof options === 'string' ? options : options.code;
  if (code.length > 2048) throw new Error('Oversized test authorization code.');
  const identity = JSON.parse(Buffer.from(code, 'base64url').toString('utf8')) as {
    subject: string;
    nonce: string;
  };
  if (!identity.subject || !identity.nonce) throw new Error('Invalid test authorization code.');
  const at = Math.floor(Date.now() / 1000);
  const idToken = await new SignJWT({
    nonce: identity.nonce,
    given_name: 'Private',
    family_name: 'Profile',
    name: 'Private Google Profile Name',
    email: 'private-google-profile@example.test',
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'e2e-test' })
    .setIssuer('https://accounts.google.com')
    .setAudience(process.env.GOOGLE_CLIENT_ID!)
    .setSubject(identity.subject)
    .setIssuedAt(at)
    .setExpirationTime(at + 3600)
    .sign(pair.privateKey);
  return { tokens: { id_token: idToken } };
}) as OAuth2Client['getToken'];
OAuth2Client.prototype.getFederatedSignonCertsAsync = async () => ({
  certs: { 'e2e-test': pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() },
  format: 'PEM' as Awaited<ReturnType<OAuth2Client['getFederatedSignonCertsAsync']>>['format'],
});

// Browser tests create short, out-of-schedule tournaments; production never installs this hook.
(globalThis as { __neonfallE2ETournaments?: unknown }).__neonfallE2ETournaments = (service: TournamentService, registry: RoomRegistry) =>
  (request: IncomingMessage, response: ServerResponse): boolean => {
    if (request.url === '/__e2e/tournaments/crash' && request.method === 'POST') {
      crashRooms(service, registry, request, response);
      return true;
    }
    if (request.url !== '/__e2e/tournaments' || request.method !== 'POST') return false;
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      try {
        const options = JSON.parse(body) as { date: string; startsInMs: number; gameTicks?: number; betweenGamesMs?: number };
        if (!/^2\d{3}-\d{2}-\d{2}$/.test(options.date)) throw new Error('Invalid test tournament date.');
        const now = Date.now();
        const startsAt = now + options.startsInMs;
        const id = tournamentId(options.date, 'est');
        service.addTestTournament({ id, date: options.date, slot: 'est', startsAt, registrationOpensAt: now - 1_000 }, {
          ...(options.gameTicks ? { gameTicks: options.gameTicks } : {}),
          ...(options.betweenGamesMs ? { betweenGamesMs: options.betweenGamesMs } : {}),
          lingerMs: 30_000,
        });
        response.writeHead(201, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ id, startsAt }));
      } catch {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end('{"error":"bad request"}');
      }
    });
    return true;
  };

/**
 * Drops a tournament's open match rooms and their sockets without a goodbye, as a host crash would. The
 * service then finds each room gone and reopens it under a new code, keeping the series score.
 */
function crashRooms(service: TournamentService, registry: RoomRegistry, request: IncomingMessage, response: ServerResponse): void {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    void (async () => {
      const { id } = JSON.parse(body) as { id: string };
      const view = await service.view(id);
      const codes = (view?.matches ?? []).flatMap((match) => match.roomCode ? [match.roomCode] : []);
      for (const code of codes) {
        registry.get(code)?.retireAfterHandoff();
        registry.delete(code);
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ codes }));
    })().catch(() => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end('{"error":"bad request"}');
    });
  });
}

// Party games wait less between games so browser cases finish quickly; production never sets this.
(globalThis as { __neonfallE2EPartyTimings?: unknown }).__neonfallE2EPartyTimings = {
  firstGameWaitMs: 8_000, nextGameWaitMs: 5_000, resultsMs: 3_000,
};

await import('../packages/server/src/main');
