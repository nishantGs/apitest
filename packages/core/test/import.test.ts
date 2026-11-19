import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { mkdtemp, readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDemoServer } from '../../../examples/demo-server.mjs';
import { addEnvironments, countItems, parseImport, writeImportedCollection, type ImportedItem } from '../src/importers/index.js';
import { loadCollection, flattenRequests } from '../src/collection.js';
import { runCollection } from '../src/runner.js';
import type { RequestDef } from '../src/types.js';

const fixtures = path.resolve(import.meta.dirname, '../../../examples/import');
const fixture = (f: string) => readFile(path.join(fixtures, f), 'utf8');

function requests(items: ImportedItem[]): RequestDef[] {
  return items.flatMap((i) => (i.kind === 'request' ? [i.request] : requests(i.items)));
}
const byName = (items: ImportedItem[], name: string) => requests(items).find((r) => r.name === name)!;

const postman = (item: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ info: { name: 'T', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item, ...extra });

describe('format detection', () => {
  it('recognizes each supported format', async () => {
    expect(parseImport(await fixture('demo-api.postman_collection.json')).formatLabel).toBe('Postman collection v2.1');
    expect(parseImport(await fixture('demo-api.postman_environment.json')).format).toBe('postman-environment');
    expect(parseImport(await fixture('demo-api.openapi.yaml')).formatLabel).toBe('OpenAPI 3.0.3');
    expect(parseImport(await fixture('demo-api.swagger.json')).formatLabel).toBe('Swagger 2.0');
  });

  it('accepts a byte-order mark and the Postman API wrapper', () => {
    const wrapped = '\uFEFF' + JSON.stringify({ collection: JSON.parse(postman([])) });
    expect(parseImport(wrapped).format).toBe('postman');
  });

  it('explains unsupported files', () => {
    expect(() => parseImport('')).toThrow(/empty/);
    expect(() => parseImport('{"requests": [], "order": []}')).toThrow(/v1 collection/);
    expect(() => parseImport('{"_type": "export", "resources": []}')).toThrow(/Insomnia/);
    expect(() => parseImport('{"hello": 1}')).toThrow(/Unrecognized file/);
    expect(() => parseImport('key: [unclosed')).toThrow(/neither valid JSON nor YAML/);
  });
});

