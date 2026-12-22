import { randomBytes } from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';
import { configureE2ERun, reserveExtraPorts } from './scripts/e2e-runtime';

/**
 * Three real, independent backends (shards 0, 1 and 2) behind one browser app, standing in
 * for regional shards. Only the room-placement and cross-shard cases run here.
 */
const { webPort: PORT, serverPort: SERVER_PORT, outputDir } = await configureE2ERun();
const EXTRA_PORTS = await reserveExtraPorts('NEONFALL_E2E_SHARD_PORTS', 2, [PORT, SERVER_PORT]);
const SHARD_PORTS = [SERVER_PORT, ...EXTRA_PORTS];
process.env.NEONFALL_E2E_SESSION_SECRET ??= randomBytes(32).toString('base64url');

export default defineConfig({
  testDir: './e2e',
  testMatch: /shards\.spec\.ts/,
  outputDir,
  forbidOnly: !!process.env.CI,
  retries: 0,
  // Multi-page rooms rely on real heartbeats; one worker keeps idle tabs from starving.
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${PORT}`,
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
  webServer: [
    {
      command: `npm run dev -w @neonfall/web -- --mode e2e --port ${PORT} --strictPort`,
      env: { NEONFALL_E2E_SERVER_PORT: String(SERVER_PORT), NEONFALL_E2E_SHARD_PORTS: EXTRA_PORTS.join(','),
        VITE_AUTH_SERVER_URL: `http://localhost:${SERVER_PORT}`,
        GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', AUTH_SESSION_SECRET: '', GOOGLE_REDIRECT_URI: '', AUTH_COOKIE_DOMAIN: '' },
      url: `http://localhost:${PORT}`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    ...SHARD_PORTS.map((port, shard) => ({
      command: 'node --import tsx e2e/server.ts',
      env: {
        // Only shard 0 signs players in; the others just verify its sessions.
        GOOGLE_CLIENT_ID: shard === 0 ? 'neonfall-e2e.apps.googleusercontent.com' : '',
        GOOGLE_CLIENT_SECRET: shard === 0 ? 'neonfall-e2e-only' : '',
        GOOGLE_REDIRECT_URI: shard === 0 ? `http://localhost:${PORT}/auth/google/callback.html` : '',
        NEONFALL_E2E_SESSION_SECRET: process.env.NEONFALL_E2E_SESSION_SECRET!,
        AUTH_SESSION_SECRET: '', AUTH_SERVER_URL: `http://localhost:${port}`,
        AUTH_ALLOWED_ORIGINS: `http://localhost:${PORT}`, AUTH_COOKIE_DOMAIN: '',
        PORT: String(port),
        SHARD_ID: String(shard),
        ACCEPTING: 'true',
        ALLOWED_ORIGINS: '',
        TRUST_PROXY: 'azure',
        COSMOS_ENDPOINT: '',
        COUNTRY_DB: '',
        NEONFALL_VERSION: 'dev',
      },
      url: `http://localhost:${port}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
    })),
  ],
});
