import { execSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

/** Stamps the build so a cached service worker cannot pass itself off as the latest. */
function buildVersion(): string {
  try {
    const sha = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
    const dirty = execSync('git status --porcelain', { encoding: 'utf8' }).trim() !== '';
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return 'dev';
  }
}

const APP_VERSION = buildVersion();

/** Publishes the build stamp beside the page, so a running copy can tell when the site moved on. */
function siteVersion(): Plugin {
  const body = `${JSON.stringify({ version: APP_VERSION })}\n`;
  return {
    name: 'neonfall-site-version',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source: body });
    },
    configureServer(server) {
      server.middlewares.use('/version.json', (_request, response) => {
        response.setHeader('Content-Type', 'application/json');
        response.setHeader('Cache-Control', 'no-store');
        response.end(body);
      });
    },
  };
}

function e2eShard(): Plugin {
  return {
    name: 'neonfall-e2e-shard',
    config(_config, environment) {
      const controls = environment.mode === 'e2e';
      if (controls && (environment.command !== 'serve' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(process.env.NEONFALL_E2E_RUN_ID ?? '') ||
          !process.env.NEONFALL_E2E_SERVER_PORT)) {
        throw new Error('E2E controls require an isolated development server and cannot be built.');
      }
      const cacheDir = process.env.NEONFALL_E2E_CACHE_DIR;
      if (cacheDir !== undefined && (!process.env.NEONFALL_E2E_RUN_ID || !isAbsolute(cacheDir))) {
        throw new Error('Invalid isolated E2E cache directory.');
      }
      return {
        define: { 'import.meta.env.NEONFALL_E2E_CONTROL': JSON.stringify(controls) },
        ...(controls ? { server: { host: '127.0.0.1' } } : {}),
        ...(cacheDir === undefined ? {} : { cacheDir }),
      };
    },
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (!/\.m?js$/.test(output.fileName)) continue;
        const source = output.type === 'chunk' ? output.code : typeof output.source === 'string'
          ? output.source : new TextDecoder().decode(output.source);
        if (/__neonfallE2E|e2e:(?:configureClock|advanceClock|clockReady|clockAdvanced)/.test(source)) {
          this.error(`E2E control code must not be published: ${output.fileName}`);
        }
      }
    },
    configureServer(server) {
      const raw = process.env.NEONFALL_E2E_SERVER_PORT;
      if (raw === undefined) return;
      const port = Number(raw);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid E2E server port.');
      // Multi-shard suites add shards 1.. on these ports; shard 0 stays on the main backend.
      const extra = (process.env.NEONFALL_E2E_SHARD_PORTS ?? '').split(',').filter(Boolean).map(Number);
      if (extra.some((value) => !Number.isInteger(value) || value < 1 || value > 65535)) throw new Error('Invalid E2E shard ports.');
      server.middlewares.use('/shards.json', (_request, response) => {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({
          shards: [port, ...extra].map((value, id) => ({ id, url: `http://localhost:${value}`, accepting: true })),
        }));
      });
    },
  };
}

export default defineConfig({
  plugins: [
    react(),
    e2eShard(),
    siteVersion(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icons/apple-touch-icon.png', 'icons/favicon-32.png', 'third-party-notices.txt'],
      manifest: {
        name: 'Neonfall',
        short_name: 'Neonfall',
        description: 'A neon tetromino game.',
        theme_color: '#05010f',
        background_color: '#05010f',
        display: 'standalone',
        orientation: 'any',
        start_url: '.',
        scope: '.',
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          {
            src: 'icons/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        // Music and recorded effects ship with the app so an installed game keeps its sound offline.
        globPatterns: ['**/*.{js,css,html,png,svg,woff2,mp3}'],
        // The music tracks are 2-3 MB each, above Workbox's 2 MiB default.
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        navigateFallbackDenylist: [/^\/auth\//, /^\/account\//],
      },
    }),
  ],
  define: {
    __APP_VERSION__: JSON.stringify(APP_VERSION),
    'import.meta.env.NEONFALL_E2E_CONTROL': 'false',
  },
  // Bound to every interface so a phone on the same network can reach the dev server.
  server: {
    host: true,
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  worker: {
    format: 'es',
  },
});
