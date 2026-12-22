import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';

// One run covers every package; both suites are pure Node, so they share an environment.
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./packages/web/src', import.meta.url)),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    // These are not millisecond unit tests: they run real match simulations, disposable Git
    // repositories and Playwright CLI invocations, and verification deliberately runs them
    // beside typecheck and lint. Vitest's 5s default fails on that contention rather than on a
    // defect. Heavy bot simulations still opt into the larger shared SIMULATION_TIMEOUT.
    testTimeout: 20_000,
    include: ['packages/*/src/**/*.test.ts', 'scripts/**/*.test.mjs'],
  },
});
