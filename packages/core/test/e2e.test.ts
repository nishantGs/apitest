import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
// @ts-expect-error plain JS module without types
import { createDemoServer } from '../../../examples/demo-server.mjs';
import { loadCollection, flattenRequests, saveRequest, createCollection } from '../src/collection.js';
import { runCollection, runRequest } from '../src/runner.js';
import { VariableScope } from '../src/variables.js';

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createDemoServer();
  await new Promise<void>((r) => server.listen(0, r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const demoDir = path.resolve(__dirname, '../../../examples/demo-collection');

describe('example collection', () => {
  it('loads in the right order with folders and environments', async () => {
    const col = await loadCollection(demoDir);
    expect(col.errors).toEqual([]);
    expect(col.name).toBe('Demo API');
    expect(col.environments.map((e) => e.name)).toEqual(['local']);
    expect(flattenRequests(col.items).map((r) => r.request.name)).toEqual([
      'Login', 'Create user', 'Get user', 'List users', 'Delete user',
    ]);
    expect(flattenRequests(col.items, 'users')).toHaveLength(4);
    expect(flattenRequests(col.items, '.\\users\\')).toHaveLength(4);
  });

  it('runs end to end, chaining extracted variables', async () => {
    const col = await loadCollection(demoDir);
    const summary = await runCollection(col, { environment: 'local', overrides: { baseUrl } });
    const failures = summary.results.flatMap((r) => [r.error, ...r.assertions.filter((a) => !a.passed).map((a) => a.message)]).filter(Boolean);
    expect(failures).toEqual([]);
    expect(summary.passed).toBe(true);
    expect(summary.totals).toMatchObject({ requests: 5, failedRequests: 0 });
    expect(summary.results[0].extracted.token).toBe('demo-token-123');
    // collection-level bearer auth was inherited by later requests
    expect(summary.results[1].request.headers.Authorization).toBe('Bearer demo-token-123');
  });

  it('reports failures and honours bail', async () => {
    const col = await loadCollection(demoDir);
    const summary = await runCollection(col, { environment: 'local', overrides: { baseUrl, password: 'wrong' }, bail: true });
    expect(summary.passed).toBe(false);
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0].response?.status).toBe(401);
  });

  it('errors on unknown environments and folders', async () => {
    const col = await loadCollection(demoDir);
    await expect(runCollection(col, { environment: 'prod' })).rejects.toThrow(/not found/);
    await expect(runCollection(col, { folder: 'nope' })).rejects.toThrow(/No requests/);
  });
});

describe('executor', () => {
  const scope = () => new VariableScope({}, { baseUrl: '' });

  it('sends form, text, multipart, query and api key auth', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'apitest-'));
    await writeFile(path.join(dir, 'hello.txt'), 'file-content');
    const s = scope();
    s.set('baseUrl', baseUrl);

    const form = await runRequest(
      { name: 'f', method: 'POST', url: '{{baseUrl}}/echo', body: { type: 'form', fields: { a: '1', b: 'x y' } } },
      { scope: s },
    );
    expect((form.response!.json as any).body).toBe('a=1&b=x+y');
    expect((form.response!.json as any).headers['content-type']).toContain('x-www-form-urlencoded');

    const text = await runRequest(
      { name: 't', method: 'PUT', url: '{{baseUrl}}/echo', body: { type: 'text', content: '<a/>', contentType: 'application/xml' } },
      { scope: s },
    );
    expect((text.response!.json as any).headers['content-type']).toBe('application/xml');

    const mp = await runRequest(
      { name: 'm', method: 'POST', url: '{{baseUrl}}/echo', body: { type: 'multipart', fields: { title: 'hi' }, files: { doc: 'hello.txt' } } },
      { scope: s, root: dir },
    );
    const echoed = mp.response!.json as any;
    expect(echoed.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(echoed.body).toContain('file-content');
    expect(echoed.body).toContain('filename="hello.txt"');

    const key = await runRequest(
      { name: 'k', method: 'GET', url: '{{baseUrl}}/echo?x=1', params: { y: '2' }, auth: { type: 'apikey', key: 'api_key', value: 'K', in: 'query' } },
      { scope: s },
    );
    expect((key.response!.json as any).query).toEqual({ x: '1', y: '2', api_key: 'K' });

    const basic = await runRequest(
      { name: 'b', method: 'GET', url: '{{baseUrl}}/echo', auth: { type: 'basic', username: 'u', password: 'p' } },
      { scope: s },
    );
    expect((basic.response!.json as any).headers.authorization).toBe('Basic ' + Buffer.from('u:p').toString('base64'));
  });

  it('times out and reports connection errors', async () => {
    const s = scope();
    const slow = await runRequest({ name: 's', method: 'GET', url: `${baseUrl}/slow?ms=500`, timeoutMs: 50 }, { scope: s });
    expect(slow.error).toMatch(/timed out after 50 ms/);
    const refused = await runRequest({ name: 'r', method: 'GET', url: 'http://127.0.0.1:1/' }, { scope: s });
    expect(refused.error).toMatch(/Connection refused/);
    expect(refused.passed).toBe(false);
  }, 15_000); // Windows retries refused localhost connections for ~2 s

  it('flags unresolved variables', async () => {
    const r = await runRequest({ name: 'u', method: 'GET', url: `${baseUrl}/echo?t={{missing}}` }, { scope: scope() });
    expect(r.unresolved).toEqual(['missing']);
  });
});

describe('saving', () => {
  it('creates a collection and reloads saved requests', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'apitest-col-'));
    await createCollection(dir, 'Saved');
    await saveRequest(dir, 'auth/01-login.yaml', { name: 'Login', method: 'POST', url: '{{baseUrl}}/login', body: { type: 'json', content: { a: 1 } } });
    await writeFile(path.join(dir, 'broken.yaml'), 'method: GET\n');
    const col = await loadCollection(dir);
    expect(col.name).toBe('Saved');
    expect(flattenRequests(col.items)[0].path).toBe('auth/01-login.yaml');
    expect(col.errors).toEqual([{ path: 'broken.yaml', message: '"url" is required' }]);
  });
});