describe('Postman import', () => {
  it('converts requests, folders, collection auth and variables', async () => {
    const r = parseImport(await fixture('demo-api.postman_collection.json'));
    const col = r.collection!;
    expect(col.name).toBe('Demo API (Postman)');
    expect(col.variables).toEqual({ baseUrl: 'http://localhost:4010' });
    expect(col.auth).toEqual({ type: 'bearer', token: '{{token}}' });
    expect(countItems(col.items)).toEqual({ requests: 5, folders: 1, examples: 1 });
    expect(r.warnings).toEqual([]);

    const login = byName(col.items, 'Login');
    expect(login.auth).toEqual({ type: 'none' });
    expect(login.body).toEqual({ type: 'json', content: { username: '{{username}}', password: '{{password}}' } });
  });

  it('turns common test-script lines into assertions and extracts', async () => {
    const col = parseImport(await fixture('demo-api.postman_collection.json')).collection!;
    expect(byName(col.items, 'Login').extract).toEqual({ token: '$.token' });
    const create = byName(col.items, 'Create user');
    expect(create.assert).toEqual([
      { target: 'status', op: 'equals', expected: 201 },
      { target: 'header', path: 'Location', op: 'exists', expected: true },
    ]);
    expect(create.extract).toEqual({ userId: '$.id' });
    expect(byName(col.items, 'Get user').assert).toContainEqual({ target: 'jsonpath', path: '$.name', op: 'equals', expected: 'Ram' });
    expect(byName(col.items, 'List users').assert).toEqual([{ target: 'status', op: 'in', expected: [200, 304] }]);
  });

  it('handles path variables, disabled entries and query params', async () => {
    const col = parseImport(await fixture('demo-api.postman_collection.json')).collection!;
    expect(byName(col.items, 'Get user').url).toBe('{{baseUrl}}/users/{{userId}}');
    const list = byName(col.items, 'List users');
    expect(list.url).toBe('{{baseUrl}}/users');
    expect(list.params).toEqual({ page: '1' });
    expect(byName(col.items, 'Create user').headers).toBeUndefined();
  });

  it('reads v2.0 auth objects, folder auth and other body modes', () => {
    const text = JSON.stringify({
      info: { name: 'Old', schema: 'https://schema.getpostman.com/json/collection/v2.0.0/collection.json' },
      item: [
        {
          name: 'Admin',
          auth: { type: 'basic', basic: { username: 'root', password: '{{pw}}' } },
          item: [
            { name: 'Inherits folder auth', request: { method: 'GET', url: 'https://x.test/a/:slug' } },
            {
              name: 'Form',
              request: {
                method: 'POST',
                url: 'https://x.test/form',
                auth: { type: 'apikey', apikey: { key: 'k', value: 'v', in: 'query' } },
                body: { mode: 'urlencoded', urlencoded: [{ key: 'a', value: '1' }, { key: 'b', value: '2', disabled: true }] },
              },
            },
            {
              name: 'Upload',
              request: {
                method: 'POST',
                url: 'https://x.test/up',
                body: { mode: 'formdata', formdata: [{ key: 'f', type: 'file', src: 'C:\\files\\a.png' }, { key: 't', value: 'x', type: 'text' }] },
              },
            },
            {
              name: 'GraphQL',
              request: { method: 'POST', url: 'https://x.test/gql', body: { mode: 'graphql', graphql: { query: '{ me { id } }', variables: '{"a":1}' } } },
            },
            {
              name: 'Raw with bare variable',
              request: { method: 'POST', url: 'https://x.test/raw', body: { mode: 'raw', raw: '{"id": {{id}}}', options: { raw: { language: 'json' } } } },
            },
          ],
        },
      ],
    });
    const r = parseImport(text);
    expect(r.formatLabel).toBe('Postman collection v2.0');
    const items = r.collection!.items;
    // Folder auth stays on the folder; the request inherits it at run time.
    expect(items[0]).toMatchObject({ kind: 'folder', auth: { type: 'basic', username: 'root', password: '{{pw}}' } });
    const inherits = byName(items, 'Inherits folder auth');
    expect(inherits.auth).toBeUndefined();
    expect(inherits.url).toBe('https://x.test/a/{{slug}}');
    const form = byName(items, 'Form');
    expect(form.auth).toEqual({ type: 'apikey', key: 'k', value: 'v', in: 'query' });
    expect(form.body).toEqual({ type: 'form', fields: { a: '1' } });
    expect(byName(items, 'Upload').body).toEqual({ type: 'multipart', fields: { t: 'x' }, files: { f: 'C:/files/a.png' } });
    expect(byName(items, 'GraphQL').body).toEqual({ type: 'json', content: { query: '{ me { id } }', variables: { a: 1 } } });
    // Not valid JSON until {{id}} is filled in, so it stays text but keeps the JSON content type.
    expect(byName(items, 'Raw with bare variable').body).toEqual({ type: 'text', content: '{"id": {{id}}}', contentType: 'application/json' });
    expect(r.warnings.some((w) => w.includes('File fields'))).toBe(true);
  });

  it('reports what it could not convert', () => {
    const r = parseImport(
      postman([
        {
          name: 'R',
          event: [
            { listen: 'prerequest', script: { exec: ['pm.variables.set("x", Date.now())'] } },
            { listen: 'test', script: { exec: ['pm.response.to.have.status(200);', 'console.log(pm.response.text())'] } },
          ],
          request: { method: 'GET', url: 'https://x.test/{{$randomEmail}}', auth: { type: 'digest', digest: [] } },
        },
      ]),
    );
    const w = r.warnings.join('\n');
    expect(w).toMatch(/Pre-request script in "R"/);
    expect(w).toMatch(/Test script in "R": 1 line/);
    expect(w).toMatch(/\{\{\$randomEmail\}\}/);
    expect(w).toMatch(/Auth type "digest"/);
    expect(byName(r.collection!.items, 'R').assert).toEqual([{ target: 'status', op: 'equals', expected: 200 }]);
  });

  it('imports environments with secrets', async () => {
    const r = parseImport(await fixture('demo-api.postman_environment.json'));
    expect(r.environments).toEqual([
      {
        name: 'Demo local',
        variables: [
          { key: 'baseUrl', value: 'http://localhost:4010' },
          { key: 'username', value: 'admin' },
          // Still in memory here; writing moves it to local state (tested below).
          { key: 'password', value: 'secret', secret: true },
        ],
      },
    ]);
  });
});

