import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { flattenRequests, loadCollection } from '../src/collection.js';
import { runCollection } from '../src/runner.js';
import { SAMPLE_COLLECTION_NAME, writeSampleCollection } from '../src/sample.js';

/** Just enough of httpbin.org for the sample: /get, /post, /headers, /bearer. */
function fakeHttpbin(): Server {
  return http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url!, 'http://x');
    // httpbin echoes header names in canonical case.
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.replace(/(^|-)\w/g, (m) => m.toUpperCase()), v]));
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/get') return json(200, { args: Object.fromEntries(url.searchParams), headers });
    if (url.pathname === '/post') return json(200, { json: raw ? JSON.parse(raw) : null, headers });
    if (url.pathname === '/headers') return json(200, { headers });
    if (url.pathname === '/bearer') {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      return token ? json(200, { authenticated: true, token }) : json(401, {});
    }
    json(404, {});
  });
}

let server: Server;
let baseUrl: string;
beforeAll(async () => {
  server = fakeHttpbin();
  await new Promise<void>((r) => server.listen(0, r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('sample collection (first-run onboarding)', () => {
  it('is written with an environment, a folder with auth, scripts and no secret in shared files', async () => {
    const root = path.join(await mkdtemp(path.join(tmpdir(), 'apitest-sample-')), 'sample');
    await writeSampleCollection(root);
    const col = await loadCollection(root);
    expect(col.errors).toEqual([]);
    expect(col.name).toBe(SAMPLE_COLLECTION_NAME);
    expect(col.description).toMatch(/Ctrl\+Enter/);
    expect(col.environments.map((e) => e.name)).toEqual(['httpbin']);
    expect(flattenRequests(col.items).map((i) => i.request.name)).toEqual(['Get with params', 'Post JSON', 'Scripts', 'Bearer token']);
    const env = await readFile(path.join(root, 'environments', 'httpbin.yaml'), 'utf8');
    expect(env).not.toContain('sample-token-123');
    expect(await readFile(path.join(root, '.apitest', 'local.yaml'), 'utf8')).toContain('sample-token-123');
    await expect(writeSampleCollection(root)).rejects.toThrow(/not empty/);
  });

  it('runs green (against a stand-in for httpbin.org)', async () => {
    const root = path.join(await mkdtemp(path.join(tmpdir(), 'apitest-sample-')), 'sample');
    await writeSampleCollection(root);
    const summary = await runCollection(await loadCollection(root), { environment: 'httpbin', overrides: { baseUrl } });
    const failures = summary.results.flatMap((r) => [r.error, ...r.assertions.filter((a) => !a.passed).map((a) => a.message)]).filter(Boolean);
    expect(failures).toEqual([]);
    expect(summary.totals.requests).toBe(4);
    const scripts = summary.results[2];
    // The id extracted by "Post JSON" travels on as the header the pre script sets.
    expect(scripts.request.headers['X-Request-Id']).toBe(summary.results[1].extracted.sentId);
    expect(scripts.logs?.[0].message).toMatch(/^Request id: /);
    expect(summary.results[3].request.headers.Authorization).toBe('Bearer sample-token-123');
  });
});
