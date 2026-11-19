import path from 'node:path';
import YAML from 'yaml';
import { exportBundle, validateBundle, writeBundle, type ApitestBundle, type BundleFile } from '../bundle.js';
import {
  COLLECTION_FILE,
  ENV_DIR,
  EXAMPLES_SUFFIX,
  FOLDER_FILE,
  normalizeRequest,
  serializeCollectionMeta,
  serializeEnvironment,
  serializeFolder,
  serializeRequest,
} from '../collection.js';
import { isId, legacyId } from '../ids.js';
import {
  FORMAT_VERSION,
  type Collection,
  type CollectionItem,
  type CollectionMeta,
  type Environment,
  type FolderItem,
  type RequestDef,
  type SavedExample,
  type Variable,
} from '../types.js';

/*
 * A collection as a flat list of items, the form the sync server stores
 * (one row per item, keyed by id, with an explicit parent and sort order).
 *
 *   collection            parent: none
 *   ├─ folder / request   parent: the collection or a folder
 *   │  └─ example         parent: its request
 *   ├─ environment        parent: the collection
 *   └─ file               parent: the collection (script files, upload files)
 *
 * Built from an apitest bundle (bundle.ts), so the same rules hold: nothing
 * from .apitest/ (local values, secrets, caches) is ever included, and secret
 * variables carry no value. `fileName` keeps the on-disk name, so a download
 * writes the same folders and files back, with the same ids.
 */

export type SyncItemKind = 'collection' | 'folder' | 'request' | 'environment' | 'example' | 'file';

interface Base {
  id: string;
  /** The collection item has none; see the tree above for the others. */
  parentId: string | null;
  /** Order among siblings, lowest first. */
  sort: number;
  /** Display name (a file's collection-relative path). */
  name: string;
  /** Name on disk: folder name, YAML file name, or a file's collection-relative path. Empty for the collection. */
  fileName: string;
}

export type SyncItem =
  | (Base & { kind: 'collection'; data: Omit<CollectionMeta, 'id'> & { formatVersion: number } })
  | (Base & { kind: 'folder'; data: Pick<FolderItem, 'name' | 'seq' | 'auth' | 'scripts' | 'variables' | 'description' | 'importedFrom'> })
  | (Base & { kind: 'request'; data: Omit<RequestDef, 'id'> })
  | (Base & { kind: 'environment'; data: Pick<Environment, 'name' | 'variables'> })
  | (Base & { kind: 'example'; data: { example: Omit<SavedExample, 'id'>; body?: BundleFile } })
  | (Base & { kind: 'file'; data: { content: BundleFile } });

export const SYNC_ITEM_KINDS: SyncItemKind[] = ['collection', 'folder', 'request', 'environment', 'example', 'file'];

/** Secret variables never carry their value off this machine. */
const shared = (vars: Variable[] = []): Variable[] => vars.map((v) => (v.secret ? omitValue(v) : v));
const omitValue = ({ value: _value, ...rest }: Variable): Variable => rest;
const drop = <T extends object>(o: T): T => JSON.parse(JSON.stringify(o)) as T;

/**
 * Text that holds a NUL character goes as base64: JSON can carry it, but the
 * server's database (Postgres jsonb) cannot store \u0000 in a string.
 */
const storable = (f: BundleFile): BundleFile => (typeof f === 'string' && f.includes('\u0000') ? { base64: Buffer.from(f, 'utf8').toString('base64') } : f);

