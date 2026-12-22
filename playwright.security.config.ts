import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config';

if (!Array.isArray(base.webServer)) throw new Error('Security checks require the isolated E2E servers.');

export default defineConfig({
  ...base,
  workers: 1,
  testMatch: /security\.spec\.ts/,
  projects: [{ name: 'security', use: { ...devices['Desktop Chrome'], serviceWorkers: 'allow' } }],
  webServer: [
    { ...base.webServer[0], command: 'node scripts/security-preview.mjs', timeout: 120_000 },
    base.webServer[1],
  ],
});