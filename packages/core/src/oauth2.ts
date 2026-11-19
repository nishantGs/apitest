import { createHash, randomBytes } from 'node:crypto';
import { sendRaw, type NetworkOptions } from './network.js';
import type { OAuth2Auth } from './types.js';

/*
 * OAuth 2.0 access tokens: fetched when a request needs one, cached, and
 * refreshed shortly before they expire. Tokens live in a TokenStore: memory in
 * the CLI, .apitest/tokens.json (this machine only) in the app.
 */

export interface OAuth2Token {
  accessToken: string;
  tokenType?: string;
  /** Epoch milliseconds; missing = no expiry given. */
  expiresAt?: number;
  /** When it was issued (epoch ms), to refresh before expiry. */
  obtainedAt: number;
  refreshToken?: string;
  scope?: string;
}

export interface TokenStore {
  get(key: string): Promise<OAuth2Token | undefined>;
  set(key: string, token: OAuth2Token | undefined): Promise<void>;
}

export class MemoryTokenStore implements TokenStore {
  private tokens = new Map<string, OAuth2Token>();
  async get(key: string) {
    return this.tokens.get(key);
  }
  async set(key: string, token: OAuth2Token | undefined) {
    if (token) this.tokens.set(key, token);
    else this.tokens.delete(key);
  }
}

export interface OAuth2Options {
  store?: TokenStore;
  network?: NetworkOptions;
  signal?: AbortSignal;
  /**
   * For authorization_code: lets the user sign in (the app opens a window) and
   * returns the token. Without it, an authorization_code request with no valid
   * token fails with an explanation.
   */
  interactive?: (auth: OAuth2Auth) => Promise<OAuth2Token>;
}

/** One cache entry per grant, token URL, client and scope. */
export function tokenKey(auth: OAuth2Auth): string {
  return createHash('sha256')
    .update(JSON.stringify([auth.grant, auth.tokenUrl, auth.clientId, auth.scope ?? '', auth.audience ?? '', auth.authUrl ?? '']))
    .digest('hex')
    .slice(0, 24);
}

/** Still good, with a margin: 10% of its lifetime, at most 30 s, so it never expires in flight. */
export function isFresh(token: OAuth2Token, now = Date.now()): boolean {
  if (token.expiresAt === undefined) return true;
  const margin = Math.min(30_000, (token.expiresAt - token.obtainedAt) / 10);
  return now < token.expiresAt - margin;
}

const memory = new MemoryTokenStore();

/** The access token for a request: cached, refreshed, or newly fetched. */
export async function getAccessToken(auth: OAuth2Auth, opts: OAuth2Options = {}): Promise<OAuth2Token> {
  if (!auth.tokenUrl) throw new Error('OAuth 2.0: set the token URL');
  if (!auth.clientId) throw new Error('OAuth 2.0: set the client ID');
  const store = opts.store ?? memory;
  const key = tokenKey(auth);
  const cached = await store.get(key);
  if (cached && isFresh(cached)) return cached;

  let token: OAuth2Token | undefined;
  if (cached?.refreshToken) {
    try {
      token = await refreshAccessToken(auth, cached.refreshToken, opts);
    } catch {
      token = undefined; // refresh token expired or revoked: get a new one below
    }
  }
  if (!token) {
    if (auth.grant === 'client_credentials') token = await clientCredentialsToken(auth, opts);
    else if (opts.interactive) token = await opts.interactive(auth);
    else throw new Error('OAuth 2.0 authorization code: sign in first. Open the request in the app and click "Get new token".');
  }
  await store.set(key, token);
  return token;
}

export async function clientCredentialsToken(auth: OAuth2Auth, opts: OAuth2Options = {}): Promise<OAuth2Token> {
  const fields: Record<string, string> = { grant_type: 'client_credentials' };
  if (auth.scope) fields.scope = auth.scope;
  if (auth.audience) fields.audience = auth.audience;
  return tokenRequest(auth, fields, opts);
}

