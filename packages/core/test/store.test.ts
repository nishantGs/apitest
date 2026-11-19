import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { cp, mkdtemp, readdir, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
// @ts-expect-error plain JS module without types
import { createDemoServer } from '../../../examples/demo-server.mjs';
import { flattenRequests, inheritedAuthFor, loadCollection, saveEnvironment } from '../src/collection.js';
import { FileStore } from '../src/store/file-store.js';
import type { StoreEvent } from '../src/store/types.js';
import { buildScope, runCollection } from '../src/runner.js';
import { effectiveValues, resolveString, secretValuesFor } from '../src/variables.js';
import { isId, legacyId, uuidv7 } from '../src/ids.js';
import { parseImport, writeImportedCollection } from '../src/importers/index.js';
import { FORMAT_VERSION, type Collection } from '../src/types.js';

const demoDir = path.resolve(import.meta.dirname, '../../../examples/demo-collection');
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createDemoServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

async function copyDemo(): Promise<string> {
  const dir = path.join(await mkdtemp(path.join(tmpdir(), 'apitest-store-')), 'demo');
  await cp(demoDir, dir, { recursive: true });
  return dir;
}

/** Every file outside .apitest/, i.e. everything that would be committed. */
async function sharedFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string) => {
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name !== '.apitest') await walk(full);
      } else out.push(full);
    }
  };
  await walk(root);
  return out;
}

const allIds = (col: Collection) => [
  col.id,
  ...col.environments.map((e) => e.id),
  ...flattenRequests(col.items).map((r) => r.request.id!),
  ...col.items.filter((i) => i.kind === 'folder').map((f) => (f as { id: string }).id),
];

describe('ids', () => {
  it('makes time-ordered v7 ids and stable derived ids', () => {
    const a = uuidv7(1_700_000_000_000);
    const b = uuidv7(1_700_000_000_001);
    expect(isId(a) && isId(b)).toBe(true);
    expect(a[14]).toBe('7');
    expect(a < b).toBe(true);
    expect(legacyId('request', 'a.yaml')).toBe(legacyId('request', 'a.yaml'));
    expect(legacyId('request', 'a.yaml')).not.toBe(legacyId('request', 'b.yaml'));
  });
});

describe('loading old (format 0) collections', () => {
  it('loads the example collection unchanged, with ids that are stable across loads', async () => {
    const a = await loadCollection(demoDir);
    const b = await loadCollection(demoDir);
    expect(a.errors).toEqual([]);
    expect(a.formatVersion).toBe(0);
    expect(allIds(a).every(isId)).toBe(true);
    expect(new Set(allIds(a)).size).toBe(allIds(a).length);
    expect(allIds(a)).toEqual(allIds(b));
  });

  it('reads the old variable map and secrets list into the new model', async () => {
    const col = await loadCollection(demoDir);
    expect(col.variables).toEqual([
      { key: 'baseUrl', value: 'http://localhost:4010' },
      { key: 'fullName', value: 'Ram' },
    ]);
    expect(col.environments[0].variables).toEqual([
      { key: 'baseUrl', value: 'http://localhost:4010' },
      { key: 'username', value: 'admin' },
      { key: 'password', value: 'secret', secret: true },
    ]);
  });

  it('keeps the ids it showed when files are first saved', async () => {
    const root = await copyDemo();
    const store = new FileStore();
    const before = await store.open(root);
    const login = flattenRequests(before.items)[0];
    await store.saveRequest(login);
    await store.saveCollectionMeta(before);
    await store.saveEnvironment(before.environments[0]);
    const folder = before.items.find((i) => i.kind === 'folder')!;
    if (folder.kind === 'folder') await store.saveFolder(folder);

    const after = await store.reload();
    expect(after.formatVersion).toBe(FORMAT_VERSION);
    expect(allIds(after)).toEqual(allIds(before));
    expect(YAML.parse(await readFile(path.join(root, '01-login.yaml'), 'utf8')).id).toBe(login.request.id);
    expect(YAML.parse(await readFile(path.join(root, 'collection.yaml'), 'utf8'))).toMatchObject({
      formatVersion: 1,
      id: before.id,
      variables: [
        { key: 'baseUrl', value: 'http://localhost:4010' },
        { key: 'fullName', value: 'Ram' },
      ],
    });
  });

  it('refuses collections from a newer format', async () => {
    const root = await copyDemo();
    await writeFile(path.join(root, 'collection.yaml'), 'formatVersion: 99\nname: Future\n');
    await expect(loadCollection(root)).rejects.toThrow(/format version 99/);
  });

  it('repairs duplicate ids from copied files', async () => {
    const root = await copyDemo();
    const store = new FileStore();
    const col = await store.open(root);
    await store.saveRequest(flattenRequests(col.items)[0]);
    await cp(path.join(root, '01-login.yaml'), path.join(root, '02-login-copy.yaml'));
    const reloaded = await loadCollection(root);
    const [a, b] = flattenRequests(reloaded.items).slice(0, 2).map((r) => r.request.id);
    expect(a).not.toBe(b);
  });
});