/** A collection on disk as sync items (reads its files). */
export async function collectionToItems(collection: Collection): Promise<SyncItem[]> {
  const { bundle } = await exportBundle(collection, { environments: 'all', includeExamples: true });
  const files = Object.fromEntries(Object.entries(bundle.files).map(([p, f]) => [p, storable(f)]));
  const take = (p: string): BundleFile | undefined => {
    const f = files[p];
    delete files[p];
    return f;
  };
  const items: SyncItem[] = [];
  const colId = collection.id;
  take(COLLECTION_FILE);
  items.push({
    id: colId,
    kind: 'collection',
    parentId: null,
    sort: 0,
    name: collection.name,
    fileName: '',
    data: drop({
      formatVersion: FORMAT_VERSION,
      name: collection.name,
      variables: shared(collection.variables),
      auth: collection.auth,
      scripts: collection.scripts,
      description: collection.description,
    }),
  });

  const walk = (list: CollectionItem[], parentId: string) => {
    list.forEach((it, sort) => {
      const fileName = path.posix.basename(it.path);
      if (it.kind === 'folder') {
        take(`${it.path}/${FOLDER_FILE}`);
        items.push({
          id: it.id,
          kind: 'folder',
          parentId,
          sort,
          name: it.name,
          fileName,
          data: drop({
            name: it.name,
            seq: it.seq,
            auth: it.auth,
            scripts: it.scripts,
            variables: it.variables ? shared(it.variables) : undefined,
            description: it.description,
            importedFrom: it.importedFrom,
          }),
        });
        walk(it.items, it.id);
        return;
      }
      take(it.path);
      const { id, ...def } = it.request;
      items.push({ id: id!, kind: 'request', parentId, sort, name: def.name, fileName, data: drop(def) });

      // Its saved examples: the YAML file, plus the body file it points at.
      const exDir = it.path.replace(/\.ya?ml$/, '') + EXAMPLES_SUFFIX;
      const exFiles = Object.keys(files)
        .filter((p) => p.startsWith(`${exDir}/`) && /\.ya?ml$/.test(p))
        .sort();
      exFiles.forEach((p, exSort) => {
        const text = take(p);
        if (typeof text !== 'string') return;
        const parsed = (YAML.parse(text) ?? {}) as SavedExample;
        const { id: exId, ...example } = parsed;
        const bodyName = example.response?.bodyFile;
        const body = bodyName && !bodyName.includes('/') ? take(`${exDir}/${bodyName}`) : undefined;
        items.push({
          id: isId(exId) ? exId : legacyId('example', p),
          kind: 'example',
          parentId: id!,
          sort: exSort,
          name: example.name ?? path.posix.basename(p),
          fileName: path.posix.basename(p),
          data: drop({ example, ...(body !== undefined ? { body } : {}) }),
        });
      });
    });
  };
  walk(collection.items, colId);

  collection.environments.forEach((env, sort) => {
    const p = env.path ?? `${ENV_DIR}/${env.name}.yaml`;
    take(p);
    items.push({
      id: env.id,
      kind: 'environment',
      parentId: colId,
      sort,
      name: env.name,
      fileName: path.posix.basename(p),
      data: drop({ name: env.name, variables: shared(env.variables) }),
    });
  });

  // Whatever else the bundle carries: script files, upload files, stray files next to examples.
  Object.keys(files)
    .sort()
    .forEach((p, sort) => {
      items.push({ id: legacyId('file', p), kind: 'file', parentId: colId, sort, name: p, fileName: p, data: { content: files[p] } });
    });
  return items;
}