describe('OpenAPI import', () => {
  it('groups operations by tag and builds URLs with variables', async () => {
    const r = parseImport(await fixture('demo-api.openapi.yaml'));
    const col = r.collection!;
    expect(col.items.map((i) => (i.kind === 'folder' ? i.name : i.request.name))).toEqual(['auth', 'users', 'Echo the request']);
    expect(col.variables).toEqual({ baseUrl: 'http://localhost:4010', id: '1' });
    expect(byName(col.items, 'Get user').url).toBe('{{baseUrl}}/users/{{id}}');
    expect(byName(col.items, 'deleteUser').method).toBe('DELETE');
  });

  it('turns servers into environments', async () => {
    const r = parseImport(await fixture('demo-api.openapi.yaml'));
    expect(r.environments).toEqual([
      { name: 'Local', variables: [{ key: 'baseUrl', value: 'http://localhost:4010' }] },
      { name: 'Staging', variables: [{ key: 'baseUrl', value: 'https://demo.example.com/v1' }] },
    ]);
  });

  it('maps security schemes, including per-operation overrides', async () => {
    const r = parseImport(await fixture('demo-api.openapi.yaml'));
    expect(r.collection!.auth).toEqual({ type: 'bearer', token: '{{token}}' });
    expect(byName(r.collection!.items, 'Log in').auth).toEqual({ type: 'none' });
    expect(byName(r.collection!.items, 'List users').auth).toBeUndefined();
    expect(r.warnings).toContain('Set these variables in an environment before sending: {{token}}.');
  });

  it('builds bodies from examples and schemas, skipping readOnly and recursive fields', async () => {
    const col = parseImport(await fixture('demo-api.openapi.yaml')).collection!;
    expect(byName(col.items, 'Log in').body).toEqual({ type: 'json', content: { username: 'admin', password: 'secret' } });
    expect(byName(col.items, 'Create user').body).toEqual({ type: 'json', content: { name: 'Ram', email: 'user@example.com' } });
    const echo = byName(col.items, 'Echo the request');
    // b is optional with no example, so it is left out rather than sent as a placeholder
    expect(echo.body).toEqual({ type: 'form', fields: { a: 'one' } });
    expect(echo.headers).toEqual({ 'X-Trace': 'abc' });
  });

  it('adds parameters that are required or have an example, and status assertions', async () => {
    const col = parseImport(await fixture('demo-api.openapi.yaml')).collection!;
    const list = byName(col.items, 'List users');
    expect(list.params).toEqual({ page: '1' }); // "filter" has no example and is optional
    expect(list.assert).toEqual([{ target: 'status', op: 'equals', expected: 200 }]);
    expect(byName(col.items, 'Echo the request').assert).toEqual([
      { target: 'status', op: 'gte', expected: 200 },
      { target: 'status', op: 'lt', expected: 300 },
    ]);
  });

  it('handles Swagger 2.0', async () => {
    const r = parseImport(await fixture('demo-api.swagger.json'));
    const col = r.collection!;
    expect(col.variables).toEqual({ baseUrl: 'http://localhost:4010', id: '7' });
    expect(col.auth).toEqual({ type: 'apikey', key: 'X-API-Key', value: '{{apiKey}}', in: 'header' });
    expect(byName(col.items, 'List users').params).toEqual({ limit: '10' });
    const create = byName(col.items, 'Create user');
    expect(create.auth).toEqual({ type: 'basic', username: '{{username}}', password: '{{password}}' });
    expect(create.body).toEqual({ type: 'json', content: { name: 'Ram', tags: ['string'] } });
    expect(byName(col.items, 'Upload avatar').body).toEqual({ type: 'multipart', fields: { caption: 'me' }, files: { file: 'path/to/file' } });
  });

  it('encodes nested form fields with brackets and keeps only required or concrete optional ones', () => {
    const r = parseImport(
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'Forms' },
        servers: [{ url: 'https://api.test' }],
        paths: {
          '/v1/customers': {
            post: {
              requestBody: {
                content: {
                  'application/x-www-form-urlencoded': {
                    schema: {
                      type: 'object',
                      required: ['address'],
                      properties: {
                        address: { type: 'object', properties: { city: { type: 'string', example: 'Pokhara' }, lines: { type: 'array', items: { type: 'string', example: 'x' } } } },
                        currency: { type: 'string', enum: ['npr', 'usd'] },
                        description: { type: 'string' },
                      },
                    },
                  },
                },
              },
              responses: { '200': {} },
            },
          },
        },
      }),
    );
    expect(byName(r.collection!.items, 'POST /v1/customers').body).toEqual({
      type: 'form',
      fields: { 'address[city]': 'Pokhara', 'address[lines][0]': 'x', currency: 'npr' },
    });
  });

  it('groups many untagged operations by path segment', () => {
    const paths: Record<string, unknown> = {};
    for (const res of ['customers', 'charges', 'refunds', 'invoices']) {
      paths['/v1/' + res] = { get: { responses: {} }, post: { responses: {} } };
      paths['/v1/' + res + '/{id}'] = { get: { responses: {} } };
    }
    paths['/'] = { get: { summary: 'Root', responses: {} } };
    const col = parseImport(JSON.stringify({ openapi: '3.0.0', info: { title: 'T' }, servers: [{ url: 'https://x.test' }], paths })).collection!;
    expect(col.items.map((i) => (i.kind === 'folder' ? `${i.name}/${i.items.length}` : i.request.name))).toEqual([
      'customers/3',
      'charges/3',
      'refunds/3',
      'invoices/3',
      'Root',
    ]);
  });

  it('copes with missing servers, relative URLs and broken refs', () => {
    const r = parseImport(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Bare' },
        servers: [{ url: '/api' }],
        paths: {
          '/a': { post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Nope' } } } }, responses: {} } },
          '/b': { get: { parameters: [{ $ref: 'other.yaml#/p' }], responses: { default: {} } } },
        },
      }),
    );
    expect(r.collection!.variables.baseUrl).toBe('http://localhost/api');
    expect(byName(r.collection!.items, 'POST /a').body).toEqual({ type: 'json', content: {} });
    const w = r.warnings.join('\n');
    expect(w).toMatch(/relative/);
    expect(w).toMatch(/Nope" was not found/);
    expect(w).toMatch(/External references/);
  });
});

