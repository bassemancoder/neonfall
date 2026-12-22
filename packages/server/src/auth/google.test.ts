import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { parseSetCookie } from 'cookie';
import { OAuth2Client } from 'google-auth-library';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AuthenticationUnavailable,
  GAMER_TAG_CHOICE_MS,
  GamerTagRejected,
  GoogleIdentity,
  GoogleTransactions,
  type GoogleAccount,
  type GoogleProvider,
} from './google';
import { AccountSessions, AuthenticationRequired, googleOwnerId } from './session';
import { MemoryAccountDirectory } from '../accounts/AccountDirectory';

const options = {
  clientId: 'new-client.apps.googleusercontent.com',
  clientSecret: 'server-only-test-secret',
  redirectUri: 'http://localhost:4173/auth/google/callback.html',
};
const origin = 'http://localhost:4173';
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const certificates = {
  certs: { test: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() },
  format: 'PEM' as Awaited<ReturnType<OAuth2Client['getFederatedSignonCertsAsync']>>['format'],
};
const sessions = () =>
  new AccountSessions({
    secret: randomBytes(32).toString('base64url'),
    origin: 'http://localhost:8787',
  });
const header = (cookie: string) => {
  const parsed = parseSetCookie(cookie);
  return `${parsed.name}=${parsed.value}`;
};
const attempt = () => randomBytes(24).toString('base64url');
afterEach(() => vi.useRealTimers());

