import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
// @ts-expect-error plain JS module without types
import { createDemoServer, DEMO } from '../../../examples/demo-server.mjs';
import { runScript, type ScriptInput } from '../src/scripts/sandbox.js';
import { scriptChainFor } from '../src/scripts/chain.js';
import { buildScope, runCollection, runRequest } from '../src/runner.js';
import { VariableScope } from '../src/variables.js';
import { loadCollection, saveRequest } from '../src/collection.js';
import type { Collection, FolderItem } from '../src/types.js';

let server: Server;
let base: string;
beforeAll(async () => {
  server = createDemoServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));

const input = (over: Partial<ScriptInput> = {}): ScriptInput => ({
  phase: 'post',
  source: 'request',
  variables: { userId: 7 },
  environment: { region: 'eu' },
  collection: {},
  request: { method: 'POST', url: 'http://x.test/a', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' },
  response: { status: 201, statusText: 'Created', headers: { 'content-type': 'application/json', location: '/users/7' }, body: '{"id":7,"name":"Ram","tags":["a","b"],"meta":{"v":1}}', timeMs: 12 },
  ...over,
});

describe('sandbox: the at API', () => {
  it('runs tests with every matcher, and reports failures with a message', async () => {
    const r = await runScript(
      `
      const body = at.response.json();
      at.test('status', () => at.expect(at.response.status).toBe(201));
      at.test('equal', () => at.expect(body.tags).toEqual(['a', 'b']));
      at.test('contain', () => { at.expect(body.name).toContain('Ra'); at.expect(body.tags).toContain('b'); });
      at.test('match', () => at.expect(at.response.header('Location')).toMatch(/^\\/users\\/\\d+$/));
      at.test('compare', () => { at.expect(at.response.timeMs).toBeLessThan(100); at.expect(body.id).toBeGreaterThan(1); });
      at.test('property', () => { at.expect(body).toHaveProperty('meta.v', 1); at.expect(body).toHaveProperty('tags[1]'); });
      at.test('types', () => { at.expect(body.tags).toBeType('array'); at.expect(null).toBeType('null'); });
      at.test('not', () => at.expect(body.id).not.toBe(8));
      at.test('fails', () => at.expect(body.id).toBe(8));
      at.test('throws', () => { throw new Error('custom'); });
      `,
      input(),
    );
    expect(r.error).toBeUndefined();
    expect(r.tests.filter((t) => t.passed).map((t) => t.name)).toEqual(['status', 'equal', 'contain', 'match', 'compare', 'property', 'types', 'not']);
    expect(r.tests.find((t) => t.name === 'fails')).toEqual({ name: 'fails', passed: false, error: 'expected 7 to be 8' });
    expect(r.tests.find((t) => t.name === 'throws')?.error).toBe('custom');
  });

  it('reads and sets variables at each level', async () => {
    const r = await runScript(
      `
      console.log(at.variables.get('userId'), at.environment.get('region'), at.variables.replaceIn('/users/{{userId}}/{{nope}}'));
      at.variables.set('next', at.response.json().id + 1);
      at.environment.set('token', 'abc');
      at.collection.set('count', 3);
      console.log(at.variables.get('token'), at.variables.get('next'));
      `,
      input(),
    );
    expect(r.logs.map((l) => l.message)).toEqual(['7 eu /users/7/{{nope}}', 'abc 8']);
    expect(r.variables).toEqual({ next: 8 });
    expect(r.environment).toEqual({ token: 'abc' });
    expect(r.collection).toEqual({ count: '3' });
  });

  it('has crypto, base64 and uuid helpers that match Node', async () => {
    const r = await runScript(
      `console.log(at.crypto.hmacSha256('key', 'msg'), at.crypto.sha256('abc'), at.crypto.hmacSha256('key', 'msg', 'base64'), at.base64.encode('héllo'), at.base64.decode('aMOpbGxv'), at.uuid());`,
      input(),
    );
    const [hmac, sha, hmac64, b64, decoded, uuid] = r.logs[0].message.split(' ');
    expect(hmac).toBe(createHmac('sha256', 'key').update('msg').digest('hex'));
    expect(sha).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hmac64).toBe(createHmac('sha256', 'key').update('msg').digest('base64'));
    expect([b64, decoded]).toEqual(['aMOpbGxv', 'héllo']);
    expect(uuid).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('has SHA-512 and HMAC-SHA512 helpers that match Node', async () => {
    const r = await runScript(
      `console.log(at.crypto.hmacSha512('key', 'msg'), at.crypto.sha512('abc'), at.crypto.hmacSha512('key', 'msg', 'base64'));`,
      input(),
    );
    const [hmac, sha, hmac64] = r.logs[0].message.split(' ');
    expect(hmac).toBe(createHmac('sha512', 'key').update('msg').digest('hex'));
    expect(sha).toBe(createHash('sha512').update('abc').digest('hex'));
    expect(hmac64).toBe(createHmac('sha512', 'key').update('msg').digest('base64'));
  });

  it('has no access to the file system, network, process or timers', async () => {
    const r = await runScript(`console.log(typeof require, typeof process, typeof fetch, typeof XMLHttpRequest, typeof setTimeout, typeof globalThis.std, typeof globalThis.os);`, input());
    expect(r.logs[0].message).toBe('undefined undefined undefined undefined undefined undefined undefined');
  });

  it('reports syntax errors and exceptions with the line', async () => {
    expect((await runScript('const x = ;', input())).error).toMatch(/SyntaxError.*line 1/);
    expect((await runScript('\n\nnull.boom', input())).error).toMatch(/line 3/);
  });

  it('stops an endless loop at 5 s', async () => {
    const t0 = Date.now();
    const r = await runScript('while (true) {}', input());
    const took = Date.now() - t0;
    expect(r.error).toBe('Script stopped: it ran longer than 5 s (an endless loop?)');
    expect(took).toBeGreaterThanOrEqual(4900);
    expect(took).toBeLessThan(7000);
  }, 15_000);

  it('stops a script that uses too much memory', async () => {
    const r = await runScript('const a = []; while (true) a.push(new Array(1000000).fill(1.5));', input());
    expect(r.error).toBe('Script stopped: it used more than 64 MB of memory');
  }, 15_000);
});

describe('scripts around a request', () => {
  it('signs a request in a pre script (HMAC) and the server accepts it', async () => {
    const pre = `
      const ts = String(1700000000);
      at.request.headers['X-Timestamp'] = ts;
      at.variables.set('signature', at.crypto.hmacSha256(at.variables.get('signingKey'), ts + '.' + at.request.body));
    `;
    const r = await runRequest(
      { name: 'signed', method: 'POST', url: `${base}/signed`, headers: { 'X-Signature': '{{signature}}' }, body: { type: 'json', content: { amount: 5 } } },
      { scope: new VariableScope({}, { signingKey: DEMO.signingKey }), scripts: { pre: [{ source: 'request', code: pre }], post: [] } },
    );
    expect(r.error).toBeUndefined();
    expect(r.response?.status).toBe(200);
    expect(r.unresolved).toEqual([]); // {{signature}} was resolved after the script set it
    expect(r.request.headers['X-Timestamp']).toBe('1700000000');
  });

  it('counts post-script tests toward pass/fail', async () => {
    const run = (code: string) =>
      runRequest({ name: 'echo', method: 'GET', url: `${base}/echo` }, { scope: new VariableScope({}), scripts: { pre: [], post: [{ source: 'request', code }] } });
    const ok = await run(`at.test('ok', () => at.expect(at.response.status).toBe(200));`);
    expect(ok.passed).toBe(true);
    expect(ok.assertions).toEqual([{ assertion: { target: 'script', path: 'ok', op: 'exists', expected: true }, passed: true, actual: undefined, message: 'ok' }]);
    const bad = await run(`at.test('is 404', () => at.expect(at.response.status).toBe(404));`);
    expect(bad.passed).toBe(false);
    expect(bad.assertions[0].message).toBe('is 404: expected 200 to be 404');
    const broken = await run(`at.response.json().nope.deeper`);
    expect(broken.passed).toBe(false);
    expect(broken.assertions[0].message).toMatch(/^Post-response script \(request\) failed: /);
  });

  it('does not send when a pre script fails', async () => {
    const r = await runRequest({ name: 'x', method: 'GET', url: `${base}/echo` }, { scope: new VariableScope({}), scripts: { pre: [{ source: 'folder Users', code: 'throw new Error("no key")' }], post: [] } });
    expect(r.error).toBe('Pre-request script (folder Users) failed: no key (line 1)');
    expect(r.response).toBeUndefined();
    expect(r.logs?.[0]).toMatchObject({ level: 'error', source: 'folder Users pre' });
  });

  it('runs collection, folder and request scripts in order, and loads script files', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'apitest-scripts-'));
    await mkdir(path.join(root, 'scripts'));
    await writeFile(path.join(root, 'scripts', 'after.js'), "console.log('collection post (file)');");
    const folder: FolderItem = { kind: 'folder', id: 'f', name: 'Users', path: 'users', items: [], scripts: { pre: "console.log('folder pre')", post: "console.log('folder post')" } };
    const col = { root, items: [folder], scripts: { pre: "console.log('collection pre')", post: { file: 'scripts/after.js' } } } as Pick<Collection, 'root' | 'items' | 'scripts'>;
    const chain = await scriptChainFor(col, 'users/list.yaml', { scripts: { pre: "console.log('request pre')", post: "console.log('request post')" } });
    const r = await runRequest({ name: 'x', method: 'GET', url: `${base}/echo` }, { scope: new VariableScope({}), scripts: chain });
    expect(r.logs?.map((l) => l.message)).toEqual(['collection pre', 'folder pre', 'request pre', 'request post', 'folder post', 'collection post (file)']);

    const missing = await scriptChainFor({ ...col, scripts: { pre: { file: 'scripts/nope.js' } } }, undefined, {});
    expect(missing.pre[0].code).toMatch(/Script file not found: scripts\/nope.js/);
    const outside = await scriptChainFor({ ...col, scripts: { pre: { file: '../evil.js' } } }, undefined, {});
    expect(outside.pre[0].code).toMatch(/outside the collection/);
  });

  it('runs scripts from YAML in a collection run, and reports variable changes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'apitest-scripts-col-'));
    await writeFile(path.join(root, 'collection.yaml'), `formatVersion: 1\nname: Signed\nvariables:\n  - key: baseUrl\n    value: ${base}\n  - key: signingKey\n    value: ${DEMO.signingKey}\nscripts:\n  pre: |\n    at.request.headers['X-Timestamp'] = '1';\n    at.request.headers['X-Signature'] = at.crypto.hmacSha256(at.variables.get('signingKey'), '1.' + at.request.body);\n`);
    await saveRequest(root, '01-pay.yaml', {
      name: 'Pay',
      method: 'POST',
      url: '{{baseUrl}}/signed',
      body: { type: 'json', content: { amount: 5 } },
      scripts: { post: "at.test('verified', () => at.expect(at.response.json().verified).toBe(true)); at.collection.set('lastPayment', 'ok');" },
    });
    const col = await loadCollection(root);
    expect(col.errors).toEqual([]);
    const sets: string[] = [];
    const summary = await runCollection(col, { onVariableSet: (t, k, v) => void sets.push(`${t}.${k}=${v}`) });
    expect(summary.passed).toBe(true);
    expect(summary.results[0].assertions.map((a) => a.message)).toEqual(['verified']);
    expect(sets).toEqual(['collection.lastPayment=ok']);
  });

  it('script environment changes update the scope for later requests', async () => {
    const scope = buildScope({ environment: { id: 'e', name: 'e', variables: [{ key: 'token', value: 'old' }] } });
    await runRequest({ name: 'x', method: 'GET', url: `${base}/echo` }, { scope, scripts: { pre: [], post: [{ source: 'request', code: "at.environment.set('token', 'new')" }] } });
    expect(scope.get('token')).toBe('new');
    expect(scope.source('token')).toBe('environment');
  });
});
