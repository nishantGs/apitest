import { describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadCollection } from '../src/collection.js';
import { collectionToItems, itemsToBundle, writeItemsToFolder, type SyncItem } from '../src/sync/items.js';

const demoDir = path.resolve(import.meta.dirname, '../../../examples/demo-collection');

describe('collections as sync items', () => {
  it('makes one item per collection, folder, request and environment, with parents and order', async () => {
    const col = await loadCollection(demoDir);
    const items = await collectionToItems(col);
    expect(items.map((i) => [i.kind, i.name, i.fileName, i.sort])).toEqual([
      ['collection', 'Demo API', '', 0],
      ['request', 'Login', '01-login.yaml', 0],
      ['folder', 'Users', 'users', 1],
      ['request', 'Create user', '01-create-user.yaml', 0],
      ['request', 'Get user', '02-get-user.yaml', 1],
      ['request', 'List users', '03-list-users.yaml', 2],
      ['request', 'Delete user', '04-delete-user.yaml', 3],
      ['environment', 'local', 'local.yaml', 0],
    ]);
    const users = items.find((i) => i.kind === 'folder')!;
    expect(items.filter((i) => i.parentId === users.id)).toHaveLength(4);
    expect(items.filter((i) => i.parentId === col.id).map((i) => i.name)).toEqual(['Login', 'Users', 'local']);
    // The secret keeps its flag but not its value.
    expect((items.at(-1) as Extract<SyncItem, { kind: 'environment' }>).data.variables).toContainEqual({ key: 'password', secret: true });
  });

  it('round-trips through a folder with the same ids and content', async () => {
    const col = await loadCollection(demoDir);
    const items = await collectionToItems(col);
    const dir = path.join(await mkdtemp(path.join(tmpdir(), 'apitest-sync-')), 'c');
    const { collection, warnings } = await writeItemsToFolder(dir, items);
    expect(warnings).toEqual([]);
    expect(await collectionToItems(collection)).toEqual(items);
  });

  it('never writes a secret value, even when an item carries one', async () => {
    const items = await collectionToItems(await loadCollection(demoDir));
    const env = items.find((i) => i.kind === 'environment') as Extract<SyncItem, { kind: 'environment' }>;
    env.data.variables = [{ key: 'password', value: 'leaked', secret: true }];
    const bundle = itemsToBundle(items);
    expect(JSON.stringify(bundle.files)).not.toContain('leaked');
  });

  it('rejects malformed item sets', async () => {
    const items = await collectionToItems(await loadCollection(demoDir));
    const without = (pred: (i: SyncItem) => boolean) => items.filter((i) => !pred(i));
    expect(() => itemsToBundle('nope')).toThrow(/must be an array/);
    expect(() => itemsToBundle(without((i) => i.kind === 'collection'))).toThrow(/exactly one collection/);
    const folder = items.find((i) => i.kind === 'folder')!;
    // Two folders that are each other's parent: not reachable from the collection.
    const a = { ...folder, id: '0190a3b4-0000-7000-8000-00000000000a', parentId: '0190a3b4-0000-7000-8000-00000000000b', fileName: 'a' };
    const b = { ...folder, id: '0190a3b4-0000-7000-8000-00000000000b', parentId: '0190a3b4-0000-7000-8000-00000000000a', fileName: 'b' };
    expect(() => itemsToBundle([...items, a, b])).toThrow(/not reachable from the collection/);
    const twin = { ...items.find((i) => i.kind === 'request')!, id: '0190a3b4-0000-7000-8000-0000000000cc' };
    expect(() => itemsToBundle([...items, twin])).toThrow(/Two items would be written to 01-login.yaml/);
    expect(() => itemsToBundle([...items, { ...twin, fileName: 'x.txt' }])).toThrow(/must end in .yaml/);
    expect(() => itemsToBundle([...items, { ...twin, fileName: '.apitest' }])).toThrow(/must end in .yaml/);
    const file = { id: '0190a3b4-0000-7000-8000-0000000000dd', kind: 'file', parentId: items[0].id, sort: 0, name: 'x', fileName: '.apitest/local.yaml', data: { content: 'secrets' } } as SyncItem;
    expect(() => itemsToBundle([...items, file])).toThrow(/unsafe file path/);
  });
});
