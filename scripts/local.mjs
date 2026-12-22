import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer as reservePort } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { build, createServer, preview } from 'vite';
import { ROOT, run } from './release.mjs';
import { webSecurityConfig, writeWebSecurityConfig } from './web-security.mjs';

export function localConfiguration(values, builtPreview = false) {
  const webPort = Number(values.LOCAL_WEB_PORT ?? (builtPreview ? 4173 : 5173));
  const serverPort = Number(values.LOCAL_SERVER_PORT ?? 8787);
  if (
    ![webPort, serverPort].every((port) => Number.isInteger(port) && port > 0 && port <= 65535) ||
    webPort === serverPort
  ) {
    throw new Error('Local web and server ports must be distinct integers from 1 to 65535.');
  }
  const serverUrl = `http://localhost:${serverPort}`;
  const webUrl = `http://localhost:${webPort}`;
  const keys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'AUTH_SESSION_SECRET'];
  const enabled = [...keys, 'GOOGLE_REDIRECT_URI', 'AUTH_SERVER_URL'].some((key) =>
    Boolean(values[key]),
  );
  if (enabled && keys.some((key) => !values[key]))
    throw new Error(
      'Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and AUTH_SESSION_SECRET together in packages/server/.env.local.',
    );
  if (
    enabled &&
    (!/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(values.GOOGLE_CLIENT_ID) ||
      !/^[A-Za-z0-9_-]{43}$/.test(values.AUTH_SESSION_SECRET))
  )
    throw new Error('Invalid local Google client ID or 32-byte base64url session key.');
  const callback = `${webUrl}/auth/google/callback.html`;
  if (
    (values.AUTH_SERVER_URL && values.AUTH_SERVER_URL !== serverUrl) ||
    (values.GOOGLE_REDIRECT_URI && values.GOOGLE_REDIRECT_URI !== callback) ||
    values.AUTH_COOKIE_DOMAIN
  ) {
    throw new Error(
      `Local authentication must use the registered localhost callback (${callback}) without a production cookie domain. GOOGLE_REDIRECT_URI can be omitted.`,
    );
  }
  return {
    enabled,
    webPort,
    serverPort,
    serverUrl,
    webUrl,
    publicAuthUrl: enabled ? serverUrl : '',
    serverEnvironment: {
      GOOGLE_CLIENT_ID: enabled ? values.GOOGLE_CLIENT_ID : '',
      GOOGLE_CLIENT_SECRET: enabled ? values.GOOGLE_CLIENT_SECRET : '',
      GOOGLE_REDIRECT_URI: enabled ? callback : '',
      AUTH_SESSION_SECRET: enabled ? values.AUTH_SESSION_SECRET : '',
      AUTH_SERVER_URL: enabled ? serverUrl : '',
      AUTH_COOKIE_DOMAIN: '',
      AUTH_ALLOWED_ORIGINS: enabled ? webUrl : '',
      PORT: String(serverPort),
      SHARD_ID: '0',
      ACCEPTING: 'true',
      ALLOWED_ORIGINS: '',
      COSMOS_ENDPOINT: '',
      COUNTRY_DB: '',
    },
  };
}

export function localShardMap(url) {
  return { shards: [{ id: 0, url, region: 'local', accepting: true }] };
}

export async function reserveLocalPort(name, port) {
  const reservation = reservePort((socket) => socket.destroy());
  await new Promise((ready, reject) => {
    reservation.once('error', () =>
      reject(
        new Error(
          `The local ${name} port ${port} is occupied. Stop that preview or configure an unused registered local port.`,
        ),
      ),
    );
    reservation.listen({ port, exclusive: true }, ready);
  });
  return reservation;
}

export async function runLocal(builtPreview) {
  const environmentPath = resolve(ROOT, 'packages/server/.env.local');
  const values = existsSync(environmentPath) ? parseEnv(readFileSync(environmentPath, 'utf8')) : {};
  const config = localConfiguration(values, builtPreview);
  const reservations = [];
  let web;
  let backend;
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    backend?.kill();
    if (web) {
      if (builtPreview) await new Promise((done) => web.httpServer.close(done));
      else await web.close();
    }
  };
  try {
    for (const [name, port] of [
      ['web', config.webPort],
      ['server', config.serverPort],
    ]) {
      reservations.push(await reserveLocalPort(name, port));
    }
    const localShards = (server) => {
      if (builtPreview) server.middlewares.use((request, response, next) => {
        let backend;
        try {
          backend = new URL(`http://${request.headers.host ?? 'localhost'}`);
          backend.port = String(config.serverPort);
        } catch {
          response.writeHead(400);
          response.end();
          return;
        }
        const headers = webSecurityConfig([config.serverUrl, backend.origin]).globalHeaders;
        for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
        next();
      });
      server.middlewares.use('/shards.json', (request, response) => {
        const url = new URL(`http://${request.headers.host ?? 'localhost'}`);
        url.port = String(config.serverPort);
        response.setHeader('Content-Type', 'application/json');
        response.setHeader('Cache-Control', 'no-store');
        response.end(JSON.stringify(localShardMap(url.origin)));
      });
    };
    const webOptions = {
      root: resolve(ROOT, 'packages/web'),
      configFile: resolve(ROOT, 'packages/web/vite.config.ts'),
      define: { 'import.meta.env.VITE_AUTH_SERVER_URL': JSON.stringify(config.publicAuthUrl) },
      plugins: [
        {
          name: 'neonfall-local-shards',
          configureServer: localShards,
          configurePreviewServer: localShards,
        },
      ],
    };
    if (builtPreview) {
      run(process.execPath, ['build.mjs'], { cwd: resolve(ROOT, 'packages/server') });
      run(process.execPath, [
        resolve(ROOT, 'node_modules/typescript-native/bin/tsc'),
        '--noEmit',
        '-p',
        'packages/web',
      ]);
      await build(webOptions);
      writeWebSecurityConfig(resolve(ROOT, 'packages/web/dist'), [config.serverUrl]);
    }
    await Promise.all(
      reservations.splice(0).map((server) => new Promise((done) => server.close(done))),
    );
    const backendArgs = builtPreview
      ? ['packages/server/dist/server.cjs']
      : ['--import', 'tsx', '--watch', 'packages/server/src/main.ts'];
    backend = spawn(process.execPath, backendArgs, {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, ...config.serverEnvironment },
    });
    backend.once('error', () => {
      console.error('The local backend could not start.');
      process.exitCode = 1;
      void stop();
    });
    backend.once('exit', (code) => {
      if (!stopping) {
        process.exitCode = code ?? 1;
        void stop();
      }
    });
    web = builtPreview
      ? await preview({
          ...webOptions,
          preview: { host: true, port: config.webPort, strictPort: true },
        })
      : await createServer({
          ...webOptions,
          server: { host: true, port: config.webPort, strictPort: true },
        });
    if (!builtPreview) await web.listen();
    process.once('SIGINT', () => {
      void stop();
    });
    process.once('SIGTERM', () => {
      void stop();
    });
    console.log(`Neonfall ${builtPreview ? 'fast preview' : 'development'}: ${config.webUrl}`);
    console.log(
      config.enabled
        ? 'Google sign-in enabled on localhost. Scores use local memory.'
        : 'Guest-only: Google credentials are not configured. Scores use local memory.',
    );
    web.printUrls();
    return { config, stop };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    await Promise.all(reservations.map((server) => new Promise((done) => server.close(done))));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runLocal(process.argv.includes('--preview'));
}
