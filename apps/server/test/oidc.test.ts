import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from 'undici';
import { startFakeOidc, type FakeOidc } from './fake-oidc.js';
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
    expect(res).toEqual({ password: true, signup: 'invite', oidc: [{ id: 'corp', name: 'Corp SSO' }] });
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

  it('unknown providers are a 404', async () => {
    const res = await request(`${s.baseUrl}/api/auth/oidc/nope/start?returnTo=${encodeURIComponent(RETURN)}`);
    expect(res.statusCode).toBe(404);
    await res.body.dump();
  });
});
