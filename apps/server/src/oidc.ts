import { randomBytes } from 'node:crypto';
import type { OidcProviderConfig, ServerConfig } from './config.js';
import { newToken, sha256base64url, tokenHash } from './crypto.js';
import type { Db } from './db.js';
import { HttpError } from './errors.js';
import { decodeJwt, verifyJwtSignature, type Jwk } from './jwt.js';

/*
 * Sign-in with OpenID Connect (authorization code + PKCE), for any provider
 * with a discovery document: Google, Microsoft Entra ID, Keycloak, Authentik...
 *
 *   client → GET /api/auth/oidc/<id>/start?returnTo=<url>   → 302 to the provider
 *   provider → GET /api/auth/oidc/<id>/callback?code&state  → 302 to <url>?code=<one-time code>
 *   client → POST /api/auth/oidc/exchange { code }          → { user, token }
 *
 * The desktop app uses a variant that needs no listener on the user's machine:
 *
 *   app → POST /api/auth/oidc/<id>/app-start      → { url, pollToken }  (url: the provider's)
 *   browser → provider → /callback                → result stored in oidc_polls, browser shown /signed-in
 *   app → POST /api/auth/oidc/poll { pollToken }  → { status: 'pending' } … then { status: 'done', user, token }
 *
 * Only the app knows the poll token (the database keeps its SHA-256), so a
 * leaked browser URL can't finish someone else's sign-in.
 *
 * The return URL must be on this machine (http://127.0.0.1 / localhost, for
 * the desktop app) or under APITEST_PUBLIC_URL / APITEST_OIDC_RETURN_URLS, so
 * a sign-in can never hand a code to someone else's site.
 */

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported?: string[];
}

export interface OidcClaims {
  provider: string;
  subject: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
}

const STATE_MINUTES = 10;
const CACHE_MS = 60 * 60 * 1000;

export class OidcService {
  private discovery = new Map<string, { doc: Discovery; at: number }>();
  private jwks = new Map<string, { keys: Jwk[]; at: number }>();

  constructor(
    private db: Db,
    private config: ServerConfig,
    private fetchFn: typeof fetch = fetch,
  ) {}

  providers(): { id: string; name: string }[] {
    return this.config.oidc.map((p) => ({ id: p.id, name: p.name }));
  }

  private provider(id: string): OidcProviderConfig {
    const p = this.config.oidc.find((x) => x.id === id);
    if (!p) throw new HttpError(404, 'unknown_provider', `No sign-in provider "${id}" is set up on this server`);
    return p;
  }

  redirectUri(id: string): string {
    return `${this.config.publicUrl}/api/auth/oidc/${encodeURIComponent(id)}/callback`;
  }

  returnAllowed(url: string): boolean {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return true;
    return [`${this.config.publicUrl}/`, ...this.config.oidcReturnUrls].some((prefix) => url.startsWith(prefix));
  }

