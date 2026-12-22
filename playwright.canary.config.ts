import { defineConfig, devices } from '@playwright/test';

/**
 * Production canary: two guest browsers play one private Versus War room with a rematch on the
 * live site. No local servers. Run through `npm run e2e:canary`, which sets NEONFALL_CANARY_URL
 * from the deployment target and also reads the shard logs.
 */
const site = process.env.NEONFALL_CANARY_URL;
if (!site) throw new Error('NEONFALL_CANARY_URL is required; run the canary through npm run e2e:canary.');

export default defineConfig({
  testDir: './e2e',
  testMatch: /canary\.spec\.ts/,
  // Emptied on every run, so artifacts never pile up the way test-results did.
  outputDir: '.canary/latest',
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: site,
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
});
