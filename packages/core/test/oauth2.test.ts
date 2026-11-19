import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
// @ts-expect-error plain JS module without types
import { createDemoServer, DEMO } from '../../../examples/demo-server.mjs';
import { runRequest } from '../src/runner.js';
import { VariableScope } from '../src/variables.js';
import { sendRaw } from '../src/network.js';
import {
  authorizationUrl,
  codeFromRedirect,
  exchangeAuthorizationCode,
  getAccessToken,
  isFresh,
  MemoryTokenStore,
  pkcePair,
  randomState,
  tokenKey,
} from '../src/oauth2.js';
import type { OAuth2Auth } from '../src/types.js';

let server: Server;
let base: string;
const TTL = 1; // seconds: tokens expire during the test

beforeAll(async () => {
  server = createDemoServer({ tokenTtlSeconds: TTL });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clientCredentials = (over: Partial<OAuth2Auth> = {}): OAuth2Auth => ({
  type: 'oauth2',
  grant: 'client_credentials',
  tokenUrl: `${base}/oauth/token`,
  clientId: DEMO.clientId,
  clientSecret: DEMO.clientSecret,
  scope: 'read',
  ...over,
});

const callMe = (auth: OAuth2Auth, store: MemoryTokenStore) =>
  runRequest({ name: 'me', method: 'GET', url: `${base}/oauth/me`, auth }, { scope: new VariableScope({}), oauth2: { store } });

describe('OAuth 2.0 client credentials', () => {
  it('gets a token, reuses it, and refreshes it automatically when it expires', async () => {
    const store = new MemoryTokenStore();
    const first = await callMe(clientCredentials(), store);
    expect(first.response?.status).toBe(200);
    const issued = (first.response?.json as { tokensIssued: number }).tokensIssued;

    const again = await callMe(clientCredentials(), store);
    expect((again.response?.json as { tokensIssued: number }).tokensIssued).toBe(issued); // cached

    await sleep(TTL * 1000 + 150);
    const later = await callMe(clientCredentials(), store);
    expect(later.response?.status).toBe(200); // not 401: a new token was fetched
    expect((later.response?.json as { tokensIssued: number }).tokensIssued).toBe(issued + 1);
  });

  it('authenticates the client with Basic or in the body', async () => {
    const r = await callMe(clientCredentials({ clientAuth: 'body' }), new MemoryTokenStore());
    expect(r.response?.status).toBe(200);
  });

  it('explains a failed token request', async () => {
    const r = await callMe(clientCredentials({ clientSecret: 'wrong' }), new MemoryTokenStore());
    expect(r.error).toMatch(/OAuth 2.0 token request failed \(401\): invalid_client: Wrong client secret/);
    expect(r.response).toBeUndefined();
  });

  it('masks the token without ever serializing it', async () => {
    const r = await callMe(clientCredentials(), new MemoryTokenStore());
    const token = (r.response?.json as { token: string }).token;
    expect(r.extraSecrets).toEqual([token]);
    expect(JSON.stringify(r)).not.toContain('extraSecrets');
  });

  it('caches per client and scope, with a refresh margin', () => {
    expect(tokenKey(clientCredentials())).not.toBe(tokenKey(clientCredentials({ scope: 'write' })));
    const now = Date.now();
    expect(isFresh({ accessToken: 'x', obtainedAt: now, expiresAt: now + 3600_000 }, now)).toBe(true);
    expect(isFresh({ accessToken: 'x', obtainedAt: now, expiresAt: now + 3600_000 }, now + 3600_000 - 20_000)).toBe(false); // within 30 s
    expect(isFresh({ accessToken: 'x', obtainedAt: now }, now + 1e9)).toBe(true); // no expiry given
  });
});

describe('OAuth 2.0 authorization code with PKCE', () => {
  const codeAuth = (): OAuth2Auth => ({
    type: 'oauth2',
    grant: 'authorization_code',
    tokenUrl: `${base}/oauth/token`,
    authUrl: `${base}/oauth/authorize`,
    redirectUri: 'http://127.0.0.1:1/callback',
    clientId: DEMO.clientId,
  });

  /** What the app's sign-in window does: open the URL, catch the redirect, exchange the code. */
  async function signIn(auth: OAuth2Auth, tamperVerifier = false) {
    const { verifier, challenge } = pkcePair();
    const state = randomState();
    const res = await sendRaw({ method: 'GET', url: authorizationUrl(auth, state, challenge), headers: {} }, { maxRedirects: 0 });
    const code = codeFromRedirect(new URL(String(res.headers.location), base).toString(), state);
    return exchangeAuthorizationCode(auth, code, tamperVerifier ? verifier + 'x' : verifier);
  }

  it('signs in, then refreshes with the refresh token, without signing in again', async () => {
    const auth = codeAuth();
    const store = new MemoryTokenStore();
    const token = await signIn(auth);
    expect(token.refreshToken).toMatch(/^rt-/);
    await store.set(tokenKey(auth), token);

    expect((await callMe(auth, store)).response?.status).toBe(200);
    await sleep(TTL * 1000 + 150);
    const later = await getAccessToken(auth, { store }); // no interactive sign-in available
    expect(later.accessToken).not.toBe(token.accessToken);
    expect(later.refreshToken).toBe(token.refreshToken);
    expect((await callMe(auth, store)).response?.status).toBe(200);
  });

  it('rejects a wrong PKCE verifier and a forged state', async () => {
    await expect(signIn(codeAuth(), true)).rejects.toThrow(/PKCE verification failed/);
    expect(() => codeFromRedirect('http://x/cb?code=c&state=other', 'mine')).toThrow(/state did not match/);
    expect(() => codeFromRedirect('http://x/cb?error=access_denied', 'mine')).toThrow(/access_denied/);
  });

  it('asks to sign in when there is no token and no sign-in window (the CLI)', async () => {
    const r = await callMe(codeAuth(), new MemoryTokenStore());
    expect(r.error).toMatch(/sign in first/);
  });

  it('uses the app\'s sign-in when it is given', async () => {
    const auth = codeAuth();
    const store = new MemoryTokenStore();
    let opened = 0;
    const r = await runRequest(
      { name: 'me', method: 'GET', url: `${base}/oauth/me`, auth },
      { scope: new VariableScope({}), oauth2: { store, interactive: async (a) => (opened++, signIn(a)) } },
    );
    expect(r.response?.status).toBe(200);
    expect(opened).toBe(1);
  });
});