/** One path segment: no separators, no "." or "..", nothing Windows refuses. */
function checkSegment(name: string, what: string): void {
  if (!name || name === '.' || name === '..' || /[\\/\x00-\x1f<>:"|?*]/.test(name) || name.length > 200) {
    throw new Error(`${what} has an unsafe file name: ${JSON.stringify(name)}`);
  }
}

const PARENT_KINDS: Record<SyncItemKind, SyncItemKind[]> = {
  collection: [],
  folder: ['collection', 'folder'],
  request: ['collection', 'folder'],
  environment: ['collection'],
  example: ['request'],
  file: ['collection'],
};

/**
 * Checks a full set of items for one collection and returns the bundle they
 * make (which validateBundle has checked too). Throws a readable error for
 * anything malformed: unknown kinds, duplicate ids, missing or wrong parents,
 * cycles, unsafe file names, two items on one path, invalid requests.
 */
export function itemsToBundle(input: unknown): ApitestBundle {
  if (!Array.isArray(input)) throw new Error('items must be an array');
  const items = input as SyncItem[];
  const byId = new Map<string, SyncItem>();
  for (const [i, it] of items.entries()) {
    const where = `Item ${i + 1}`;
    if (!it || typeof it !== 'object') throw new Error(`${where} is not an object`);
    if (!isId(it.id)) throw new Error(`${where} has no valid id`);
    if (!SYNC_ITEM_KINDS.includes(it.kind)) throw new Error(`${where} has an unknown kind ${JSON.stringify(it.kind)}`);
    if (it.parentId !== null && !isId(it.parentId)) throw new Error(`${where} has an invalid parentId`);
    if (typeof it.sort !== 'number' || !Number.isFinite(it.sort)) throw new Error(`${where} has no numeric sort`);
    if (typeof it.fileName !== 'string') throw new Error(`${where} has no fileName`);
    if (!it.data || typeof it.data !== 'object') throw new Error(`${where} has no data`);
    if (byId.has(it.id)) throw new Error(`Two items have the id ${it.id}`);
    byId.set(it.id, it);
  }
  const roots = items.filter((i) => i.kind === 'collection');
  if (roots.length !== 1) throw new Error(`Expected exactly one collection item, got ${roots.length}`);
  const root = roots[0];
  if (root.parentId !== null) throw new Error('The collection item cannot have a parent');

  const children = new Map<string, SyncItem[]>();
  for (const it of items) {
    if (it.kind === 'collection') continue;
    const parent = it.parentId ? byId.get(it.parentId) : undefined;
    if (!parent) throw new Error(`${it.kind} ${it.id} has no parent in this collection`);
    if (!PARENT_KINDS[it.kind].includes(parent.kind)) throw new Error(`A ${it.kind} cannot be inside a ${parent.kind} (${it.id})`);
    if (!children.has(parent.id)) children.set(parent.id, []);
    children.get(parent.id)!.push(it);
  }
  const ordered = (id: string) => [...(children.get(id) ?? [])].sort((a, b) => a.sort - b.sort || a.fileName.localeCompare(b.fileName));

  const files: Record<string, BundleFile> = {};
  const written = new Set<string>();
  const put = (p: string, content: BundleFile, owner: SyncItem) => {
    if (p in files) throw new Error(`Two items would be written to ${p} (${owner.kind} ${owner.id})`);
    files[p] = content;
    written.add(owner.id);
  };
  const rootData = root.data as Extract<SyncItem, { kind: 'collection' }>['data'];
  put(COLLECTION_FILE, serializeCollectionMeta({ id: root.id, ...rootData, name: rootData.name ?? root.name, variables: shared(rootData.variables) }), root);

  const writeTree = (parent: SyncItem, dir: string) => {
    for (const it of ordered(parent.id)) {
      if (it.kind === 'folder') {
        checkSegment(it.fileName, `Folder ${it.id}`);
        const p = dir ? `${dir}/${it.fileName}` : it.fileName;
        put(`${p}/${FOLDER_FILE}`, serializeFolder({ ...it.data, id: it.id, name: it.data.name ?? it.name, variables: it.data.variables && shared(it.data.variables) }), it);
        writeTree(it, p);
      } else if (it.kind === 'request') {
        checkSegment(it.fileName, `Request ${it.id}`);
        if (!/\.ya?ml$/.test(it.fileName)) throw new Error(`Request ${it.id}: the file name must end in .yaml`);
        const p = dir ? `${dir}/${it.fileName}` : it.fileName;
        let def: RequestDef;
        try {
          def = normalizeRequest(JSON.parse(JSON.stringify(it.data)), it.name);
        } catch (err) {
          throw new Error(`Request ${it.id} (${it.name}): ${(err as Error).message}`);
        }
        put(p, serializeRequest({ ...def, id: it.id }), it);
        const exDir = p.replace(/\.ya?ml$/, '') + EXAMPLES_SUFFIX;
        for (const ex of ordered(it.id)) {
          if (ex.kind !== 'example') continue;
          checkSegment(ex.fileName, `Example ${ex.id}`);
          const example = { id: ex.id, ...ex.data.example };
          put(`${exDir}/${ex.fileName}`, YAML.stringify(example, { lineWidth: 0 }), ex);
          const bodyFile = example.response?.bodyFile;
          if (ex.data.body !== undefined) {
            if (!bodyFile) throw new Error(`Example ${ex.id} has a body but no bodyFile`);
            checkSegment(bodyFile, `Example ${ex.id} body`);
            put(`${exDir}/${bodyFile}`, ex.data.body, ex);
          }
        }
      }
    }
  };
  writeTree(root, '');

  for (const it of ordered(root.id)) {
    if (it.kind === 'environment') {
      checkSegment(it.fileName, `Environment ${it.id}`);
      put(`${ENV_DIR}/${it.fileName}`, serializeEnvironment({ id: it.id, name: it.data.name ?? it.name, variables: shared(it.data.variables) }), it);
    } else if (it.kind === 'file') {
      put(it.fileName, it.data.content, it);
    }
  }
  // Every item writes at least one file. One that didn't is not reachable from the
  // collection (its parents form a loop of their own).
  for (const it of items) {
    if (!written.has(it.id)) throw new Error(`${it.kind} ${it.id} is not reachable from the collection`);
  }

  return validateBundle({
    apitestBundle: 1,
    name: root.name,
    exportedAt: new Date().toISOString(),
    formatVersion: FORMAT_VERSION,
    files,
  });
}

/** Writes items into a new (or empty) folder as a collection, and loads it back. */
export async function writeItemsToFolder(dir: string, items: SyncItem[]): Promise<{ root: string; collection: Collection; warnings: string[] }> {
  return writeBundle(dir, itemsToBundle(items));
}
