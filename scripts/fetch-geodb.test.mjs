import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchGeoDb } from './fetch-geodb.mjs';

let directory;
let path;
const now = new Date('2026-09-09T12:00:00Z');
const database = Buffer.from('valid-country-db');
const validate = (bytes) => { if (!bytes.equals(database)) throw new Error('Invalid country database'); };
const response = () => new Response(gzipSync(database));

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'neonfall-geodb-test-'));
  path = join(directory, 'country.mmdb');
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

describe('monthly country database cache', () => {
  it('downloads once per month and validates the cached content', async () => {
    const fetcher = vi.fn(async () => response());
    await fetchGeoDb({ path, now, fetcher, validate });
    await fetchGeoDb({ path, now: new Date('2026-09-30'), fetcher, validate });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await writeFile(path, 'corrupted');
    await fetchGeoDb({ path, now, fetcher, validate });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await readFile(path)).toEqual(database);
    await fetchGeoDb({ path, now: new Date('2026-10-01'), fetcher, validate });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('rechecks a previous-month fallback after a day, not on every deployment', async () => {
    const fetcher = vi.fn(async (url) => url.includes('2026-09') ? new Response(null, { status: 404 }) : response());
    await fetchGeoDb({ path, now, fetcher, validate });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await fetchGeoDb({ path, now, fetcher, validate });
    expect(fetcher).toHaveBeenCalledTimes(2);
    fetcher.mockImplementation(async () => response());
    await fetchGeoDb({ path, now: new Date('2026-09-10T13:00:00Z'), fetcher, validate });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('preserves the last good file after failed or invalid downloads', async () => {
    await fetchGeoDb({ path, now, fetcher: async () => response(), validate });
    for (const fetcher of [
      async () => { throw new Error('offline'); },
      async () => new Response('broken gzip'),
      async () => new Response(gzipSync(Buffer.from('not a database'))),
    ]) {
      expect(await fetchGeoDb({ path, now: new Date('2026-10-01'), fetcher, validate })).toBe(path);
      expect(await readFile(path)).toEqual(database);
      expect((await readdir(directory)).some((name) => name.endsWith('.tmp'))).toBe(false);
    }
  });

  it('returns no database when neither cache nor downloads are usable', async () => {
    await writeFile(path, 'invalid');
    expect(await fetchGeoDb({ path, now, fetcher: async () => new Response(null, { status: 404 }), validate })).toBeNull();
    expect(await readdir(directory)).toEqual([]);
  });
});