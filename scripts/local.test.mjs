import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { describe, expect, it } from 'vitest';
import { localConfiguration, localShardMap, reserveLocalPort } from './local.mjs';

const values = () => ({
  GOOGLE_CLIENT_ID: 'new-google-client.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'server-only-fixture',
  AUTH_SESSION_SECRET: randomBytes(32).toString('base64url'),
});

describe('ordinary local launchers', () => {
  it('labels the launcher shard map as local', () => {
    expect(localShardMap('http://localhost:8787')).toEqual({
      shards: [{ id: 0, url: 'http://localhost:8787', region: 'local', accepting: true }],
    });
  });

  it('releases reserved ports even when a browser connects during the build', async () => {
    const reservation = await reserveLocalPort('web', 0);
    const port = reservation.address().port;
    const browser = createConnection({ host: '127.0.0.1', port });
    browser.on('error', () => {});
    try {
      await once(browser, 'connect');
      await new Promise((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error('An idle browser blocked startup.')), 1000);
        reservation.close((error) => {
          clearTimeout(deadline);
          if (error) reject(error);
          else resolve();
        });
      });
      expect(reservation.listening).toBe(false);
    } finally {
      browser.destroy();
      if (reservation.listening) await new Promise((resolve) => reservation.close(resolve));
    }
  });

  it('rejects an occupied port without taking over the existing server', async () => {
    const reservation = await reserveLocalPort('server', 0);
    try {
      const port = reservation.address().port;
      await expect(reserveLocalPort('server', port)).rejects.toThrow(`port ${port} is occupied`);
      expect(reservation.listening).toBe(true);
    } finally {
      await new Promise((resolve) => reservation.close(resolve));
    }
  });

  it('enables the same Google backend for dev and the built fast preview', () => {
    const input = values();
    const dev = localConfiguration(input);
    const fast = localConfiguration(input, true);
    expect(dev.webUrl).toBe('http://localhost:5173');
    expect(fast.webUrl).toBe('http://localhost:4173');
    for (const config of [dev, fast]) {
      expect(config.enabled).toBe(true);
      expect(config.publicAuthUrl).toBe('http://localhost:8787');
      expect(config.publicAuthUrl).not.toContain(input.GOOGLE_CLIENT_SECRET);
      expect(config.serverEnvironment.GOOGLE_REDIRECT_URI).toBe(
        `${config.webUrl}/auth/google/callback.html`,
      );
      expect(config.serverEnvironment.AUTH_ALLOWED_ORIGINS).toBe(config.webUrl);
      expect(config.serverEnvironment.COSMOS_ENDPOINT).toBe('');
      expect(config.serverEnvironment.AUTH_COOKIE_DOMAIN).toBe('');
    }
  });

  it('keeps a fresh checkout guest-only but fails clearly for partial Google settings', () => {
    const config = localConfiguration({}, true);
    expect(config.enabled).toBe(false);
    expect(config.publicAuthUrl).toBe('');
    expect(config.serverEnvironment.GOOGLE_CLIENT_SECRET).toBe('');
    expect(() => localConfiguration({ GOOGLE_CLIENT_ID: values().GOOGLE_CLIENT_ID })).toThrow(
      'together',
    );
    expect(() => localConfiguration({ ...values(), AUTH_SESSION_SECRET: 'short' })).toThrow(
      'Invalid',
    );
  });

  it('keeps production cookies and callbacks out of local previews', () => {
    expect(() =>
      localConfiguration({
        ...values(),
        GOOGLE_REDIRECT_URI: 'https://s0.neonfall.example.com/auth/google/callback',
      }),
    ).toThrow('localhost');
    // The retired backend callback no longer matches: Google returns to the web origin.
    expect(() =>
      localConfiguration({ ...values(), GOOGLE_REDIRECT_URI: 'http://localhost:8787/auth/google/callback' }),
    ).toThrow('localhost');
    expect(() =>
      localConfiguration({ ...values(), AUTH_COOKIE_DOMAIN: 'neonfall.example.com' }),
    ).toThrow('localhost');
    expect(() => localConfiguration({ ...values(), LOCAL_WEB_PORT: '8787' })).toThrow('distinct');
  });

  it('supports explicit alternate registered local ports without wildcard callbacks', () => {
    const config = localConfiguration(
      {
        ...values(),
        LOCAL_SERVER_PORT: '8819',
        LOCAL_WEB_PORT: '5179',
        GOOGLE_REDIRECT_URI: 'http://localhost:5179/auth/google/callback.html',
      },
      true,
    );
    expect(config.publicAuthUrl).toBe('http://localhost:8819');
    expect(config.serverEnvironment.AUTH_ALLOWED_ORIGINS).toBe('http://localhost:5179');
  });
});
