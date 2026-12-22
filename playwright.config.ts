import { defineConfig, devices } from '@playwright/test';
import { configureE2ERun } from './scripts/e2e-runtime';

const { webPort: PORT, serverPort: SERVER_PORT, outputDir } = await configureE2ERun();
const BACKEND_SPECS = /(auth|connectivity|controlAttribution|dailyChallenge|gamepad|leaderboard|online|party|rematches|tournament|version|watcherReview)\.spec\.ts/;
// Measured: 3 workers is the reliable ceiling for backend specs on an 8-physical-core machine.
// Higher counts starve multi-page online cases past the server's real 5s heartbeat.
const ONLINE_WORKERS = Number(process.env.NEONFALL_E2E_ONLINE_WORKERS ?? '3');
if (!Number.isInteger(ONLINE_WORKERS) || ONLINE_WORKERS < 1 || ONLINE_WORKERS > 8) {
  throw new Error('NEONFALL_E2E_ONLINE_WORKERS must be an integer from 1 to 8.');
}

export default defineConfig({
  testDir: './e2e',
  // Playwright clears this directory on startup; concurrent runs must not share it.
  outputDir,
  // Cases are independent, so a long spec file must not pin itself to one worker.
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 4,
  // Many cases drive several real pages through real countdowns and presence expiries, and the
  // shard scheduler runs a dozen browser workers beside their servers. Playwright's 30s default
  // fails on that contention rather than on a defect; the heaviest cases still opt into more.
  timeout: 60_000,
  // Assertions wait on a real 60Hz simulation delivered at 20Hz over a socket, so the 5s default
  // is an assertion deadline under the same contention. Failures still report within a test budget.
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${PORT}`,
    // The PWA caches aggressively; a stale worker would test yesterday's build.
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'desktop-online',
      testMatch: BACKEND_SPECS,
      // Tagged cases contend for genuinely global backend state: leaderboard ranks and store
      // budgets, the public room list, spectator capacity and Daily descriptors. They run in their
      // own single-worker lane rather than forcing every backend spec to be serial.
      grepInvert: /@serial\b/,
      workers: ONLINE_WORKERS,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'desktop-online-serial',
      testMatch: BACKEND_SPECS,
      grep: /@serial\b/,
      // Must not overlap the parallel lane: these cases observe global state the other lane mutates.
      dependencies: ['desktop-online'],
      workers: 1,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'desktop',
      testIgnore: [/touch\.spec\.ts/, /security\.spec\.ts/, /shards\.spec\.ts/, /handover\.spec\.ts/, /canary\.spec\.ts/, BACKEND_SPECS],
      grepInvert: /@native-audio\b/,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'desktop-audio',
      dependencies: ['desktop-online', 'desktop-online-serial', 'desktop'],
      testMatch: /audio\.spec\.ts/,
      grep: /@native-audio\b/,
      workers: 1,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'touch',
      dependencies: ['desktop-online', 'desktop-online-serial', 'desktop', 'desktop-audio'],
      // Two concurrent gesture workers are already proven: the previous two-shard scheduling ran
      // exactly that. One worker would serialize touch into a regression in a single invocation.
      workers: 2,
      testMatch: /touch\.spec\.ts/,
      // Gestures are dispatched over CDP, which needs a context that reports touch.
      use: { ...devices['Pixel 7'] },
    },
  ],
  webServer: [
    {
      command: `npm run dev -w @neonfall/web -- --mode e2e --port ${PORT} --strictPort`,
      env: { NEONFALL_E2E_SERVER_PORT: String(SERVER_PORT), VITE_AUTH_SERVER_URL: `http://localhost:${SERVER_PORT}`,
        GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', AUTH_SESSION_SECRET: '', GOOGLE_REDIRECT_URI: '', AUTH_COOKIE_DOMAIN: '' },
      url: `http://localhost:${PORT}`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      // Test-only manifest routing lets another worktree keep its own server running.
      command: 'node --import tsx e2e/server.ts',
      env: {
        GOOGLE_CLIENT_ID: 'neonfall-e2e.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'neonfall-e2e-only',
        GOOGLE_REDIRECT_URI: `http://localhost:${PORT}/auth/google/callback.html`,
        AUTH_SESSION_SECRET: '', AUTH_SERVER_URL: `http://localhost:${SERVER_PORT}`,
        AUTH_ALLOWED_ORIGINS: `http://localhost:${PORT}`, AUTH_COOKIE_DOMAIN: '',
        PORT: String(SERVER_PORT),
        SHARD_ID: '0',
        ACCEPTING: 'true',
        ALLOWED_ORIGINS: '',
        TRUST_PROXY: 'azure',
        COSMOS_ENDPOINT: '',
        COUNTRY_DB: '',
        NEONFALL_VERSION: 'dev',
      },
      url: `http://localhost:${SERVER_PORT}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
