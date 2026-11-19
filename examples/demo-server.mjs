// A tiny in-memory API used by the example collection and the tests.
// Run: node examples/demo-server.mjs   (listens on http://localhost:4010)
import http from 'node:http';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * A small but valid PDF. It includes the usual binary marker line and every
 * byte value 0-255, so any text conversion would visibly corrupt it.
 */
export function demoPdf() {
  const text = (s) => Buffer.from(s, 'latin1');
  const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const content = 'BT /F1 24 Tf 72 720 Td (apitest demo) Tj ET';
  return Buffer.concat([
    text('%PDF-1.4\n%'),
    Buffer.from([0xe2, 0xe3, 0xcf, 0xd3]),
    text('\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n'),
    text('2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n'),
    text('3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n'),
    text(`4 0 obj << /Length ${content.length} >> stream\n${content}\nendstream endobj\n`),
    text('5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n'),
    text('6 0 obj << /Length 256 >> stream\n'),
    all,
    text('\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n'),
  ]);
}

/** Credentials and keys the demo endpoints accept (see the routes below). */
export const DEMO = {
  clientId: 'demo-client',
  clientSecret: 'demo-secret',
  signingKey: 'demo-signing-key',
};

/**
 * @param {{ tokenTtlSeconds?: number }} [options] tokenTtlSeconds: lifetime of
 *   OAuth2 access tokens (default 3600), so tests can watch tokens expire.
 */
