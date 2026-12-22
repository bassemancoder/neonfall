// Downloads the country database the server maps addresses with.
// Usage: node scripts/fetch-geodb.mjs
//
// DB-IP publishes a fresh IP-to-Country Lite build every month under CC BY 4.0, with no
// account and no licence key. The file is deliberately not committed: it is several
// megabytes of binary that changes monthly, and a dirty tree breaks the build stamp.
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createGunzip } from 'node:zlib';
import { dirname, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Reader } from 'maxmind';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const GEO_DB_PATH = resolve(root, 'packages/server/data/ip-country.mmdb');

/** Falls back a month: this month's build does not exist until a few days in. */
function candidates(now = new Date()) {
  const months = [0, 1].map((back) => {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
  });

  return months.map(
    (month) => `https://download.db-ip.com/free/dbip-country-lite-${month}.mmdb.gz`,
  );
}

export async function fetchGeoDb({
  path = GEO_DB_PATH, now = new Date(), fetcher = fetch,
  validate = (bytes) => new Reader(bytes),
} = {}) {
  await mkdir(dirname(path), { recursive: true });
  const metadataPath = `${path}.json`;
  const urls = candidates(now);
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  let existing = null;
  let metadata = null;
  try {
    existing = await readFile(path);
    validate(existing);
  } catch { existing = null; }
  try { metadata = JSON.parse(await readFile(metadataPath, 'utf8')); } catch { metadata = null; }
  const validCache = existing && metadata?.sha256 === digest(existing);
  const recentlyChecked = Date.parse(metadata?.checkedAt) <= now.getTime() &&
    now.getTime() - Date.parse(metadata?.checkedAt) < 24 * 60 * 60 * 1000;
  if (validCache && (metadata.url === urls[0] || (urls.includes(metadata.url) && recentlyChecked))) {
    console.log(`  reusing country database: ${metadata.url} (${existing.length} bytes)`);
    return path;
  }

  for (const url of urls) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    const temporaryMetadata = `${temporary}.json`;
    try {
      const response = await fetcher(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok || !response.body) continue;
      await pipeline(Readable.fromWeb(response.body), createGunzip(), createWriteStream(temporary));
      const bytes = await readFile(temporary);
      validate(bytes);
      const receipt = { url, sha256: digest(bytes), checkedAt: now.toISOString() };
      await writeFile(temporaryMetadata, `${JSON.stringify(receipt)}\n`);
      await rename(temporary, path);
      await rename(temporaryMetadata, metadataPath);
      console.log(`  ${url} -> ${path} (${bytes.length} bytes)`);
      return path;
    } catch (error) {
      console.warn(`  country download unavailable: ${url} (${error.message})`);
    } finally {
      await rm(temporary, { force: true });
      await rm(temporaryMetadata, { force: true });
    }
  }

  if (existing) {
    console.warn('  using the last valid country database; refresh failed');
    return path;
  }
  await rm(path, { force: true });
  await rm(metadataPath, { force: true });
  console.warn('  could not download a country database; countries will be unknown');
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const path = await fetchGeoDb();
  if (!path) process.exitCode = 1;
}
