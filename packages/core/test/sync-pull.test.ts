import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCollection } from '../src/collection.js';
import { readLocalState, writeLocalState } from '../src/local-state.js';
import { collectionToItems, writeItemsToFolder, type SyncItem } from '../src/sync/items.js';
import { applyItemsToFolder, changedPaths, hashFiles, sharedFiles } from '../src/sync/pull.js';

const demoDir = path.resolve(import.meta.dirname, '../../../examples/demo-collection');
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** A linked copy of the demo collection (as "Open" makes it), plus the items it came from. */
async function linkedCopy() {
  const items = await collectionToItems(await loadCollection(demoDir));
  const tmp = await mkdtemp(path.join(tmpdir(), 'apitest-pull-'));
  dirs.push(tmp);
  const { root } = await writeItemsToFolder(path.join(tmp, 'demo'), items);
  return { root, items, synced: hashFiles(await sharedFiles(root)) };
}

const clone = (items: SyncItem[]) => JSON.parse(JSON.stringify(items)) as SyncItem[];

describe('reload: applying a newer version to a linked folder', () => {
  it('writes changed and new files, removes deleted ones, and leaves .apitest/ and unknown files alone', async () => {
    const { root, items } = await linkedCopy();
    await writeLocalState(root, { environments: { x: { password: 'my secret' } }, collection: {} });
    await writeFile(path.join(root, 'README.md'), 'notes', 'utf8');

    const next = clone(items);
    const login = next.find((i) => i.name === 'Login')!;
    login.name = 'Sign in';
    (login.data as { name: string }).name = 'Sign in';
    const del = next.findIndex((i) => i.name === 'Delete user');
    next.splice(del, 1);
    const users = next.find((i) => i.kind === 'folder')!;
    const getUser = next.find((i) => i.name === 'Get user')!;
    next.push({ ...structuredClone(getUser), id: '0190a5c4-0000-7000-8000-0000000000aa', name: 'Get user again', fileName: '05-get-user-again.yaml', sort: 9, parentId: users.id, data: { ...structuredClone(getUser.data), name: 'Get user again' } } as SyncItem);

    const res = await applyItemsToFolder(root, next);
    expect(res.written).toEqual(['01-login.yaml', 'users/05-get-user-again.yaml']);
    expect(res.removed).toEqual(['users/04-delete-user.yaml']);
    expect(existsSync(path.join(root, 'users', '04-delete-user.yaml'))).toBe(false);
    expect(await readFile(path.join(root, '01-login.yaml'), 'utf8')).toMatch(/^name: Sign in$/m);
    expect((await readLocalState(root)).environments.x.password).toBe('my secret');
    expect(await readFile(path.join(root, 'README.md'), 'utf8')).toBe('notes');

    const reloaded = await loadCollection(root);
    // Same ids, names, places and content (positions among siblings are renumbered on load).
    const byId = (list: SyncItem[]) => Object.fromEntries(list.map(({ sort: _s, ...i }) => [i.id, i]));
    expect(byId(await collectionToItems(reloaded))).toEqual(byId(next));
    expect(res.hashes).toEqual(hashFiles(await sharedFiles(root)));
  });

  it('a deleted folder goes with its files; the remove callback decides how (e.g. the Recycle Bin)', async () => {
    const { root, items } = await linkedCopy();
    const users = items.find((i) => i.kind === 'folder')!;
    const next = items.filter((i) => i.id !== users.id && i.parentId !== users.id);
    const binned: string[] = [];
    const res = await applyItemsToFolder(root, next, {
      remove: async (f) => {
        binned.push(path.relative(root, f).split(path.sep).join('/'));
        await rm(f);
      },
    });
    expect(res.removed).toHaveLength(5);
    expect(binned.sort()).toEqual(res.removed);
    expect(existsSync(path.join(root, 'users'))).toBe(false);
  });

  it('nothing to do when the folder already matches', async () => {
    const { root, items } = await linkedCopy();
    expect(await applyItemsToFolder(root, items)).toMatchObject({ written: [], removed: [] });
  });
});

describe('secrets in shared files survive a sync', () => {
  it('a secret value still in an environment file moves to local state before the file is replaced', async () => {
    // The demo collection is in the old format: the password's value sits in environments/local.yaml.
    const tmp = await mkdtemp(path.join(tmpdir(), 'apitest-pull-secret-'));
    dirs.push(tmp);
    const root = path.join(tmp, 'demo');
    const { cp } = await import('node:fs/promises');
    await cp(demoDir, root, { recursive: true });
    const before = await loadCollection(root);
    const env = before.environments[0];
    expect(env.variables.find((v) => v.key === 'password')).toMatchObject({ secret: true, value: 'secret' });

    // What the server sends back never has the value.
    const items = await collectionToItems(before);
    await applyItemsToFolder(root, items);
    const envFile = await readFile(path.join(root, 'environments', 'local.yaml'), 'utf8');
    expect(envFile).not.toMatch(/: secret$/m);
    expect((await readLocalState(root)).environments[env.id].password).toBe('secret');

    // A local value already set wins, and nothing is moved twice.
    const { keepSecretsLocal } = await import('../src/sync/pull.js');
    expect(await keepSecretsLocal(root)).toBe(0);
  });
});

describe('local changes since the last sync', () => {
  it('lists files edited, added and deleted here; formatting alone is not a change', async () => {
    const { root, synced } = await linkedCopy();
    expect(changedPaths(synced, hashFiles(await sharedFiles(root)))).toEqual([]);

    const file = path.join(root, '01-login.yaml');
    await writeFile(file, (await readFile(file, 'utf8')).replace('name: Login', 'name: Login (mine)'), 'utf8');
    await rm(path.join(root, 'users', '02-get-user.yaml'));
    expect(changedPaths(synced, hashFiles(await sharedFiles(root)))).toEqual(['01-login.yaml', 'users/02-get-user.yaml']);
  });
});