describe('shared and local values', () => {
  it('moves secret values to local state and never writes them to the environment file', async () => {
    const root = await copyDemo();
    const col = await loadCollection(root);
    const env = await saveEnvironment(root, col.environments[0]);

    const file = await readFile(path.join(root, 'environments/local.yaml'), 'utf8');
    expect(file).not.toContain('secret\n');
    expect(YAML.parse(file).variables).toContainEqual({ key: 'password', secret: true });
    expect(YAML.parse(await readFile(path.join(root, '.apitest/local.yaml'), 'utf8'))).toEqual({
      environments: { [env.id]: { password: 'secret' } },
    });
    expect(await readFile(path.join(root, '.apitest/.gitignore'), 'utf8')).toMatch(/^\*$/m);

    // ...and it still resolves, so the collection keeps working.
    const after = await loadCollection(root);
    const summary = await runCollection(after, { environment: 'local', overrides: { baseUrl } });
    expect(summary.passed).toBe(true);
  });

  it('prefers local over shared values, ignores disabled variables, and reports the scope', async () => {
    const vars = [
      { key: 'a', value: 'shared-a' },
      { key: 'b', value: 'shared-b' },
      { key: 'off', value: 'x', enabled: false },
    ];
    expect(effectiveValues(vars, { b: 'local-b', extra: 'only-local', off: 'still-off' })).toEqual({
      a: 'shared-a',
      b: 'local-b',
      extra: 'only-local',
    });

    const env = { id: uuidv7(), name: 'e', variables: [{ key: 'host', value: 'env.test' }, { key: 'who', value: 'env' }] };
    const collection = {
      variables: [{ key: 'host', value: 'col.test' }, { key: 'only', value: 'col' }, { key: 'who', value: 'col' }],
      local: { environments: { [env.id]: { who: 'env-local' } }, collection: {} },
    };
    const scope = buildScope({ collection, environment: env, overrides: { o: '1' }, globals: { g: 'global', only: 'g' }, data: { row: '7' } });
    expect(resolveString('{{host}} {{who}} {{only}} {{g}} {{o}} {{row}}', { scope })).toBe('env.test env-local col global 1 7');
    expect(['host', 'only', 'g', 'o', 'row', 'nope'].map((k) => scope.source(k))).toEqual([
      'environment',
      'collection',
      'global',
      'override',
      'data',
      undefined,
    ]);
    scope.set('host', 'runtime.test');
    expect(scope.source('host')).toBe('runtime');
  });

  it('masks secrets from local values and from secret collection variables', () => {
    const env = { id: 'e1', name: 'e', variables: [{ key: 'pw', secret: true }, { key: 'user', value: 'u' }] };
    const col = {
      variables: [{ key: 'colKey', secret: true }],
      local: { environments: { e1: { pw: 'hunter22' } }, collection: { colKey: 'abc999' } },
    };
    expect(secretValuesFor(col, env).sort()).toEqual(['abc999', 'hunter22']);
  });

  it('local values never appear in shared files', async () => {
    const root = await copyDemo();
    const store = new FileStore();
    let col = await store.open(root);
    const env = col.environments[0];

    // Markers that only exist as local values.
    const markers = ['LOCAL-ENV-9f2c', 'LOCAL-SECRET-41ab', 'LOCAL-COL-7d1e', 'demo-token-123'];
    await store.setLocalState({
      environments: { [env.id]: { baseUrl: baseUrl, username: 'admin', password: 'secret', note: markers[0], apiKey: markers[1] } },
      collection: { colNote: markers[2] },
      activeEnvironment: env.id,
    });

    // Save everything through the store, including a secret with a value typed into it.
    col = await store.reload();
    await store.saveCollectionMeta({ ...col, variables: [...col.variables, { key: 'colSecret', value: 'COL-SECRET-0e0e', secret: true }] });
    markers.push('COL-SECRET-0e0e');
    await store.saveEnvironment({ ...col.environments[0], variables: [...col.environments[0].variables, { key: 'apiKey', secret: true, value: markers[1] }] });
    for (const r of flattenRequests(col.items)) await store.saveRequest(r);
    for (const f of col.items) if (f.kind === 'folder') await store.saveFolder(f);

    // Running uses the local values (and extracts a token), but must not write any of it back.
    col = await store.reload();
    const summary = await runCollection(col, { environment: env.id });
    expect(summary.passed).toBe(true);
    expect(summary.results[0].request.url.startsWith(baseUrl)).toBe(true);

    for (const f of await sharedFiles(root)) {
      const text = await readFile(f, 'utf8');
      for (const m of markers) expect(text.includes(m), `${m} leaked into ${path.relative(root, f)}`).toBe(false);
    }
    const local = await readFile(path.join(root, '.apitest/local.yaml'), 'utf8');
    expect(local).toContain(markers[0]);
    expect(local).toContain('COL-SECRET-0e0e');
  });

  it('keeps imported Postman secrets out of shared files', async () => {
    const dir = path.join(await mkdtemp(path.join(tmpdir(), 'apitest-imp-')), 'c');
    const r = parseImport(await readFile(path.resolve(import.meta.dirname, '../../../examples/import/demo-api.postman_environment.json'), 'utf8'));
    await writeImportedCollection(dir, { name: 'C', variables: {}, items: [] }, r.environments);
    const envFile = (await readdir(path.join(dir, 'environments')))[0];
    expect(await readFile(path.join(dir, 'environments', envFile), 'utf8')).not.toContain('secret\n');
    const col = await loadCollection(dir);
    expect(col.local.environments[col.environments[0].id]).toEqual({ password: 'secret' });
  });
});