export async function refreshAccessToken(auth: OAuth2Auth, refreshToken: string, opts: OAuth2Options = {}): Promise<OAuth2Token> {
  const token = await tokenRequest(auth, { grant_type: 'refresh_token', refresh_token: refreshToken }, opts);
  // Providers may not send a new refresh token; keep the old one then.
  return { ...token, refreshToken: token.refreshToken ?? refreshToken };
}

export async function exchangeAuthorizationCode(
  auth: OAuth2Auth,
  code: string,
  codeVerifier: string | undefined,
  opts: OAuth2Options = {},
): Promise<OAuth2Token> {
  const fields: Record<string, string> = { grant_type: 'authorization_code', code };
  if (auth.redirectUri) fields.redirect_uri = auth.redirectUri;
  if (codeVerifier) fields.code_verifier = codeVerifier;
  return tokenRequest(auth, fields, opts);
}

/** PKCE (RFC 7636): a random verifier and its S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export const randomState = () => randomBytes(16).toString('base64url');

/** The sign-in URL for the authorization code grant. */
export function authorizationUrl(auth: OAuth2Auth, state: string, challenge?: string): string {
  if (!auth.authUrl) throw new Error('OAuth 2.0 authorization code: set the authorization URL');
  if (!auth.redirectUri) throw new Error('OAuth 2.0 authorization code: set the redirect URL');
  const url = new URL(auth.authUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', auth.clientId);
  url.searchParams.set('redirect_uri', auth.redirectUri);
  url.searchParams.set('state', state);
  if (auth.scope) url.searchParams.set('scope', auth.scope);
  if (auth.audience) url.searchParams.set('audience', auth.audience);
  if (challenge) {
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return url.toString();
}

/** Reads `code` from the URL the provider redirected to, checking `state`. */
export function codeFromRedirect(redirectedTo: string, expectedState: string): string {
  const url = new URL(redirectedTo);
  const error = url.searchParams.get('error');
  if (error) throw new Error(`Sign-in failed: ${error}${url.searchParams.get('error_description') ? ` (${url.searchParams.get('error_description')})` : ''}`);
  if (url.searchParams.get('state') !== expectedState) throw new Error('Sign-in failed: the state did not match (possible forged redirect)');
  const code = url.searchParams.get('code');
  if (!code) throw new Error('Sign-in failed: no authorization code in the redirect');
  return code;
}

async function tokenRequest(auth: OAuth2Auth, fields: Record<string, string>, opts: OAuth2Options): Promise<OAuth2Token> {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  const form = new URLSearchParams(fields);
  if (auth.clientAuth === 'body') {
    form.set('client_id', auth.clientId);
    if (auth.clientSecret) form.set('client_secret', auth.clientSecret);
  } else if (auth.clientSecret) {
    // RFC 6749 2.3.1: both parts form-encoded before Basic encoding.
    const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, '+');
    headers.Authorization = 'Basic ' + Buffer.from(`${enc(auth.clientId)}:${enc(auth.clientSecret)}`).toString('base64');
  } else {
    form.set('client_id', auth.clientId); // a public client (PKCE)
  }

  const obtainedAt = Date.now();
  const res = await sendRaw({ method: 'POST', url: auth.tokenUrl, headers, body: form.toString() }, { ...opts.network, cookieJar: undefined }, {}, opts.signal);
  const text = res.body.toString('utf8');
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text);
  } catch {
    // some providers answer form-encoded
    data = Object.fromEntries(new URLSearchParams(text));
  }
  if (res.status < 200 || res.status >= 300 || typeof data.access_token !== 'string') {
    const reason = data.error ? `${String(data.error)}${data.error_description ? `: ${String(data.error_description)}` : ''}` : text.slice(0, 200);
    throw new Error(`OAuth 2.0 token request failed (${res.status}): ${reason || 'no access_token in the response'}`);
  }
  const expiresIn = Number(data.expires_in);
  return {
    accessToken: data.access_token,
    tokenType: typeof data.token_type === 'string' ? data.token_type : 'Bearer',
    obtainedAt,
    ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: obtainedAt + expiresIn * 1000 } : {}),
    ...(typeof data.refresh_token === 'string' ? { refreshToken: data.refresh_token } : {}),
    ...(typeof data.scope === 'string' ? { scope: data.scope } : {}),
  };
}
