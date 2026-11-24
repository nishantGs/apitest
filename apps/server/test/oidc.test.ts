import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from 'undici';
import { startFakeOidc, type FakeOidc } from './fake-oidc.mjs';
import { startServer, type TestServer } from './helpers.js';

let idp: FakeOidc;
let s: TestServer;
const RETURN = 'http://127.0.0.1:53682/signed-in';

beforeAll(async () => {
  idp = await startFakeOidc();
  s = await startServer({ oidc: [{ id: 'corp', name: 'Corp SSO', issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret }] });
}, 60_000);
afterAll(async () => {
  await s?.close();
  await idp?.close();
});

/** Walks the redirects like a browser would, up to the return URL. Returns its query. */
async function signIn(returnTo = RETURN): Promise<URLSearchParams> {
  let url = `${s.baseUrl}/api/auth/oidc/corp/start?returnTo=${encodeURIComponent(returnTo)}`;
  for (let hop = 0; hop < 5; hop++) {
    const res = await request(url);
    await res.body.dump();
    if (res.statusCode !== 302) throw new Error(`${url} answered ${res.statusCode}`);
    url = String(res.headers.location);
    if (url.startsWith(returnTo)) return new URL(url).searchParams;
  }
  throw new Error('too many redirects');
}

describe('OIDC sign-in', () => {
  it('lists the provider', async () => {
    const res = await request(`${s.baseUrl}/api/auth/providers`).then((r) => r.body.json());
    expect(res).toEqual({ password: true, signup: 'invite', email: false, oidc: [{ id: 'corp', name: 'Corp SSO' }] });
  });

  it('the first person to sign in gets an account; the one-time code works once', async () => {
    idp.user = { sub: 'ada-1', email: 'Ada@Example.com', email_verified: true, name: 'Ada Lovelace' };
    const q = await signIn();
    expect(q.get('error')).toBeNull();
    const code = q.get('code')!;
    const client = s.client();
    expect(await client.exchangeOidcCode(code)).toMatchObject({ email: 'ada@example.com', name: 'Ada Lovelace' });
    expect((await client.me()).user.email).toBe('ada@example.com');
    await expect(s.client().exchangeOidcCode(code)).rejects.toMatchObject({ status: 400, code: 'bad_code' });

    // Signing in again finds the same account through the linked identity.
    const again = s.client();
    await again.exchangeOidcCode((await signIn()).get('code')!);
    expect((await again.me()).user.id).toBe((await client.me()).user.id);
  });

  it('a verified email joins an existing password account; an unverified one does not', async () => {
    const ada = s.client();
    await ada.exchangeOidcCode((await signIn()).get('code')!);
    const ws = await ada.createWorkspace('W');
    const inv = await ada.invite(ws.id, 'grace@example.com', 'editor');
    const grace = s.client();
    await grace.register({ email: 'grace@example.com', password: 'graces password', inviteToken: inv.token });

    idp.user = { sub: 'grace-unverified', email: 'grace@example.com', email_verified: false };
    expect((await signIn()).get('error')).toMatch(/exists already\. Sign in with your password/);

    idp.user = { sub: 'grace-1', email: 'grace@example.com', email_verified: true };
    const viaSso = s.client();
    await viaSso.exchangeOidcCode((await signIn()).get('code')!);
    expect((await viaSso.me()).user.id).toBe((await grace.me()).user.id);
  });

  it('strangers cannot sign up in invite mode', async () => {
    idp.user = { sub: 'mallory', email: 'mallory@example.com', email_verified: true };
    expect((await signIn()).get('error')).toMatch(/only creates accounts for people who were invited/);
  });

  it('checks the ID token: audience, nonce, issuer', async () => {
    idp.user = { sub: 'ada-1', email: 'ada@example.com', email_verified: true };
    idp.tamper = (c) => (c.aud = 'someone-else');
    expect((await signIn()).get('error')).toMatch(/another application/);
    idp.tamper = (c) => (c.nonce = 'replayed');
    expect((await signIn()).get('error')).toMatch(/nonce/);
    idp.tamper = (c) => (c.iss = 'https://evil.example.com');
    expect((await signIn()).get('error')).toMatch(/is from https:\/\/evil\.example\.com/);
    idp.tamper = (c) => (c.exp = Math.floor(Date.now() / 1000) - 3600);
    expect((await signIn()).get('error')).toMatch(/expired/);
    idp.tamper = undefined;
  });

  it('only returns to this machine or this server, and each state works once', async () => {
    const res = await request(`${s.baseUrl}/api/auth/oidc/corp/start?returnTo=${encodeURIComponent('https://evil.example.com/steal')}`);
    expect(res.statusCode).toBe(400);
    expect(((await res.body.json()) as { code: string }).code).toBe('bad_return_url');

    // Replaying a callback (same state) fails.
    const start = await request(`${s.baseUrl}/api/auth/oidc/corp/start?returnTo=${encodeURIComponent(RETURN)}`);
    await start.body.dump();
    const atIdp = await request(String(start.headers.location));
    await atIdp.body.dump();
    const callback = String(atIdp.headers.location);
    const first = await request(callback);
    await first.body.dump();
    expect(first.statusCode).toBe(302);
    const replay = await request(callback);
    expect(replay.statusCode).toBe(400);
    expect(((await replay.body.json()) as { code: string }).code).toBe('oidc_state');
  });

  /** Plays the browser for an app sign-in: from the provider URL to the server's /signed-in page. Returns that page's URL. */
  async function browse(url: string): Promise<string> {
    for (let hop = 0; hop < 5; hop++) {
      const res = await request(url);
      await res.body.dump();
      if (res.statusCode !== 302) throw new Error(`${url} answered ${res.statusCode}`);
      url = new URL(String(res.headers.location), url).toString();
      if (url.startsWith(`${s.baseUrl}/signed-in`)) return url;
    }
    throw new Error('too many redirects');
  }

  it('app sign-in: browser to the provider, the app polls; nothing in the browser URL signs anyone in', async () => {
    idp.user = { sub: 'ada-1', email: 'ada@example.com', email_verified: true, name: 'Ada Lovelace' };
    const app = s.client();
    const { url, pollToken } = await app.startProviderSignIn('corp');
    expect(url.startsWith(idp.issuer)).toBe(true);
    expect(url).not.toContain(pollToken);
    expect(await app.pollProviderSignIn(pollToken)).toBeUndefined(); // still in the browser

    const landed = await browse(url);
    expect(new URL(landed).search).toBe(''); // no code, no token
    const page = await request(landed);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(await page.body.text()).toMatch(/You are signed in/);

    expect(await app.pollProviderSignIn(pollToken)).toMatchObject({ email: 'ada@example.com' });
    expect((await app.me()).user.email).toBe('ada@example.com');
    // The poll token works once.
    await expect(s.client().pollProviderSignIn(pollToken)).rejects.toMatchObject({ status: 410, code: 'sign_in_expired' });
  });

  it('app sign-in: signInWithProvider opens the URL and waits; failures reach the app', async () => {
    idp.user = { sub: 'ada-1', email: 'ada@example.com', email_verified: true };
    const app = s.client();
    const user = await app.signInWithProvider('corp', (url) => void browse(url), { intervalMs: 50 });
    expect(user.email).toBe('ada@example.com');
    expect(app.token).toBeTruthy();

    // A stranger in invite mode: the page says why, and so does the app.
    idp.user = { sub: 'mallory', email: 'mallory@example.com', email_verified: true };
    const other = s.client();
    let landed = '';
    await expect(other.signInWithProvider('corp', async (url) => void (landed = await browse(url)), { intervalMs: 50 })).rejects.toMatchObject({
      status: 403,
      code: 'sign_in_failed',
      message: expect.stringMatching(/only creates accounts for people who were invited/),
    });
    expect(await (await request(landed)).body.text()).toMatch(/Sign-in failed/);

    // Cancelling stops the polling.
    const ctl = new AbortController();
    const pending = s.client().signInWithProvider('corp', () => ctl.abort(), { intervalMs: 50, signal: ctl.signal });
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });

    await expect(s.client().startProviderSignIn('nope')).rejects.toMatchObject({ status: 404 });
  });

  it('unknown providers are a 404', async () => {
    const res = await request(`${s.baseUrl}/api/auth/oidc/nope/start?returnTo=${encodeURIComponent(RETURN)}`);
    expect(res.statusCode).toBe(404);
    await res.body.dump();
  });
});
