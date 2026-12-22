import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { configureE2ERun, reserveExtraPorts } from './scripts/e2e-runtime';

const { webPort, serverPort, outputDir } = await configureE2ERun();
const extraPorts = await reserveExtraPorts('NEONFALL_E2E_HANDOVER_PORTS', 3, [webPort, serverPort]);
const allPorts = [webPort, serverPort, ...extraPorts];
process.env.NEONFALL_E2E_HANDOVER_CONFIG = '1';
if (allPorts.some((port) => port === 4173 || port === 8787)) {
  throw new Error('The handover E2E runner must not use reserved fast-preview ports.');
}

export default defineConfig({
  testDir: './e2e',
  testMatch: /handover\.spec\.ts/,
  outputDir: join(outputDir, 'handover'),
  forbidOnly: !!process.env.CI,
  retries: 0,
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${webPort}`,
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
  projects: [{
    name: 'handover',
    testMatch: /handover\.spec\.ts/,
    use: { ...devices['Desktop Chrome'] },
  }],
  webServer: [
    {
      command: `npm run dev -w @neonfall/web -- --mode e2e --port ${webPort} --strictPort`,
      env: {
        NEONFALL_E2E_SERVER_PORT: String(serverPort),
        VITE_AUTH_SERVER_URL: `http://127.0.0.1:${serverPort}`,
        GOOGLE_CLIENT_ID: '',
        GOOGLE_CLIENT_SECRET: '',
        AUTH_SESSION_SECRET: '',
        GOOGLE_REDIRECT_URI: '',
        AUTH_COOKIE_DOMAIN: '',
      },
      url: `http://localhost:${webPort}`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: 'node --import tsx e2e/handoverServer.ts',
      env: {
        NEONFALL_E2E_HANDOVER_SERVER: '1',
        NEONFALL_E2E_SERVER_PORT: String(serverPort),
        NEONFALL_E2E_HANDOVER_PORTS: extraPorts.join(','),
        COSMOS_ENDPOINT: '',
        GOOGLE_CLIENT_ID: '',
        GOOGLE_CLIENT_SECRET: '',
        GOOGLE_REDIRECT_URI: '',
        AUTH_SESSION_SECRET: '',
      },
      url: `http://127.0.0.1:${serverPort}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
