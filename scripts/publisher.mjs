import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ROOT, lockedSwaCli, run } from './release.mjs';

export const SWA_UPLOADER = {
  buildId: '689a6c1fe8fc32f40348cc41223a7e9d83dd43d2',
  baseUrl: 'https://swalocaldeployv2-bndtgugjgqc3dhdx.b01.azurefd.net/downloads',
  files: {
    win32: { name: 'windows/StaticSitesClient.exe', sha256: '58bc6533b9cbdd1d9564d3f36625308f4b20ec5a0c51b093cb35e4bf61545f82' },
    linux: { name: 'linux/StaticSitesClient', sha256: 'f1a6771b0b72604fb1ce71c1f2462791394a418fa7c3638d771dbcf16f374687' },
    darwin: { name: 'macOS/StaticSitesClient', sha256: 'f2df9be13941c6570f9d16ec1e3c176f2e286c0155272323c0335705beb1e638' },
  },
};

const MAX_UPLOADER_BYTES = 256 * 1024 * 1024;

async function digest(path) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += chunk.length;
    if (size > MAX_UPLOADER_BYTES) throw new Error('Uploader exceeds size limit.');
    hash.update(chunk);
  }
  return hash.digest('hex');
}

export async function prepareWebPublisher({
  root = ROOT, cacheDirectory = join(homedir(), '.neonfall-tools'),
  platform = process.platform, arch = process.arch, release = SWA_UPLOADER, fetcher = fetch,
} = {}) {
  const cli = lockedSwaCli(root);
  const file = release.files[platform];
  if (!file || arch !== 'x64') throw new Error('No verified Static Web Apps uploader for this platform.');
  const binary = resolve(cacheDirectory, release.buildId, file.name);
  const prepared = { binary, sha256: file.sha256, cliVersion: cli.version };
  const cachedDigest = await digest(binary).catch(() => null);
  if (cachedDigest === file.sha256) return prepared;
  await mkdir(dirname(binary), { recursive: true });
  const temporary = `${binary}.${randomUUID()}.tmp`;
  try {
    const response = await fetcher(`${release.baseUrl}/${release.buildId}/${file.name}`, {
      signal: AbortSignal.timeout(120_000), redirect: 'error',
    });
    if (!response.ok || !response.body) throw new Error('Pinned Static Web Apps uploader download failed.');
    let size = 0;
    const bounded = new Transform({
      transform(chunk, _encoding, callback) {
        size += chunk.length;
        callback(size > MAX_UPLOADER_BYTES ? new Error('Uploader exceeds size limit.') : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), bounded, createWriteStream(temporary, { flags: 'wx', mode: 0o700 }));
    if (await digest(temporary) !== file.sha256) throw new Error('Pinned Static Web Apps uploader checksum mismatch.');
    await rename(temporary, binary);
    return prepared;
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function publishWebArtifact(publisher, outputDirectory, token, { execute = run, environment = process.env } = {}) {
  if (!token) throw new Error('Static Web Apps publisher verification failed.');
  const systemKeys = /^(PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|TEMP|TMP|APPDATA|LOCALAPPDATA|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|DOTNET_ROOT|DOTNET_SYSTEM_GLOBALIZATION_INVARIANT)$/i;
  const env = Object.fromEntries(Object.entries(environment).filter(([key]) => systemKeys.test(key)));
  const workingDirectory = await mkdtemp(join(tmpdir(), 'neonfall-publish-'));
  try {
    if (await digest(publisher.binary) !== publisher.sha256) throw new Error('Static Web Apps publisher verification failed.');
    return await execute(publisher.binary, [], {
      cwd: workingDirectory,
      label: 'Static Web Apps publish',
      env: {
        ...env,
        DEPLOYMENT_ACTION: 'upload', DEPLOYMENT_PROVIDER: 'SwaCli', DEPLOYMENT_TOKEN: token,
        REPOSITORY_BASE: outputDirectory, APP_LOCATION: outputDirectory, CONFIG_FILE_LOCATION: outputDirectory,
        SKIP_APP_BUILD: 'true', SKIP_API_BUILD: 'true', VERBOSE: 'false', SWA_CLI_VERSION: publisher.cliVersion,
      },
    });
  } finally {
    await rm(workingDirectory, { recursive: true, force: true });
  }
}