import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
// @ts-expect-error plain JS module without types
import { createDemoServer } from '../../../examples/demo-server.mjs';
import { countItems, parseImport, updateImportedCollection, writeImportedCollection, type ImportedItem } from '../src/importers/index.js';
import { flattenRequests, loadCollection } from '../src/collection.js';
import { FileStore } from '../src/store/file-store.js';
import { runCollection } from '../src/runner.js';
import type { RequestDef } from '../src/types.js';

const fixtures = path.resolve(import.meta.dirname, 'fixtures/import');
const fixture = (f: string) => readFile(path.join(fixtures, f), 'utf8');
const requests = (items: ImportedItem[]): RequestDef[] => items.flatMap((i) => (i.kind === 'request' ? [i.request] : requests(i.items)));
const item = (items: ImportedItem[], name: string): ImportedItem | undefined => {
  for (const i of items) {
    if ((i.kind === 'request' ? i.request.name : i.name) === name) return i;
    if (i.kind === 'folder') {
      const found = item(i.items, name);
      if (found) return found;
    }
  }
  return undefined;
};
const tempDir = async () => path.join(await mkdtemp(path.join(tmpdir(), 'apitest-m8-')), 'c');

let server: Server;
let baseUrl: string;
beforeAll(async () => {
  server = createDemoServer();
  await new Promise<void>((r) => server.listen(0, r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('Postman sample collection', () => {
  it('imports saved responses, OAuth 2.0, descriptions and source ids', async () => {
    const r = parseImport(await fixture('sample.postman_collection.json'));
    const col = r.collection!;
    expect(countItems(col.items)).toEqual({ requests: 5, folders: 2, examples: 3 });
    expect(col.description).toMatch(/Postman-style sample/);

    const login = item(col.items, 'Login') as Extract<ImportedItem, { kind: 'request' }>;
    expect(login.request.importedFrom).toBe('postman:a1-login');
    expect(login.request.extract).toEqual({ token: '$.token' });
    expect(login.request.scripts).toBeUndefined(); // every line converted: nothing to keep
    expect(login.examples).toEqual([
      {
        name: 'Logged in',
        request: { method: 'POST', url: '{{baseUrl}}/auth/login', headers: {}, body: '{"username":"admin","password":"secret"}' },
        response: { status: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json' }, body: '{"token":"demo-token-123","expiresIn":3600}' },
      },
      {
        name: 'Wrong password',
        request: { method: 'POST', url: '{{baseUrl}}/auth/login', headers: {} },
        response: { status: 401, statusText: 'Unauthorized', headers: { 'Content-Type': 'application/json' }, body: '{"error":"Invalid credentials"}' },
      },
    ]);

    const users = item(col.items, 'Users') as Extract<ImportedItem, { kind: 'folder' }>;
    expect(users.importedFrom).toBe('postman:f1-users');
    expect(users.description).toMatch(/Needs the token/);
    expect(users.scripts?.post).toMatch(/^\/\/ Imported from Postman: review/);

    const me = requests(col.items).find((d) => d.name.startsWith('Who am I'))!;
    expect(me.auth).toEqual({
      type: 'oauth2',
      grant: 'client_credentials',
      tokenUrl: '{{baseUrl}}/oauth/token',
      clientId: 'demo-client',
      clientSecret: '{{clientSecret}}',
      scope: 'read',
      clientAuth: 'body',
    });
    expect(requests(col.items).find((d) => d.name === 'Implicit grant')!.auth).toEqual({ type: 'bearer', token: '{{accessToken}}' });
    expect(r.warnings.join('\n')).toMatch(/OAuth 2.0 \(implicit\) on "Implicit grant" was converted to a bearer token/);
  });

  it('keeps scripts commented out for review, so they never break a run', async () => {
    const r = parseImport(await fixture('sample.postman_collection.json'));
    const col = r.collection!;
    expect(col.scripts?.pre).toBe(
      [
        '// Imported from Postman: review. This script is commented out because it uses',
        "// Postman's API. Rewrite it with at.* (see docs/scripting.md), then remove the // marks.",
        "// console.log('Running ' + pm.info.requestName);",
      ].join('\n'),
    );
    const create = requests(col.items).find((d) => d.name === 'Create user')!;
    expect(create.scripts?.pre).toMatch(/\/\/ pm\.variables\.set\('stamp', Date\.now\(\)\);$/);
    // The script had a line that could not be converted: the whole script is kept for context.
    expect(create.scripts?.post).toContain("// if (data.name.length > 2) { console.log('long name'); }");
    expect(create.assert).toEqual([
      { target: 'status', op: 'equals', expected: 201 },
      { target: 'header', path: 'Location', op: 'exists', expected: true },
    ]);
    expect(r.warnings.join('\n')).toMatch(/Test script in "Create user": 1 line\(s\) .* kept, commented out/);
  });

  it('writes examples next to the requests and runs green against the demo API', async () => {
    const root = await tempDir();
    const imported = parseImport(await fixture('sample.postman_collection.json'));
    const res = await writeImportedCollection(root, imported.collection!);
    expect(res).toMatchObject({ requests: 5, folders: 2, examples: 3, warnings: [] });

    const col = await loadCollection(root);
    expect(col.errors).toEqual([]);
    const login = flattenRequests(col.items).find((i) => i.request.name === 'Login')!;
    expect(login.request.importedFrom).toBe('postman:a1-login');
    expect(login.examples?.map((e) => [e.name, e.status])).toEqual([
      ['Logged in', 200],
      ['Wrong password', 401],
    ]);
    const exFiles = await readdir(path.join(root, '01-login.examples'));
    expect(exFiles.sort()).toEqual(['logged-in.yaml', 'wrong-password.yaml']);
    expect(YAML.parse(await readFile(path.join(root, '02-users', 'folder.yaml'), 'utf8')).importedFrom).toBe('postman:f1-users');

    const runnable = flattenRequests(col.items).filter((i) => i.request.name !== 'Implicit grant').map((i) => i.path);
    const summary = await runCollection(col, { overrides: { baseUrl }, only: runnable });
    const failures = summary.results.flatMap((r) => [r.error, ...r.assertions.filter((a) => !a.passed).map((a) => a.message)]).filter(Boolean);
    expect(failures).toEqual([]);
    expect(summary.results.map((r) => r.name)).toEqual(['Login', 'Create user', 'Get user', 'Who am I (client credentials)']);
  });

  it('authorization code without PKCE keeps PKCE off, and says it needs the app', () => {
    const r = parseImport(
      JSON.stringify({
        info: { name: 'T', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
        auth: {
          type: 'oauth2',
          oauth2: [
            { key: 'grant_type', value: 'authorization_code' },
            { key: 'accessTokenUrl', value: 'https://id.example.com/token' },
            { key: 'authUrl', value: 'https://id.example.com/authorize' },
            { key: 'redirect_uri', value: 'https://app.example.com/cb' },
            { key: 'clientId', value: 'abc' },
            { key: 'clientSecret', value: 'plain-text-secret' },
          ],
        },
        item: [],
      }),
    );
    expect(r.collection!.auth).toEqual({
      type: 'oauth2',
      grant: 'authorization_code',
      tokenUrl: 'https://id.example.com/token',
      authUrl: 'https://id.example.com/authorize',
      redirectUri: 'https://app.example.com/cb',
      clientId: 'abc',
      clientSecret: 'plain-text-secret',
      pkce: false,
    });
    const w = r.warnings.join('\n');
    expect(w).toMatch(/needs a sign-in in the desktop app/);
    expect(w).toMatch(/client secret on the collection was imported as written/);
  });
});

describe('Petstore OpenAPI', () => {
  it('imports cleanly: every operation, response examples, source ids', async () => {
    const r = parseImport(await fixture('petstore.openapi.yaml'));
    expect(r.formatLabel).toBe('OpenAPI 3.0.4');
    const col = r.collection!;
    expect(col.name).toBe('Swagger Petstore - OpenAPI 3.0');
    expect(countItems(col.items)).toEqual({ requests: 19, folders: 3, examples: 5 });
    expect(col.items.map((i) => (i.kind === 'folder' ? `${i.name} ${i.importedFrom}` : ''))).toEqual([
      'pet openapi:tag:pet',
      'store openapi:tag:store',
      'user openapi:tag:user',
    ]);

    const byId = item(col.items, 'Find pet by ID.') as Extract<ImportedItem, { kind: 'request' }>;
    expect(byId.request.importedFrom).toBe('openapi:getPetById');
    expect(byId.request.url).toBe('{{baseUrl}}/pet/{{petId}}');
    expect(byId.examples?.map((e) => [e.name, e.response.status, e.response.statusText])).toEqual([
      ['200 successful operation', 200, 'OK'],
      ['404 Pet not found', 404, 'Not Found'],
    ]);
    expect(JSON.parse(byId.examples![0].response.body!)).toMatchObject({ id: 10, name: 'doggie' });
    expect(byId.examples![0].response.headers).toEqual({ 'Content-Type': 'application/json' });

    const byStatus = item(col.items, 'Finds Pets by status.') as Extract<ImportedItem, { kind: 'request' }>;
    expect(byStatus.examples?.map((e) => e.name)).toEqual(['200 Two available pets', '200 Nothing available']);
    expect(byStatus.request.params).toEqual({ status: 'available' });

    // The implicit flow can't be done here; api_key is a header key.
    expect(col.auth).toBeUndefined();
    expect(byId.request.auth).toEqual({ type: 'apikey', key: 'api_key', value: '{{apiKey}}', in: 'header' });
    expect(r.warnings.join('\n')).toMatch(/relative/);
  });

  it('writes a collection that loads without errors, examples included', async () => {
    const root = await tempDir();
    const r = parseImport(await fixture('petstore.openapi.yaml'));
    const res = await writeImportedCollection(root, r.collection!, r.environments);
    expect(res).toMatchObject({ requests: 19, folders: 3, examples: 5, warnings: [] });
    const col = await loadCollection(root);
    expect(col.errors).toEqual([]);
    const all = flattenRequests(col.items);
    expect(all).toHaveLength(19);
    expect(all.reduce((n, i) => n + (i.examples?.length ?? 0), 0)).toBe(5);
    expect(new Set(all.map((i) => i.request.importedFrom)).size).toBe(19);
  });

  it('OpenAPI client credentials and authorization code flows become OAuth 2.0', () => {
    const spec = (flows: object) =>
      JSON.stringify({
        openapi: '3.0.0',
        info: { title: 'T', version: '1' },
        servers: [{ url: 'https://api.example.com' }],
        security: [{ o: [] }],
        components: { securitySchemes: { o: { type: 'oauth2', flows } } },
        paths: { '/a': { get: { responses: { '200': { description: 'ok' } } } } },
      });
    expect(parseImport(spec({ clientCredentials: { tokenUrl: '/oauth/token', scopes: { read: 'r', write: 'w' } } })).collection!.auth).toEqual({
      type: 'oauth2',
      grant: 'client_credentials',
      tokenUrl: '{{baseUrl}}/oauth/token',
      clientId: '{{clientId}}',
      clientSecret: '{{clientSecret}}',
      scope: 'read write',
    });
    expect(
      parseImport(spec({ authorizationCode: { authorizationUrl: 'https://id.example.com/auth', tokenUrl: 'https://id.example.com/token', scopes: {} } })).collection!.auth,
    ).toMatchObject({ grant: 'authorization_code', authUrl: 'https://id.example.com/auth', tokenUrl: 'https://id.example.com/token' });
  });
});

describe('importing again updates the collection', () => {
  const source = async () => JSON.parse(await fixture('sample.postman_collection.json'));

  it('matches items by source id, keeps your additions and ids, adds new items, deletes nothing', async () => {
    const root = await tempDir();
    await writeImportedCollection(root, parseImport(JSON.stringify(await source())).collection!);
    const before = await loadCollection(root);
    const ids = new Map(flattenRequests(before.items).map((i) => [i.request.importedFrom, i.request.id]));

    // Local edits: an extra assertion on Get user, and a request of your own.
    const store = new FileStore();
    await store.open(root);
    const get = flattenRequests(before.items).find((i) => i.request.name === 'Get user')!;
    await store.saveRequest({ ...get, request: { ...get.request, assert: [{ target: 'status', op: 'equals', expected: 200 }] } });
    await store.createRequest('', { name: 'Mine', method: 'GET', url: '{{baseUrl}}/echo' });

    // The source changes: Get user renamed and moved to v2, Implicit grant removed, a new request added.
    const next = await source();
    const usersFolder = next.item[1];
    usersFolder.item[1].name = 'Get one user';
    usersFolder.item[1].request.url.raw = '{{baseUrl}}/v2/users/:id';
    usersFolder.item[1].response.push({ name: 'Found', code: 200, status: 'OK', header: [], body: '{}' });
    next.item[2].item.pop();
    usersFolder.item.push({ id: 'a6-list', name: 'List users', request: { method: 'GET', url: '{{baseUrl}}/users' }, response: [] });
    next.variable.push({ key: 'pageSize', value: '20' });

    const res = await updateImportedCollection(root, parseImport(JSON.stringify(next)).collection!);
    expect(res.updated).toEqual({ requests: 1, folders: 0 });
    expect(res.requests).toBe(1); // List users
    expect(res.examples).toBe(1); // "Found"; "Not found" was there already
    expect(res.notInSource).toEqual(['03-oauth/02-implicit-grant.yaml']);

    const after = await loadCollection(root);
    expect(after.errors).toEqual([]);
    const all = flattenRequests(after.items);
    const updated = all.find((i) => i.request.importedFrom === 'postman:a3-get')!;
    expect(updated.path).toBe(get.path); // same file
    expect(updated.request.id).toBe(ids.get('postman:a3-get')); // same id
    expect(updated.request.name).toBe('Get one user');
    expect(updated.request.url).toBe('{{baseUrl}}/v2/users/{{userId}}');
    expect(updated.request.assert).toEqual([{ target: 'status', op: 'equals', expected: 200 }]); // yours, kept
    expect(updated.examples?.map((e) => e.name).sort()).toEqual(['Found', 'Not found']);
    expect(all.find((i) => i.request.name === 'List users')!.path).toBe('02-users/03-list-users.yaml');
    expect(all.some((i) => i.request.name === 'Mine')).toBe(true);
    expect(all.some((i) => i.request.name === 'Implicit grant')).toBe(true); // not deleted
    expect(after.variables.find((v) => v.key === 'pageSize')?.value).toBe('20');

    // Importing the same thing again changes nothing.
    const again = await updateImportedCollection(root, parseImport(JSON.stringify(next)).collection!);
    expect(again).toMatchObject({ requests: 0, folders: 0, examples: 0, updated: { requests: 0, folders: 0 } });
  });

  it('refuses a collection that was never imported', async () => {
    const root = await tempDir();
    const store = new FileStore();
    await writeImportedCollection(root, { name: 'Empty', variables: {}, items: [] });
    await store.open(root);
    await store.createRequest('', { name: 'Hand made', method: 'GET', url: 'http://x' });
    await expect(updateImportedCollection(root, parseImport(await fixture('sample.postman_collection.json')).collection!)).rejects.toThrow(
      /has no imported requests to update/,
    );
  });

  it('duplicates and new requests from an imported one are not matched again', async () => {
    const root = await tempDir();
    await writeImportedCollection(root, parseImport(await fixture('sample.postman_collection.json')).collection!);
    const store = new FileStore();
    const col = await store.open(root);
    const login = flattenRequests(col.items).find((i) => i.request.name === 'Login')!;
    const copy = await store.duplicateRequest(login.request.id!);
    expect(copy.request.importedFrom).toBeUndefined();
    const created = await store.createRequest('', login.request);
    expect(created.request.importedFrom).toBeUndefined();
  });
});