async function token(claims: Record<string, unknown> = {}) {
  const at = Math.floor(Date.now() / 1000);
  return new SignJWT({
    sub: 'google-subject',
    iss: 'https://accounts.google.com',
    aud: options.clientId,
    iat: at,
    exp: at + 3600,
    nonce: 'nonce',
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test' })
    .sign(pair.privateKey);
}

describe('direct Google verification', () => {
  it('rejects a token signed by an unknown key', async () => {
    const client = new OAuth2Client(options);
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    vi.spyOn(client, 'getToken').mockImplementation(async () => ({
      tokens: { id_token: await token() },
    }));
    vi.spyOn(client, 'getFederatedSignonCertsAsync').mockResolvedValue({
      ...certificates,
      certs: { test: other.publicKey.export({ type: 'spki', format: 'pem' }).toString() },
    });
    await expect(
      new GoogleIdentity(options, client).exchange('code', 'verifier', 'nonce'),
    ).rejects.toThrow(AuthenticationRequired);
  });

  it('uses only sign-in scopes, exact redirect and S256 PKCE without offline access', async () => {
    const prepared = await new GoogleIdentity(options).prepare('state', 'nonce');
    const url = new URL(prepared.url);
    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.searchParams.get('redirect_uri')).toBe(options.redirectUri);
    expect(url.searchParams.get('scope')).toBe('openid');
    expect(url.searchParams.get('access_type')).toBe('online');
    expect(url.searchParams.get('state')).toBe('state');
    expect(url.searchParams.get('nonce')).toBe('nonce');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(
      createHash('sha256').update(prepared.verifier).digest('base64url'),
    );
    expect(prepared.url).not.toContain(options.clientSecret);
  });

  it.each([{}, { iss: 'accounts.google.com' }, { given_name: 'Alex', family_name: 'Morgan', email: 'private@example.com' }])(
    'keeps only the verified subject, never a profile name: %j',
    async (claims) => {
      const client = new OAuth2Client(options);
      vi.spyOn(client, 'getToken').mockImplementation(async () => ({
        tokens: { id_token: await token(claims) },
      }));
      vi.spyOn(client, 'getFederatedSignonCertsAsync').mockResolvedValue(certificates);
      expect(await new GoogleIdentity(options, client).exchange('code', 'verifier', 'nonce')).toEqual({
        subject: 'google-subject',
      });
      expect(client.getToken).toHaveBeenCalledWith({ code: 'code', codeVerifier: 'verifier' });
    },
  );

  it.each([
    { aud: 'retired-client' },
    { iss: 'https://wrong.example' },
    { nonce: 'wrong' },
    { exp: 1 },
    { iat: 9_000_000_000 },
    { sub: '' },
    { azp: 'another-client' },
  ])('rejects invalid identity: %j', async (claims) => {
    const client = new OAuth2Client(options);
    vi.spyOn(client, 'getToken').mockImplementation(async () => ({
      tokens: { id_token: await token(claims) },
    }));
    vi.spyOn(client, 'getFederatedSignonCertsAsync').mockResolvedValue(certificates);
    await expect(
      new GoogleIdentity(options, client).exchange('code', 'verifier', 'nonce'),
    ).rejects.toThrow(AuthenticationRequired);
  });
});

describe('one-time login transactions', () => {
  function fixture() {
    let at = 1000;
    const provider: GoogleProvider = {
      prepare: vi.fn(async (state, nonce) => ({
        url: `https://accounts.google.com/?state=${state}&nonce=${nonce}`,
        verifier: 'verifier',
      })),
      exchange: vi.fn(async () => ({ subject: 'subject' })),
    };
    const directory = new MemoryAccountDirectory();
    const auth = new GoogleTransactions(provider, sessions(), directory, () => at);
    return {
      auth,
      provider,
      directory,
      advance: (ms: number) => {
        at += ms;
      },
      expire: () => {
        at += 300_001;
      },
    };
  }

  async function readyAttempt(auth: GoogleTransactions) {
    const marker = attempt();
    const started = await auth.start(marker, origin, undefined);
    const cookie = header(started.cookie);
    await auth.callback(new URL(started.authorizationUrl).searchParams.get('state')!, 'code', cookie);
    return { marker, cookie };
  }

  it('does not issue a session until the originating browser explicitly completes login', async () => {
    const { auth, directory } = fixture();
    await directory.claim(googleOwnerId('subject'), 'NeoFox');
    const marker = attempt();
    const started = await auth.start(marker, origin, undefined);
    const cookie = header(started.cookie);
    const state = new URL(started.authorizationUrl).searchParams.get('state')!;
    await expect(auth.complete(marker, origin, cookie)).rejects.toThrow(AuthenticationRequired);
    expect(await auth.callback(state, 'code', cookie)).toEqual({
      attemptId: marker,
      origin,
      ok: true,
    });
    await expect(auth.complete(marker, 'https://wrong.example', cookie)).rejects.toThrow(
      AuthenticationRequired,
    );
    const completed = await auth.complete(marker, origin, cookie);
    if (!('principal' in completed)) throw new Error('expected a session');
    expect(completed.principal.ownerId).toMatch(/^acct:/);
    expect(completed.principal.leaderboardName).toBe('NeoFox');
    await expect(auth.complete(marker, origin, cookie)).rejects.toThrow(AuthenticationRequired);
    await expect(auth.callback(state, 'code', cookie)).rejects.toThrow(AuthenticationRequired);
  });

  it('asks a new account for a gamer tag before issuing any session', async () => {
    const { auth, directory, advance } = fixture();
    const { marker, cookie } = await readyAttempt(auth);
    const completed = await auth.complete(marker, origin, cookie);
    expect(completed).toEqual({ needsGamerTag: true, flowCookie: expect.stringContaining(`Max-Age=${GAMER_TAG_CHOICE_MS / 1000}`) });
    await expect(auth.complete(marker, origin, cookie)).rejects.toThrow(AuthenticationRequired);
    await expect(auth.claimGamerTag(marker, origin, cookie, 'bad tag')).rejects.toMatchObject({ code: 'GAMER_TAG_INVALID' });
    await expect(auth.claimGamerTag(marker, origin, cookie, 'FuckYou')).rejects.toBeInstanceOf(GamerTagRejected);
    await directory.claim(googleOwnerId('someone-else'), 'NeoFox');
    await expect(auth.claimGamerTag(marker, origin, cookie, 'neofox')).rejects.toMatchObject({ code: 'GAMER_TAG_TAKEN' });
    advance(GAMER_TAG_CHOICE_MS - 1);
    const claimed = await auth.claimGamerTag(marker, origin, cookie, 'Pixel_Owl');
    expect(claimed.principal.leaderboardName).toBe('Pixel_Owl');
    expect(await directory.find(googleOwnerId('subject'))).toEqual({ gamerTag: 'Pixel_Owl', account: claimed.principal.account });
    await expect(auth.claimGamerTag(marker, origin, cookie, 'Pixel_Owl')).rejects.toThrow(AuthenticationRequired);
  });

  it.each(['cancelled', 'replaced', 'expired'] as const)('issues no session to an attempt %s while the directory answers', async (ending) => {
    const { auth, directory, advance } = fixture();
    const end = async (marker: string, cookie: string) => {
      if (ending === 'cancelled') auth.cancel(marker, origin, cookie);
      else if (ending === 'replaced') await auth.start(attempt(), origin, cookie);
      else advance(GAMER_TAG_CHOICE_MS);
    };
    const find = directory.find.bind(directory);
    let lookup = await readyAttempt(auth);
    vi.spyOn(directory, 'find').mockImplementationOnce(async (owner) => {
      await end(lookup.marker, lookup.cookie);
      return find(owner);
    });
    await expect(auth.complete(lookup.marker, origin, lookup.cookie)).rejects.toThrow(AuthenticationRequired);

    lookup = await readyAttempt(auth);
    await auth.complete(lookup.marker, origin, lookup.cookie);
    const claim = directory.claim.bind(directory);
    vi.spyOn(directory, 'claim').mockImplementationOnce(async (owner, tag) => {
      await end(lookup.marker, lookup.cookie);
      return claim(owner, tag);
    });
    await expect(auth.claimGamerTag(lookup.marker, origin, lookup.cookie, 'Pixel_Owl')).rejects.toThrow(AuthenticationRequired);
    // The claim itself landed; only the session was withheld.
    expect(await directory.find(googleOwnerId('subject'))).toMatchObject({ gamerTag: 'Pixel_Owl' });
  });

  it('ends an unfinished gamer tag choice after its window', async () => {
    const { auth, advance } = fixture();
    const { marker, cookie } = await readyAttempt(auth);
    await auth.complete(marker, origin, cookie);
    advance(GAMER_TAG_CHOICE_MS);
    await expect(auth.claimGamerTag(marker, origin, cookie, 'Pixel_Owl')).rejects.toThrow(AuthenticationRequired);
  });

  it('keeps the tag an account already claimed in another tab', async () => {
    const { auth, directory } = fixture();
    const { marker, cookie } = await readyAttempt(auth);
    await auth.complete(marker, origin, cookie);
    await directory.claim(googleOwnerId('subject'), 'FirstTab');
    const claimed = await auth.claimGamerTag(marker, origin, cookie, 'SecondTab');
    expect(claimed.principal.leaderboardName).toBe('FirstTab');
  });

  it('rejects wrong state, missing cookies, expired and superseded attempts', async () => {
    const { auth, expire } = fixture();
    const marker = attempt();
    const started = await auth.start(marker, origin, undefined);
    const cookie = header(started.cookie);
    const state = new URL(started.authorizationUrl).searchParams.get('state')!;
    await expect(auth.callback('wrong', 'code', cookie)).rejects.toThrow(AuthenticationRequired);
    await expect(auth.callback(state, 'code', undefined)).rejects.toThrow(AuthenticationRequired);
    await auth.start(attempt(), origin, cookie);
    await expect(auth.callback(state, 'code', cookie)).rejects.toThrow(AuthenticationRequired);
    const next = await auth.start(attempt(), origin, undefined);
    expire();
    await expect(
      auth.callback(
        new URL(next.authorizationUrl).searchParams.get('state')!,
        'code',
        header(next.cookie),
      ),
    ).rejects.toThrow(AuthenticationRequired);
  });

  it('ignores a verification completing after cancellation', async () => {
    const { auth, provider } = fixture();
    let release!: (identity: GoogleAccount) => void;
    vi.mocked(provider.exchange).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const marker = attempt();
    const started = await auth.start(marker, origin, undefined);
    const cookie = header(started.cookie);
    const callback = auth.callback(
      new URL(started.authorizationUrl).searchParams.get('state')!,
      'code',
      cookie,
    );
    auth.cancel(marker, origin, cookie);
    release({ subject: 'subject' });
    expect((await callback).ok).toBe(false);
    await expect(auth.complete(marker, origin, cookie)).rejects.toThrow(AuthenticationRequired);
  });

  it('never exchanges a denied authorization', async () => {
    const { auth, provider } = fixture();
    const started = await auth.start(attempt(), origin, undefined);
    expect(
      (
        await auth.callback(
          new URL(started.authorizationUrl).searchParams.get('state')!,
          null,
          header(started.cookie),
        )
      ).ok,
    ).toBe(false);
    expect(provider.exchange).not.toHaveBeenCalled();
  });

  it('bounds transaction memory and releases expired attempts', async () => {
    const { auth, expire } = fixture();
    for (let index = 0; index < 256; index++) await auth.start(attempt(), origin, undefined);
    await expect(auth.start(attempt(), origin, undefined)).rejects.toThrow(
      AuthenticationUnavailable,
    );
    expire();
    await expect(auth.start(attempt(), origin, undefined)).resolves.toHaveProperty(
      'authorizationUrl',
    );
  });

  it('caps token exchanges, including requests whose browser deadline elapsed', async () => {
    vi.useFakeTimers();
    const { auth, provider } = fixture();
    const release: ((identity: GoogleAccount) => void)[] = [];
    vi.mocked(provider.exchange).mockImplementation(
      () => new Promise((resolve) => release.push(resolve)),
    );
    const callbacks: Promise<unknown>[] = [];
    for (let index = 0; index < 8; index++) {
      const started = await auth.start(attempt(), origin, undefined);
      callbacks.push(
        auth.callback(
          new URL(started.authorizationUrl).searchParams.get('state')!,
          'code',
          header(started.cookie),
        ),
      );
    }
    const rejected = await auth.start(attempt(), origin, undefined);
    await expect(
      auth.callback(
        new URL(rejected.authorizationUrl).searchParams.get('state')!,
        'code',
        header(rejected.cookie),
      ),
    ).rejects.toThrow(AuthenticationUnavailable);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await Promise.all(callbacks)).toEqual(
      Array.from({ length: 8 }, () => expect.objectContaining({ ok: false })),
    );
    const later = await auth.start(attempt(), origin, undefined);
    await expect(
      auth.callback(
        new URL(later.authorizationUrl).searchParams.get('state')!,
        'code',
        header(later.cookie),
      ),
    ).rejects.toThrow(AuthenticationUnavailable);
    for (const finish of release) finish({ subject: 'subject' });
    await Promise.resolve();
    expect(provider.exchange).toHaveBeenCalledTimes(8);
  });
});
