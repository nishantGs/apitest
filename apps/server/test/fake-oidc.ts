import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A tiny OpenID Connect provider for tests: discovery, JWKS, an authorize
 * endpoint that signs in at once as `user`, and a token endpoint that checks
 * the client secret and PKCE and returns an RS256-signed ID token.
 */
export interface FakeOidc {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Who "signs in" next. */
  user: { sub: string; email?: string; email_verified?: boolean; name?: string };
  /** Change the ID token's claims before signing (to test the server's checks). */
  tamper?: (claims: Record<string, unknown>) => void;
  close(): Promise<void>;
}

export async function startFakeOidc(): Promise<FakeOidc> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, { nonce: string; redirectUri: string; challenge: string; clientId: string }>();
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

  const fake: FakeOidc = {
    issuer: '',
    clientId: 'apitest-client',
    clientSecret: 'apitest-secret',
    user: { sub: 'user-1', email: 'ada@example.com', email_verified: true, name: 'Ada' },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };

  const server: Server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, fake.issuer);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer: fake.issuer,
        authorization_endpoint: `${fake.issuer}/authorize`,
        token_endpoint: `${fake.issuer}/token`,
        jwks_uri: `${fake.issuer}/jwks`,
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
      });
    }
    if (url.pathname === '/jwks') return json(200, { keys: [jwk] });
    if (url.pathname === '/authorize') {
      const p = url.searchParams;
      if (p.get('client_id') !== fake.clientId || p.get('code_challenge_method') !== 'S256') return json(400, { error: 'invalid_request' });
      const code = randomBytes(8).toString('hex');
      codes.set(code, { nonce: p.get('nonce')!, redirectUri: p.get('redirect_uri')!, challenge: p.get('code_challenge')!, clientId: p.get('client_id')! });
      const back = new URL(p.get('redirect_uri')!);
      back.searchParams.set('code', code);
      back.searchParams.set('state', p.get('state')!);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      const [id, secret] = basic ? Buffer.from(basic, 'base64').toString().split(':').map(decodeURIComponent) : [];
      if (id !== fake.clientId || secret !== fake.clientSecret) return json(401, { error: 'invalid_client' });
      const pending = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      if (!pending || pending.redirectUri !== form.get('redirect_uri')) return json(400, { error: 'invalid_grant' });
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (challenge !== pending.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE' });
      const now = Math.floor(Date.now() / 1000);
      const claims: Record<string, unknown> = { iss: fake.issuer, aud: pending.clientId, iat: now, exp: now + 300, nonce: pending.nonce, ...fake.user };
      fake.tamper?.(claims);
      const head = b64({ alg: 'RS256', kid: 'test-key', typ: 'JWT' });
      const body = b64(claims);
      const sig = sign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url');
      return json(200, { access_token: 'at', token_type: 'Bearer', id_token: `${head}.${body}.${sig}` });
    }
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