describe('writing and running imported collections', () => {
  let server: Server;
  let baseUrl: string;
  let tmp: string;

  beforeAll(async () => {
    server = createDemoServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    tmp = await mkdtemp(path.join(tmpdir(), 'apitest-import-'));
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('writes a collection that loads back in the same order', async () => {
    const r = parseImport(await fixture('demo-api.postman_collection.json'));
    const dir = path.join(tmp, 'postman');
    const res = await writeImportedCollection(dir, r.collection!, r.environments);
    expect(res).toMatchObject({ requests: 5, folders: 1, warnings: [] });
    expect((await readdir(dir)).sort()).toEqual(['01-login.yaml', '02-users', 'collection.yaml', 'environments']);

    const col = await loadCollection(dir);
    expect(col.errors).toEqual([]);
    expect(flattenRequests(col.items).map((i) => i.path)).toEqual([
      '01-login.yaml',
      '02-users/01-create-user.yaml',
      '02-users/02-get-user.yaml',
      '02-users/03-list-users.yaml',
      '02-users/04-delete-user.yaml',
    ]);
    expect(col.items[1]).toMatchObject({ kind: 'folder', name: 'Users' });
  });

  it('runs an imported Postman collection and environment against the demo API', async () => {
    const dir = path.join(tmp, 'postman-run');
    const c = parseImport(await fixture('demo-api.postman_collection.json'));
    const e = parseImport(await fixture('demo-api.postman_environment.json'));
    await writeImportedCollection(dir, c.collection!, e.environments);
    const col = await loadCollection(dir);
    expect(col.environments.map((x) => x.name)).toEqual(['Demo local']);

    const summary = await runCollection(col, { environment: 'Demo local', overrides: { baseUrl } });
    const failures = summary.results.filter((x) => !x.passed).map((x) => `${x.name}: ${x.error ?? x.assertions.filter((a) => !a.passed).map((a) => a.message).join('; ')}`);
    expect(failures).toEqual([]);
    expect(summary.totals).toMatchObject({ requests: 5, failedRequests: 0 });
  });

  it('runs the imported OpenAPI login and list requests', async () => {
    const dir = path.join(tmp, 'openapi-run');
    const r = parseImport(await fixture('demo-api.openapi.yaml'));
    await writeImportedCollection(dir, r.collection!, r.environments);
    const col = await loadCollection(dir);
    expect(col.environments.map((x) => x.name)).toEqual(['Local', 'Staging']);
    const summary = await runCollection(col, { overrides: { baseUrl, token: 'demo-token-123' } });
    const get = (n: string) => summary.results.find((x) => x.name === n)!;
    expect(get('Log in').response?.status).toBe(200);
    expect(get('Create user').response?.status).toBe(201);
    expect(get('List users').passed).toBe(true);
    expect(get('Echo the request').passed).toBe(true);
    expect(JSON.parse(get('Echo the request').response!.body)).toMatchObject({ body: 'a=one', headers: { 'x-trace': 'abc' } });
  });

  it('refuses to write into a non-empty folder', async () => {
    const dir = path.join(tmp, 'busy');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'notes.txt'), 'hi');
    const r = parseImport(await fixture('demo-api.swagger.json'));
    await expect(writeImportedCollection(dir, r.collection!)).rejects.toThrow(/not empty/);
  });

  it('adds environments without overwriting existing ones', async () => {
    const dir = path.join(tmp, 'envs');
    const r = parseImport(await fixture('demo-api.postman_environment.json'));
    await writeImportedCollection(dir, { name: 'E', variables: {}, items: [] }, r.environments);
    const names = await addEnvironments(dir, r.environments);
    expect(names).toEqual(['Demo local 2']);
    expect((await loadCollection(dir)).environments.map((x) => x.name).sort()).toEqual(['Demo local', 'Demo local 2']);
  });
});
