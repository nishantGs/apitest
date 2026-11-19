import { describe, expect, it } from 'vitest';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
// @ts-expect-error plain JS module without types
import { demoPdf } from '../../../examples/demo-server.mjs';
import { exportBundle, summarizeBundle, validateBundle, writeBundle, type ApitestBundle } from '../src/bundle.js';
import { flattenRequests, loadCollection } from '../src/collection.js';
import { FileStore } from '../src/store/file-store.js';
import { parseImport } from '../src/importers/index.js';
import { uuidv7 } from '../src/ids.js';
import type { Collection } from '../src/types.js';

const pdf: Buffer = demoPdf();

/** A copy of the demo collection with examples, an upload file, local values and a secret. */
async function richCollection(): Promise<string> {
  const root = path.join(await mkdtemp(path.join(tmpdir(), 'apitest-bundle-')), 'demo');
  await cp(path.resolve(import.meta.dirname, '../../../examples/demo-collection'), root, { recursive: true });
  const store = new FileStore();
  const col = await store.open(root);
  const login = flattenRequests(col.items)[0];

  await store.saveExample(login.request.id!, {
    id: uuidv7(),
    name: 'Report',
    savedAt: '2026-11-18T10:00:00.000Z',
    request: { method: 'GET', url: 'http://x.test/report.pdf', headers: {} },
    response: { status: 200, statusText: 'OK', headers: { 'content-type': 'application/pdf' }, binary: true },
  }, { raw: pdf });
  await store.saveExample(login.request.id!, {
    id: uuidv7(),
    name: '200 OK',
    savedAt: '2026-11-18T10:00:00.000Z',
    request: { method: 'POST', url: 'http://x.test/auth/login', headers: {} },
    response: { status: 200, headers: { 'content-type': 'application/json' }, body: '{"token":"t"}' },
  });

  await mkdir(path.join(root, 'files'));
  await writeFile(path.join(root, 'files', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00]));
  await store.createRequest('users', {
    name: 'Upload avatar',
    method: 'POST',
    url: '{{baseUrl}}/users/1/avatar',
    body: { type: 'multipart', fields: { caption: 'me' }, files: { file: 'files/logo.png' } },
  });

  const env = col.environments[0];
  await store.setLocalState({ environments: { [env.id]: { apiKey: 'LOCAL-ONLY-77aa' } }, collection: { token: 'LOCAL-TOKEN-55bb' } });
  return root;
}

const ids = (col: Collection) => [col.id, ...col.environments.map((e) => e.id), ...flattenRequests(col.items).map((r) => r.request.id)];

describe('apitest bundle', () => {
  it('round-trips a whole collection: ids, requests, folders, examples, environments, upload files', async () => {
    const root = await richCollection();
    const original = await loadCollection(root);
    const { bundle, summary } = await exportBundle(original, { environments: 'all' });
    // files/ (holding the upload) is a folder too, as it is in the app's tree.
    expect(summary).toEqual({ name: 'Demo API', requests: 6, folders: 2, examples: 2, environments: ['local'] });

    // Through a file and the importer, like a user would.
    const parsed = parseImport(JSON.stringify(bundle, null, 2));
    expect(parsed.formatLabel).toBe('apitest bundle');
    const target = path.join(await mkdtemp(path.join(tmpdir(), 'apitest-bundle-in-')), 'copy');
    const { collection: copy, warnings } = await writeBundle(target, parsed.bundle!);
    expect(warnings).toEqual([]);

    expect(ids(copy)).toEqual(ids(original));
    expect(flattenRequests(copy.items).map((r) => [r.path, r.request])).toEqual(flattenRequests(original.items).map((r) => [r.path, r.request]));
    expect(copy.items.filter((i) => i.kind === 'folder').map((f) => f.name)).toEqual(['files', 'Users']);
    expect(flattenRequests(copy.items)[0].examples?.map((e) => e.name)).toEqual(['200 OK', 'Report']);

    const store = new FileStore();
    await store.open(target);
    const login = flattenRequests(copy.items)[0];
    const reportId = login.examples!.find((e) => e.name === 'Report')!.id;
    expect(Buffer.from(await store.readExampleBody(login.request.id!, reportId)).equals(pdf)).toBe(true);
    expect((await readFile(path.join(target, 'files', 'logo.png')))[0]).toBe(0x89);
    expect(copy.environments.map((e) => e.name)).toEqual(['local']);
  });

  it('never contains secrets or local values', async () => {
    const root = await richCollection();
    const { bundle } = await exportBundle(await loadCollection(root), { environments: 'all' });
    const text = JSON.stringify(bundle);
    expect(Object.keys(bundle.files).some((p) => p.startsWith('.apitest'))).toBe(false);
    expect(text).not.toContain('LOCAL-ONLY-77aa');
    expect(text).not.toContain('LOCAL-TOKEN-55bb');
    // The demo's old-format environment holds the password inline; the export drops it.
    expect(bundle.files['environments/local.yaml']).toContain('key: password\n    secret: true');
    expect(text).not.toMatch(/value: secret\b/);
  });

  it('exports one folder as a collection of its own', async () => {
    const root = await richCollection();
    const original = await loadCollection(root);
    const { bundle, summary } = await exportBundle(original, { folder: 'users', includeExamples: false });
    expect(summary.name).toBe('Demo API - Users');
    expect(summary.requests).toBe(5);
    expect(Object.keys(bundle.files).every((p) => p === 'collection.yaml' || p.startsWith('users/') || p.startsWith('files/'))).toBe(true);
    expect(Object.keys(bundle.files).some((p) => p.includes('.examples'))).toBe(false);
    const copy = await writeBundle(path.join(await mkdtemp(path.join(tmpdir(), 'apitest-f-')), 'users'), bundle);
    expect(copy.collection.id).not.toBe(original.id); // a new collection
    expect(copy.collection.auth).toEqual(original.auth); // the auth its requests inherit
    expect(summarizeBundle(bundle)).toMatchObject({ requests: 5, folders: 1, environments: [] });
  });

  it('rejects unsafe paths, newer versions and non-empty targets', async () => {
    const make = (files: ApitestBundle['files']) => ({ apitestBundle: 1, name: 'x', exportedAt: '', formatVersion: 1, files: { 'collection.yaml': 'name: x\n', ...files } });
    for (const p of ['../evil.yaml', 'a/../../evil.yaml', '/abs.yaml', 'C:/evil.yaml', 'a\\b.yaml', '.apitest/local.yaml', 'a//b.yaml']) {
      expect(() => validateBundle(make({ [p]: 'x' })), p).toThrow(/unsafe file path/);
    }
    expect(() => validateBundle({ ...make({}), apitestBundle: 2 })).toThrow(/version 2/);
    expect(() => validateBundle({ ...make({}), formatVersion: 9 })).toThrow(/format 9/);
    expect(() => parseImport(JSON.stringify(make({ '../x.yaml': 'x' })))).toThrow(/unsafe/);

    const busy = await mkdtemp(path.join(tmpdir(), 'apitest-busy-'));
    await writeFile(path.join(busy, 'keep.txt'), 'mine');
    await expect(writeBundle(busy, validateBundle(make({})))).rejects.toThrow(/not empty/);
  });
});
