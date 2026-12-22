import { createHash } from 'node:crypto';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { isValidGamerTag } from '../packages/core/src/net/account';

let nextTestAddress = 1;
const subjects = new WeakMap<BrowserContext, string>();
// No vowels or leetspeak digits, so a generated tag cannot spell a blocked word.
const TAG_ALPHABET = 'bcdghjmnpqrstvwxz2689';

/** The gamer tag the harness claims for a fake Google subject: stable, unique per subject, always valid. */
export function gamerTagFor(subject: string): string {
  for (let salt = 0; ; salt++) {
    const digest = createHash('sha256').update(`${subject}:${salt}`).digest();
    let tag = 'T';
    for (let index = 0; index < 9; index++) tag += TAG_ALPHABET[digest[index]! % TAG_ALPHABET.length];
    if (isValidGamerTag(tag)) return tag;
  }
}

export async function fakeGoogle(context: BrowserContext, subject: string): Promise<void> {
  subjects.set(context, subject);
  await context.setExtraHTTPHeaders({ 'X-Forwarded-For': `198.51.100.${nextTestAddress++}` });
  await context.route('https://accounts.google.com/o/oauth2/v2/auth**', async (route) => {
    const request = new URL(route.request().url());
    const callback = new URL(request.searchParams.get('redirect_uri')!);
    expect(callback.hostname).toBe('localhost');
    expect(callback.pathname).toBe('/auth/google/callback.html');
    callback.searchParams.set('state', request.searchParams.get('state')!);
    callback.searchParams.set(
      'code',
      Buffer.from(JSON.stringify({ subject, nonce: request.searchParams.get('nonce') })).toString(
        'base64url',
      ),
    );
    await route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html><head><title>Google test sign-in</title></head><body><h1>Sign in to Neonfall</h1><button id="continue">Continue</button><script>document.getElementById('continue').onclick=()=>location.assign(${JSON.stringify(callback.href)});</script></body></html>`,
    });
  });
}

/** Signs in through the fake Google popup, choosing the subject's gamer tag the first time it is asked. */
export async function signIn(page: Page, subject?: string): Promise<string> {
  if (subject !== undefined) await fakeGoogle(page.context(), subject);
  const tag = gamerTagFor(subjects.get(page.context()) ?? '');
  const opened = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click();
  const popup = await opened;
  await popup.getByRole('button', { name: 'Continue', exact: true }).click();
  const signedIn = page.getByRole('button', { name: 'Sign out', exact: true });
  const choose = page.getByRole('dialog', { name: 'Choose your gamer tag', exact: true });
  await expect(signedIn.or(choose)).toBeVisible();
  if (await choose.isVisible()) {
    await choose.getByLabel('Gamer tag', { exact: true }).fill(tag);
    await choose.getByRole('button', { name: 'Save gamer tag', exact: true }).click();
  }
  await expect(signedIn).toBeVisible();
  await expect(page.getByLabel('Gamer tag', { exact: true })).toHaveText(tag);
  await expect.poll(() => popup.isClosed()).toBe(true);
  return tag;
}

export async function accountHeaders(page: Page): Promise<Record<string, string>> {
  const sessionId = await page.evaluate(() =>
    (JSON.parse(localStorage.getItem('neonfall.account.v1')!) as { sessionId: string }).sessionId,
  );
  expect(sessionId).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
  return { Origin: new URL(page.url()).origin, 'X-Neonfall-Session': sessionId };
}