  private async getJson<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await this.fetchFn(url, init);
    const text = await res.text();
    if (!res.ok) throw new HttpError(502, 'oidc_provider_error', `The sign-in provider answered ${res.status} for ${new URL(url).pathname}: ${text.slice(0, 300)}`);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new HttpError(502, 'oidc_provider_error', `The sign-in provider sent something that is not JSON from ${url}`);
    }
  }

  private async doc(p: OidcProviderConfig): Promise<Discovery> {
    const cached = this.discovery.get(p.id);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.doc;
    const doc = await this.getJson<Discovery>(`${p.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`);
    for (const k of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
      if (typeof doc[k] !== 'string') throw new HttpError(502, 'oidc_provider_error', `The provider's discovery document has no ${k}`);
    }
    this.discovery.set(p.id, { doc, at: Date.now() });
    return doc;
  }

  private async keys(uri: string, refresh: boolean): Promise<Jwk[]> {
    const cached = this.jwks.get(uri);
    if (cached && !refresh && Date.now() - cached.at < CACHE_MS) return cached.keys;
    const { keys } = await this.getJson<{ keys: Jwk[] }>(uri);
    this.jwks.set(uri, { keys: Array.isArray(keys) ? keys : [], at: Date.now() });
    return this.jwks.get(uri)!.keys;
  }

  /**
   * The provider's sign-in URL. Remembers state, nonce and PKCE verifier for the callback.
   * `pollHash`: an app sign-in (startForApp) that the callback finishes in the database.
   */
  async start(providerId: string, returnTo: string, pollHash?: string): Promise<string> {
    const p = this.provider(providerId);
    if (!this.returnAllowed(returnTo)) {
      throw new HttpError(400, 'bad_return_url', 'returnTo must be http://127.0.0.1 or localhost, or a URL under this server');
    }
    const doc = await this.doc(p);
    const state = newToken();
    const nonce = newToken(16);
    const verifier = randomBytes(32).toString('base64url');
    await this.db.query(
      `insert into oidc_states (state_hash, provider, nonce, verifier, return_to, expires_at, poll_hash) values ($1, $2, $3, $4, $5, now() + interval '${STATE_MINUTES} minutes', $6)`,
      [tokenHash(state), p.id, nonce, verifier, returnTo, pollHash ?? null],
    );
    await this.db.query('delete from oidc_states where expires_at < now()');
    const url = new URL(doc.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', p.clientId);
    url.searchParams.set('redirect_uri', this.redirectUri(p.id));
    url.searchParams.set('scope', p.scopes ?? 'openid email profile');
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', sha256base64url(verifier));
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  }

  /**
   * The provider sent the browser back. Returns where to send it next and who
   * signed in. Errors that happen after the state is known carry its returnTo.
   */
  async callback(
    providerId: string,
    query: Record<string, string | undefined>,
  ): Promise<{ returnTo: string; pollHash?: string; claims?: OidcClaims; error?: string }> {
    const p = this.provider(providerId);
    if (!query.state) throw new HttpError(400, 'oidc_state', 'The sign-in came back without its state');
    const rows = await this.db.query<{ nonce: string; verifier: string; return_to: string; provider: string; poll_hash: string | null }>(
      'delete from oidc_states where state_hash = $1 and expires_at > now() returning nonce, verifier, return_to, provider, poll_hash',
      [tokenHash(query.state)],
    );
    const found = rows[0];
    if (!found || found.provider !== p.id) throw new HttpError(400, 'oidc_state', 'This sign-in expired or was already used. Start again.');
    const st = { ...found, ...(found.poll_hash ? { pollHash: found.poll_hash } : {}) };
    const fail = (error: string) => ({ returnTo: st.return_to, pollHash: st.pollHash, error });
    if (query.error) return fail(query.error_description || query.error);
    if (!query.code) return fail('The provider sent no code');

    const doc = await this.doc(p);
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: query.code, redirect_uri: this.redirectUri(p.id), code_verifier: st.verifier });
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    const methods = doc.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    if (p.clientSecret && methods.includes('client_secret_basic')) {
      const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, '+');
      headers.authorization = `Basic ${Buffer.from(`${enc(p.clientId)}:${enc(p.clientSecret)}`).toString('base64')}`;
    } else {
      form.set('client_id', p.clientId);
      if (p.clientSecret) form.set('client_secret', p.clientSecret);
    }
    const tokens = await this.getJson<{ id_token?: string }>(doc.token_endpoint, { method: 'POST', headers, body: form.toString() });
    if (!tokens.id_token) return fail('The provider sent no ID token');

    let claims: Record<string, unknown>;
    try {
      claims = await verifyJwtSignature(tokens.id_token, (refresh) => this.keys(doc.jwks_uri, refresh));
      this.checkClaims(claims, doc, p, st.nonce);
    } catch (err) {
      return fail((err as Error).message);
    }
    return {
      returnTo: st.return_to,
      pollHash: st.pollHash,
      claims: {
        provider: p.id,
        subject: String(claims.sub),
        email: typeof claims.email === 'string' ? claims.email : typeof claims.preferred_username === 'string' && claims.preferred_username.includes('@') ? claims.preferred_username : undefined,
        // Only an explicit "verified" lets a sign-in join an existing account with that email.
        emailVerified: claims.email_verified === true || claims.email_verified === 'true',
        name: typeof claims.name === 'string' ? claims.name : undefined,
      },
    };
  }

  private checkClaims(c: Record<string, unknown>, doc: Discovery, p: OidcProviderConfig, nonce: string): void {
    // Microsoft's multi-tenant documents say "{tenantid}"; the token says which tenant.
    const issuer = doc.issuer.replace('{tenantid}', String(c.tid ?? ''));
    if (c.iss !== issuer) throw new Error(`The ID token is from ${String(c.iss)}, not ${issuer}`);
    const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (!aud.includes(p.clientId)) throw new Error('The ID token is for another application');
    if (aud.length > 1 && c.azp !== undefined && c.azp !== p.clientId) throw new Error('The ID token was issued to another application');
    const now = Date.now() / 1000;
    if (typeof c.exp !== 'number' || c.exp < now - 60) throw new Error('The ID token has expired');
    if (typeof c.iat === 'number' && c.iat > now + 300) throw new Error('The ID token is from the future; check the server clock');
    if (c.nonce !== nonce) throw new Error('The ID token does not belong to this sign-in (nonce)');
    if (typeof c.sub !== 'string' || !c.sub) throw new Error('The ID token has no subject');
  }

  /** One-time code that finishes the sign-in (2 minutes). */
  async issueLoginCode(userId: string): Promise<string> {
    const code = newToken();
    await this.db.query(`insert into oidc_logins (code_hash, user_id, expires_at) values ($1, $2, now() + interval '2 minutes')`, [tokenHash(code), userId]);
    await this.db.query('delete from oidc_logins where expires_at < now()');
    return code;
  }

  async redeemLoginCode(code: string): Promise<string> {
    const rows = await this.db.query<{ user_id: string }>('delete from oidc_logins where code_hash = $1 and expires_at > now() returning user_id', [tokenHash(code)]);
    if (!rows[0]) throw new HttpError(400, 'bad_code', 'This sign-in code expired or was already used');
    return rows[0].user_id;
  }

  /** For tests: the token's claims without checking anything. */
  static peek(token: string) {
    return decodeJwt(token).payload;
  }
}
