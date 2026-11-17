// A tiny in-memory API used by the example collection and the tests.
// Run: node examples/demo-server.mjs   (listens on http://localhost:4010)
import http from 'node:http';
import { fileURLToPath } from 'node:url';

export function createDemoServer() {
  const users = new Map();
  let nextId = 1;
  const TOKEN = 'demo-token-123';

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