describe('FileStore', () => {
  it('moves and deletes by id, keeping ids', async () => {
    const root = await copyDemo();
    const store = new FileStore();
    const col = await store.open(root);
    const login = flattenRequests(col.items)[0];
    await store.saveRequest(login); // give it a stored id
    await store.moveItem(login.request.id!, 'users');
    let after = await store.reload();
    const moved = flattenRequests(after.items).find((r) => r.request.id === login.request.id)!;
    expect(moved.path).toBe('users/01-login.yaml');

    const folder = after.items.find((i) => i.kind === 'folder')!;
    await expect(store.moveItem(folder.kind === 'folder' ? folder.id : '', 'users')).rejects.toThrow(/into itself/);

    await store.deleteItem(login.request.id!);
    after = await store.reload();
    expect(flattenRequests(after.items).some((r) => r.request.id === login.request.id)).toBe(false);
  });

  it('keeps the id of an old file (no stored id) when it is moved', async () => {
    const root = await copyDemo();
    const store = new FileStore();
    const col = await store.open(root);
    const login = flattenRequests(col.items)[0];
    const folder = col.items.find((i) => i.kind === 'folder')!;
    await store.moveItem(login.request.id!, 'users');
    if (folder.kind === 'folder') await store.moveItem(folder.id, '');
    const after = await store.reload();
    expect(flattenRequests(after.items).find((r) => r.path === 'users/01-login.yaml')?.request.id).toBe(login.request.id);
  });

  it('creates, duplicates and renames, keeping ids where they belong', async () => {
    const root = await copyDemo();
    const store = new FileStore();
    const col = await store.open(root);

    const created = await store.createRequest('users', { id: 'should-be-replaced', name: 'Find user', method: 'GET', url: 'http://x.test' });
    expect(created.path).toBe('users/find-user.yaml');
    expect(isId(created.request.id)).toBe(true);
    expect((await store.createRequest('users', { name: 'Find user', method: 'GET', url: 'http://x.test' })).path).toBe('users/find-user-2.yaml');

    const login = flattenRequests(col.items)[0];
    const copy = await store.duplicateRequest(login.request.id!);
    expect(copy).toMatchObject({ path: '01-login-copy.yaml', request: { name: 'Login copy' } });
    expect(copy.request.id).not.toBe(login.request.id);

    // An old file with no stored id: the rename must keep the id the app showed.
    const newPath = await store.renameItem(login.request.id!, 'Sign in');
    expect(newPath).toBe('01-sign-in.yaml');
    expect(existsSync(path.join(root, '01-login.yaml'))).toBe(false);

    const folder = await store.createFolder('', 'Admin tools');
    expect(folder.path).toBe('admin-tools');
    const users = col.items.find((i) => i.kind === 'folder')!;
    expect(await store.renameItem(users.kind === 'folder' ? users.id : '', 'People')).toBe('people');

    const after = await store.reload();
    const byId = (id?: string) => flattenRequests(after.items).find((r) => r.request.id === id);
    expect(byId(login.request.id)).toMatchObject({ path: '01-sign-in.yaml', request: { name: 'Sign in' } });
    expect(byId(created.request.id)?.path).toBe('people/find-user.yaml');
    const people = after.items.find((i) => i.kind === 'folder' && i.name === 'People');
    expect(people && people.kind === 'folder' && people.id).toBe(users.kind === 'folder' ? users.id : '');
    expect(after.errors).toEqual([]);
  });

  it('assigns ids to new requests and refuses ids owned by another file', async () => {
    const root = await copyDemo();
    const store = new FileStore();
    const col = await store.open(root);
    const item = { kind: 'request' as const, path: 'new.yaml', request: { name: 'New', method: 'GET' as const, url: 'http://x.test' } };
    await store.saveRequest(item);
    expect(isId(item.request.id)).toBe(true);
    const taken = flattenRequests(col.items)[0].request.id;
    await expect(store.saveRequest({ ...item, path: 'other.yaml', request: { ...item.request, id: taken } })).rejects.toThrow(/already belongs/);
  });

  it('saves folder auth that requests inherit', async () => {
    const root = await copyDemo();
    const store = new FileStore();
    const col = await store.open(root);
    const folder = col.items.find((i) => i.kind === 'folder')!;
    if (folder.kind !== 'folder') throw new Error('expected a folder');
    await store.saveFolder({ ...folder, auth: { type: 'apikey', key: 'X-Key', value: '{{k}}' } });
    const after = await store.reload();
    expect(inheritedAuthFor(after, 'users/02-get-user.yaml')).toEqual({ type: 'apikey', key: 'X-Key', value: '{{k}}', in: 'header' });
    expect(inheritedAuthFor(after, '01-login.yaml')).toEqual({ type: 'bearer', token: '{{token}}' });
  });

  it('saves examples next to the request, masked, and deletes them', async () => {
    const root = await copyDemo();
    const store = new FileStore();
    const col = await store.open(root);
    const login = flattenRequests(col.items)[0];
    const id = uuidv7();
    await store.saveExample(login.request.id!, {
      id,
      name: '200 OK',
      savedAt: new Date().toISOString(),
      request: { method: 'POST', url: 'http://x.test/login', headers: {}, body: '{"password":"secret"}' },
      response: { status: 200, headers: { 'content-type': 'application/json' }, body: 'x'.repeat(300 * 1024) },
    });
    const dir = path.join(root, '01-login.examples');
    const files = (await readdir(dir)).sort();
    expect(files).toEqual(['200-ok.body.json', '200-ok.yaml']);
    const saved = YAML.parse(await readFile(path.join(dir, '200-ok.yaml'), 'utf8'));
    expect(saved.request.body).toBe('{"password":"****"}');
    expect(saved.response.bodyFile).toBe('200-ok.body.json');
    // The examples folder is not loaded as a folder of requests.
    expect((await store.reload()).items.filter((i) => i.kind === 'folder')).toHaveLength(1);
    expect((await store.listExamples(login.request.id!)).map((e) => e.name)).toEqual(['200 OK']);

    await store.deleteExample(login.request.id!, id);
    expect(await readdir(dir)).toEqual([]);
  });

  it('deletes environments and their local values', async () => {
    const root = await copyDemo();
    const store = new FileStore();
    const col = await store.open(root);
    const env = col.environments[0];
    await store.setLocalState({ environments: { [env.id]: { a: '1' } }, activeEnvironment: env.id });
    await store.deleteEnvironment(env.id);
    expect(existsSync(path.join(root, 'environments/local.yaml'))).toBe(false);
    expect(await store.getLocalState()).toEqual({ environments: {}, collection: {}, activeEnvironment: undefined });
  });

  it('emits typed events for changes on disk', async () => {
    const root = await copyDemo();
    const store = new FileStore({ watch: true });
    const col = await store.open(root);
    const events: StoreEvent[] = [];
    store.on('*', (e) => events.push(e));
    await new Promise((r) => setTimeout(r, 300)); // let the watcher settle

    const waitFor = async (pred: (e: StoreEvent) => boolean) => {
      for (let i = 0; i < 60 && !events.some(pred); i++) await new Promise((r) => setTimeout(r, 50));
      return events.find(pred);
    };

    const login = flattenRequests(col.items)[0];
    await writeFile(path.join(root, '01-login.yaml'), (await readFile(path.join(root, '01-login.yaml'), 'utf8')).replace('Login', 'Sign in'));
    expect(await waitFor((e) => e.type === 'request.updated')).toMatchObject({ type: 'request.updated', path: '01-login.yaml' });

    await store.saveEnvironment(col.environments[0]);
    expect(await waitFor((e) => e.type === 'env.updated')).toMatchObject({ path: 'environments/local.yaml', id: col.environments[0].id });
    expect(await waitFor((e) => e.type === 'local.updated')).toBeTruthy();

    await rm(path.join(root, '01-login.yaml'));
    expect(await waitFor((e) => e.type === 'request.deleted')).toEqual({ type: 'request.deleted', path: '01-login.yaml', id: login.request.id });

    await mkdir(path.join(root, 'admin'));
    expect(await waitFor((e) => e.type === 'folder.updated' && e.path === 'admin')).toBeTruthy();
    await store.close();
  });
});

describe('.apitest folder', () => {
  it('always gets its .gitignore, whatever is written there first', async () => {
    const { ensureLocalDir } = await import('../src/local-state.js');
    const dir = await mkdtemp(path.join(tmpdir(), 'apitest-local-'));
    try {
      const local = await ensureLocalDir(dir);
      expect(local).toBe(path.join(dir, '.apitest'));
      expect(await readFile(path.join(local, '.gitignore'), 'utf8')).toMatch(/^\*$/m);
      // A second call keeps the file as it is.
      await writeFile(path.join(local, '.gitignore'), '*\n# edited\n');
      await ensureLocalDir(dir);
      expect(await readFile(path.join(local, '.gitignore'), 'utf8')).toContain('# edited');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