export function createDemoServer(options = {}) {
  const users = new Map();
  let nextId = 1;
  const TOKEN = 'demo-token-123';
  const ttl = options.tokenTtlSeconds ?? 3600;
  // OAuth2 state: issued access tokens (-> expiry), refresh tokens, pending codes.
  const accessTokens = new Map();
  const refreshTokens = new Set();
  const codes = new Map();
  let tokenCount = 0;
  const sessions = new Set();
  /** /flaky: requests seen per key. */
  const flaky = new Map();
  const issueToken = (withRefresh) => {
    const access = `at-${++tokenCount}-${randomBytes(6).toString('hex')}`;
    accessTokens.set(access, Date.now() + ttl * 1000);
    const out = { access_token: access, token_type: 'Bearer', expires_in: ttl };
    if (withRefresh) {
      const refresh = `rt-${randomBytes(8).toString('hex')}`;
      refreshTokens.add(refresh);
      out.refresh_token = refresh;
    }
    return out;
  };
  const cookies = (req) =>
    Object.fromEntries((req.headers.cookie ?? '').split(';').map((p) => p.trim().split('=')).filter((kv) => kv[0]).map(([k, ...v]) => [k, v.join('=')]));

  const send = (res, status, data, headers = {}) => {
    const body = data === undefined ? '' : typeof data === 'string' ? data : JSON.stringify(data);
    res.writeHead(status, {
      ...(data !== undefined && typeof data !== 'string' ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    });
    res.end(body);
  };

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let json;
    try { json = raw ? JSON.parse(raw) : undefined; } catch { json = undefined; }

    const authed = req.headers.authorization === `Bearer ${TOKEN}`;
    const p = url.pathname;

    if (p === '/echo') {
      return send(res, 200, {
        method: req.method,
        query: Object.fromEntries(url.searchParams),
        headers: req.headers,
        body: raw,
        json,
      });
    }
    if (p === '/files/report.pdf') {
      const pdf = demoPdf();
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': pdf.length,
        'Content-Disposition': 'attachment; filename="quarterly report.pdf"',
      });
      return res.end(pdf);
    }
    // ----- OAuth 2.0 -----
    if (p === '/oauth/token' && req.method === 'POST') {
      const form = new URLSearchParams(raw);
      let clientId = form.get('client_id');
      let secret = form.get('client_secret');
      const basic = /^Basic (.+)$/i.exec(req.headers.authorization ?? '');
      if (basic) {
        const [id, s] = Buffer.from(basic[1], 'base64').toString('utf8').split(':').map((x) => decodeURIComponent(x.replace(/\+/g, ' ')));
        clientId = id;
        secret = s;
      }
      if (clientId !== DEMO.clientId) return send(res, 401, { error: 'invalid_client', error_description: 'Unknown client' });
      const grant = form.get('grant_type');
      if (grant === 'client_credentials') {
        if (secret !== DEMO.clientSecret) return send(res, 401, { error: 'invalid_client', error_description: 'Wrong client secret' });
        return send(res, 200, { ...issueToken(false), scope: form.get('scope') ?? '' });
      }
      if (grant === 'authorization_code') {
        const pending = codes.get(form.get('code'));
        codes.delete(form.get('code'));
        if (!pending) return send(res, 400, { error: 'invalid_grant', error_description: 'Unknown or used code' });
        if (pending.redirectUri !== form.get('redirect_uri')) return send(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
        if (pending.challenge) {
          const verifier = form.get('code_verifier') ?? '';
          if (createHash('sha256').update(verifier).digest('base64url') !== pending.challenge) {
            return send(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
          }
        } else if (secret !== DEMO.clientSecret) {
          return send(res, 401, { error: 'invalid_client', error_description: 'Wrong client secret' });
        }
        return send(res, 200, issueToken(true));
      }
      if (grant === 'refresh_token') {
        if (!refreshTokens.has(form.get('refresh_token'))) return send(res, 400, { error: 'invalid_grant', error_description: 'Unknown refresh token' });
        return send(res, 200, issueToken(false));
      }
      return send(res, 400, { error: 'unsupported_grant_type' });
    }
    if (p === '/oauth/authorize') {
      // Signs in at once (no login form) and sends the code back.
      const redirectUri = url.searchParams.get('redirect_uri');
      if (!redirectUri || url.searchParams.get('client_id') !== DEMO.clientId) return send(res, 400, 'Bad authorization request');
      const code = `code-${randomBytes(8).toString('hex')}`;
      codes.set(code, { redirectUri, challenge: url.searchParams.get('code_challenge') });
      const back = new URL(redirectUri);
      back.searchParams.set('code', code);
      if (url.searchParams.get('state')) back.searchParams.set('state', url.searchParams.get('state'));
      return send(res, 302, undefined, { Location: back.toString() });
    }
    if (p === '/oauth/me') {
      const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
      const expires = token && accessTokens.get(token);
      if (!expires) return send(res, 401, { error: 'invalid_token' });
      if (expires < Date.now()) return send(res, 401, { error: 'invalid_token', error_description: 'The access token expired' });
      return send(res, 200, { client: DEMO.clientId, token, tokensIssued: tokenCount });
    }

    // ----- Cookie login -----
    if (p === '/cookie/login' && req.method === 'POST') {
      if (json?.username !== 'admin' || json?.password !== 'secret') return send(res, 401, { error: 'Invalid credentials' });
      const session = randomBytes(8).toString('hex');
      sessions.add(session);
      // Set the cookie on the redirect itself, like most login forms do.
      return send(res, 303, undefined, { 'Set-Cookie': `session=${session}; Path=/; HttpOnly`, Location: '/cookie/me' });
    }
    if (p === '/cookie/me') {
      if (!sessions.has(cookies(req).session)) return send(res, 401, { error: 'Not logged in' });
      return send(res, 200, { user: 'admin' });
    }
    if (p === '/cookie/logout' && req.method === 'POST') {
      sessions.delete(cookies(req).session);
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'session=; Path=/; Max-Age=0' });
    }

    // ----- HMAC-signed requests -----
    if (p === '/signed' && req.method === 'POST') {
      // X-Signature = hex HMAC-SHA256 of "<X-Timestamp>.<body>" with the signing key.
      const ts = req.headers['x-timestamp'] ?? '';
      const expected = createHmac('sha256', DEMO.signingKey).update(`${ts}.${raw}`).digest('hex');
      if (!ts || req.headers['x-signature'] !== expected) return send(res, 401, { error: 'Bad signature' });
      return send(res, 200, { ok: true, verified: true });
    }

    // ----- Redirects -----
    if (p === '/redirect') {
      const to = url.searchParams.get('to') ?? '/echo';
      return send(res, Number(url.searchParams.get('status') ?? 302), undefined, { Location: to });
    }

    // Fails `fail` times per `key` with `status` (default 503), then answers 200. For retry tests.
    if (p === '/flaky') {
      const key = url.searchParams.get('key') ?? 'default';
      const fail = Number(url.searchParams.get('fail') ?? 2);
      const seen = (flaky.get(key) ?? 0) + 1;
      flaky.set(key, seen);
      if (seen <= fail) return send(res, Number(url.searchParams.get('status') ?? 503), { error: 'Try again', attempt: seen });
      return send(res, 200, { ok: true, attempts: seen });
    }
    if (p === '/slow') {
      await new Promise((r) => setTimeout(r, Number(url.searchParams.get('ms') ?? 500)));
      return send(res, 200, { ok: true });
    }
    if (p === '/auth/login' && req.method === 'POST') {
      if (json?.username === 'admin' && json?.password === 'secret') return send(res, 200, { token: TOKEN, expiresIn: 3600 });
      return send(res, 401, { error: 'Invalid credentials' });
    }
    if (p.startsWith('/users')) {
      if (!authed) return send(res, 401, { error: 'Unauthorized' });
      const id = p.split('/')[2];
      if (!id && req.method === 'GET') return send(res, 200, { data: [...users.values()], total: users.size });
      if (!id && req.method === 'POST') {
        if (!json?.name || !json?.email) return send(res, 400, { error: 'name and email are required' });
        const user = { id: nextId++, name: json.name, email: json.email, createdAt: new Date().toISOString() };
        users.set(String(user.id), user);
        return send(res, 201, user, { Location: `/users/${user.id}` });
      }
      const user = users.get(id);
      if (!user) return send(res, 404, { error: 'User not found' });
      if (req.method === 'GET') return send(res, 200, user);
      if (req.method === 'DELETE') { users.delete(id); return send(res, 204); }
    }
    return send(res, 404, { error: 'Not found' });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 4010);
  createDemoServer().listen(port, () => console.log(`Demo API on http://localhost:${port}`));
}
