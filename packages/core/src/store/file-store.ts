import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { watch, type FSWatcher } from 'chokidar';
import {
  allFolders,
  COLLECTION_FILE,
  ENV_DIR,
  EXAMPLES_SUFFIX,
  FOLDER_FILE,
  loadCollection,
  saveCollectionMeta,
  saveEnvironment,
  serializeFolder,
  serializeRequest,
  slugify,
} from '../collection.js';
import { isId, uuidv7 } from '../ids.js';
import { applyLocalPatch, LOCAL_DIR, LOCAL_FILE, readLocalState, writeLocalState, type LocalStatePatch } from '../local-state.js';
import { maskSecrets, secretValuesFor } from '../variables.js';
import { extensionFor } from '../response-files.js';
import type {
  Collection,
  CollectionItem,
  CollectionMeta,
  Environment,
  EnvironmentInput,
  FolderItem,
  LocalState,
  RequestDef,
  RequestItem,
  SavedExample,
} from '../types.js';
import type { StoreEvent, StoreEventType, WorkspaceStore } from './types.js';

export interface FileStoreOptions {
  /** Watch the folder and emit events for changes on disk. Off by default (the CLI doesn't need it). */
  watch?: boolean;
  /** How to delete a file or folder. Defaults to deleting it; the desktop app moves it to the Recycle Bin. */
  trash?: (fullPath: string) => Promise<void>;
}

/** Bodies larger than this are stored in a separate file next to the example. */
const EXAMPLE_INLINE_LIMIT = 256 * 1024;

const isYaml = (f: string) => f.endsWith('.yaml') || f.endsWith('.yml');
const toRel = (root: string, full: string) => path.relative(root, full).split(path.sep).join('/');

/** dir/stem+ext, or dir/stem-2+ext, -3, ... whichever does not exist yet. */
function freePath(dir: string, stem: string, ext: string): string {
  let candidate = path.join(dir, stem + ext);
  for (let i = 2; existsSync(candidate); i++) candidate = path.join(dir, `${stem}-${i}${ext}`);
  return candidate;
}

/** A workspace stored as YAML files in a folder. */
export class FileStore implements WorkspaceStore {
  root = '';
  private collection?: Collection;
  /** Set when files changed since the last load; the next lookup reloads. */
  private stale = true;
  private listeners = new Map<string, Set<(e: StoreEvent) => void>>();
  private watcher?: FSWatcher;
  /** Path -> id for everything with an id, so deletions can report which id went away. */
  private pathIds = new Map<string, string>();

  constructor(private opts: FileStoreOptions = {}) {}

  async open(root: string): Promise<Collection> {
    await this.close();
    this.root = path.resolve(root);
    const col = await this.reload();
    if (this.opts.watch) this.startWatching();
    return col;
  }

  /** Reads everything from disk again. */
  async reload(): Promise<Collection> {
    this.requireOpen();
    const col = await loadCollection(this.root);
    this.collection = col;
    this.stale = false;
    this.pathIds.clear();
    const walk = (items: CollectionItem[]) => {
      for (const it of items) {
        this.pathIds.set(it.path, it.kind === 'folder' ? it.id : it.request.id!);
        if (it.kind === 'folder') walk(it.items);
      }
    };
    walk(col.items);
    for (const env of col.environments) if (env.path) this.pathIds.set(env.path, env.id);
    return col;
  }

  /** The collection as last loaded, reloading first if files changed. */
  async current(): Promise<Collection> {
    if (this.stale || !this.collection) return this.reload();
    return this.collection;
  }

  async close(): Promise<void> {
    await this.watcher?.close();
    this.watcher = undefined;
  }

  // ---------- requests and folders ----------

  /** Writes a request at `item.path`. Assigns (and sets on `item.request`) a new id if it has none. */
  async saveRequest(item: RequestItem): Promise<void> {
    const full = this.inside(item.path);
    if (!isYaml(full)) throw new Error(`Request files must end in .yaml: ${item.path}`);
    const id = item.request.id ?? uuidv7();
    const owner = [...this.pathIds].find(([p, i]) => i === id && p !== item.path);
    if (owner) throw new Error(`Id ${id} already belongs to ${owner[0]}`);
    item.request.id = id;
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, serializeRequest(item.request), 'utf8');
    this.pathIds.set(item.path, id);
    this.stale = true;
  }

  async createRequest(folderPath: string, def: RequestDef): Promise<RequestItem> {
    const dir = this.inside(folderPath);
    await mkdir(dir, { recursive: true });
    const full = freePath(dir, slugify(def.name), '.yaml');
    // Always a new id: the definition may come from a copy, history or an import.
    // A copy is not the imported original, so re-importing must not match it.
    const { importedFrom: _source, ...rest } = def;
    const item: RequestItem = { kind: 'request', path: toRel(this.root, full), request: { ...rest, id: uuidv7() } };
    await this.saveRequest(item);
    return item;
  }

  async duplicateRequest(id: string): Promise<RequestItem> {
    const source = await this.find(id);
    if (source.kind !== 'request') throw new Error('Only requests can be duplicated');
    const full = this.inside(source.path);
    const stem = path.basename(full).replace(/\.ya?ml$/, '') + '-copy';
    const target = freePath(path.dirname(full), stem, '.yaml');
    const item: RequestItem = {
      kind: 'request',
      path: toRel(this.root, target),
      request: { ...structuredClone(source.request), id: uuidv7(), name: `${source.request.name} copy` },
    };
    delete item.request.importedFrom;
    await this.saveRequest(item);
    return item;
  }

  async createFolder(parentPath: string, name: string): Promise<FolderItem> {
    const full = freePath(this.inside(parentPath), slugify(name), '');
    const folder: FolderItem = { kind: 'folder', id: uuidv7(), name, path: toRel(this.root, full), items: [] };
    await this.saveFolder(folder);
    return folder;
  }

  async renameItem(id: string, newName: string): Promise<string> {
    const name = newName.trim();
    if (!name) throw new Error('A name is required');
    const item = await this.find(id);
    const full = this.inside(item.path);
    const base = path.basename(full);
    const ext = item.kind === 'request' ? path.extname(base) : '';
    // Keep the "03-" ordering prefix so the item stays where it was.
    const stem = (/^\d+[-_ ]*/.exec(base)?.[0] ?? '') + slugify(name);
    const target = stem + ext === base ? full : freePath(path.dirname(full), stem, ext);
    const newRel = toRel(this.root, target);

    if (item.kind === 'folder') {
      await this.saveFolder({ ...item, name }); // also writes the id if the old folder.yaml had none
      if (target !== full) await rename(full, target);
    } else {
      // Write the new file first (with the id), then remove the old one: a crash in
      // between leaves a duplicate, which the loader repairs, never a lost request.
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, serializeRequest({ ...item.request, name }), 'utf8');
      if (target !== full) {
        await rm(full, { force: true });
        const examples = full.replace(/\.ya?ml$/, '') + EXAMPLES_SUFFIX;
        if (existsSync(examples)) await rename(examples, target.replace(/\.ya?ml$/, '') + EXAMPLES_SUFFIX);
      }
    }
    this.pathIds.delete(item.path);
    this.pathIds.set(newRel, id);
    this.stale = true;
    return newRel;
  }

  /** Writes folder.yaml. Secret variable values go to local state (by folder id), never the file. */
  async saveFolder(folder: FolderItem): Promise<void> {
    const dir = this.inside(folder.path);
    if (dir === this.root) throw new Error('The collection root is not a folder; use saveCollectionMeta');
    folder.id ??= uuidv7();
    const secrets: Record<string, string> = {};
    for (const v of folder.variables ?? []) if (v.secret && v.value) secrets[v.key] = v.value;
    // Local first: if this fails, the shared file still has the old content and nothing is lost.
    if (Object.keys(secrets).length) await this.setLocalState({ folders: { [folder.id]: secrets } });
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, FOLDER_FILE), serializeFolder(folder), 'utf8');
    this.pathIds.set(folder.path, folder.id);
    this.stale = true;
  }

  async moveItem(id: string, newParentPath: string): Promise<void> {
    const item = await this.find(id);
    const source = this.inside(item.path);
    const parent = this.inside(newParentPath);
    if (parent !== this.root && !existsSync(path.join(parent))) throw new Error(`Folder not found: ${newParentPath}`);
    if (item.kind === 'folder' && (parent === source || parent.startsWith(source + path.sep))) {
      throw new Error('A folder cannot be moved into itself');
    }
    if (path.dirname(source) === parent) return;
    // An old file has no stored id; its id is derived from its path, so write it
    // down before the path changes. Otherwise the move would change the id.
    await this.persistId(item);

    const ext = path.extname(source);
    const stem = path.basename(source, ext);
    let target = path.join(parent, stem + ext);
    for (let i = 2; existsSync(target); i++) target = path.join(parent, `${stem}-${i}${ext}`);
    await rename(source, target);
    // Saved examples travel with their request.
    const examples = source.slice(0, -ext.length) + EXAMPLES_SUFFIX;
    if (item.kind === 'request' && existsSync(examples)) await rename(examples, target.slice(0, -ext.length) + EXAMPLES_SUFFIX);
    this.stale = true;
  }

  async deleteItem(id: string): Promise<void> {
    const item = await this.find(id);
    const full = this.inside(item.path);
    await this.remove(full);
    if (item.kind === 'request') {
      const examples = full.replace(/\.ya?ml$/, '') + EXAMPLES_SUFFIX;
      if (existsSync(examples)) await this.remove(examples);
    } else {
      // Local values of the deleted folders' variables go with them.
      const gone = [item, ...allFolders(item.items)].map((f) => f.id);
      const local = await this.getLocalState();
      const patch = Object.fromEntries(gone.filter((f) => local.folders?.[f]).map((f) => [f, null]));
      if (Object.keys(patch).length) await this.setLocalState({ folders: patch });
    }
    this.pathIds.delete(item.path);
    this.stale = true;
  }

  // ---------- collection and environments ----------

  async saveCollectionMeta(meta: CollectionMeta): Promise<void> {
    this.requireOpen();
    await saveCollectionMeta(this.root, meta);
    this.stale = true;
  }

  async saveEnvironment(env: EnvironmentInput): Promise<Environment> {
    this.requireOpen();
    const saved = await saveEnvironment(this.root, env);
    if (saved.path) this.pathIds.set(saved.path, saved.id);
    this.stale = true;
    return saved;
  }

  async deleteEnvironment(id: string): Promise<void> {
    const col = await this.current();
    const env = col.environments.find((e) => e.id === id);
    if (!env?.path) throw new Error(`Environment not found: ${id}`);
    await this.remove(this.inside(env.path));
    const local = await this.getLocalState();
    await this.setLocalState({
      environments: local.environments[id] ? { [id]: null } : undefined,
      activeEnvironment: local.activeEnvironment === id ? null : undefined,
    });
    this.pathIds.delete(env.path);
    this.stale = true;
  }

  // ---------- local state ----------

  async getLocalState(): Promise<LocalState> {
    this.requireOpen();
    return readLocalState(this.root);
  }

  async setLocalState(patch: LocalStatePatch): Promise<LocalState> {
    this.requireOpen();
    const next = applyLocalPatch(await readLocalState(this.root), patch);
    await writeLocalState(this.root, next);
    if (this.collection) this.collection.local = next;
    return next;
  }

  // ---------- saved examples ----------

  /** Saves a response under its request. Secrets are masked again here, whatever the caller did. */
  /**
   * Saves a response under its request. `opts.raw` is the body exactly as received:
   * binary bodies are written from it byte for byte. Secrets are masked again here.
   * Returns the example id.
   */
  async saveExample(requestId: string, ex: SavedExample, opts: { raw?: Uint8Array } = {}): Promise<string> {
    const req = await this.find(requestId);
    if (req.kind !== 'request') throw new Error('Examples belong to requests');
    const dir = this.inside(req.path).replace(/\.ya?ml$/, '') + EXAMPLES_SUFFIX;
    await mkdir(dir, { recursive: true });

    const col = await this.current();
    const secrets = col.environments.flatMap((e) => secretValuesFor(col, e)).concat(secretValuesFor(col));
    const mask = (s?: string) => (s === undefined ? s : maskSecrets(s, secrets));
    const maskMap = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, mask(v)!]));

    const id = isId(ex.id) ? ex.id : uuidv7();
    let file = (await this.findExampleFile(dir, id)) ?? path.join(dir, `${slugify(ex.name)}.yaml`);
    if (!(await this.findExampleFile(dir, id))) {
      for (let i = 2; existsSync(file); i++) file = path.join(dir, `${slugify(ex.name)}-${i}.yaml`);
    }

    const response: SavedExample['response'] = { ...ex.response, headers: maskMap(ex.response.headers), body: mask(ex.response.body) };
    const bodyName = (ext: string) => path.basename(file).replace(/\.ya?ml$/, '') + '.body' + ext;
    // Replacing an example: remove its old body file first (the name changes with the type).
    if (existsSync(file)) {
      const previous = ((YAML.parse(await readFile(file, 'utf8')) ?? {}) as SavedExample).response?.bodyFile;
      if (previous && isSafeName(previous)) await rm(path.join(dir, previous), { force: true });
    }
    if (ex.response.binary && opts.raw) {
      // Binary: the exact bytes, never through a string.
      const name = bodyName(extensionFor(header(response.headers, 'content-type'), true));
      await writeFile(path.join(dir, name), opts.raw);
      delete response.body;
      response.bodyFile = name;
      response.binary = true;
    } else if (response.body !== undefined && Buffer.byteLength(response.body) > EXAMPLE_INLINE_LIMIT) {
      const name = bodyName(extensionFor(header(response.headers, 'content-type')));
      await writeFile(path.join(dir, name), response.body, 'utf8');
      delete response.body;
      response.bodyFile = name;
    }
    const out = {
      id,
      name: ex.name,
      savedAt: ex.savedAt,
      request: { ...ex.request, url: mask(ex.request.url)!, headers: maskMap(ex.request.headers), body: mask(ex.request.body) },
      response,
    };
    await writeFile(file, YAML.stringify(out, { lineWidth: 0 }), 'utf8');
    return id;
  }

  /** One saved example, with a large text body read back from its file. Binary bodies stay in their file. */
  async getExample(requestId: string, exampleId: string): Promise<SavedExample> {
    const { dir, file } = await this.exampleLocation(requestId, exampleId);
    const ex = YAML.parse(await readFile(file, 'utf8')) as SavedExample;
    const bodyFile = ex.response?.bodyFile;
    if (bodyFile && !ex.response.binary && isSafeName(bodyFile) && existsSync(path.join(dir, bodyFile))) {
      ex.response.body = await readFile(path.join(dir, bodyFile), 'utf8');
    }
    return ex;
  }

  /** An example's body as stored: the exact bytes for binary bodies. */
  async readExampleBody(requestId: string, exampleId: string): Promise<Uint8Array> {
    const { dir, file } = await this.exampleLocation(requestId, exampleId);
    const ex = YAML.parse(await readFile(file, 'utf8')) as SavedExample;
    const bodyFile = ex.response?.bodyFile;
    if (bodyFile && isSafeName(bodyFile)) return new Uint8Array(await readFile(path.join(dir, bodyFile)));
    return Buffer.from(ex.response?.body ?? '', 'utf8');
  }

  private async exampleLocation(requestId: string, exampleId: string): Promise<{ dir: string; file: string }> {
    const req = await this.find(requestId);
    const dir = this.inside(req.path).replace(/\.ya?ml$/, '') + EXAMPLES_SUFFIX;
    const file = await this.findExampleFile(dir, exampleId);
    if (!file) throw new Error(`Example not found: ${exampleId}`);
    return { dir, file };
  }

  async deleteExample(requestId: string, exampleId: string): Promise<void> {
    const req = await this.find(requestId);
    const dir = this.inside(req.path).replace(/\.ya?ml$/, '') + EXAMPLES_SUFFIX;
    const file = await this.findExampleFile(dir, exampleId);
    if (!file) throw new Error(`Example not found: ${exampleId}`);
    const raw = (YAML.parse(await readFile(file, 'utf8')) ?? {}) as { response?: { bodyFile?: string } };
    await this.remove(file);
    const bodyFile = raw.response?.bodyFile;
    if (bodyFile && isSafeName(bodyFile) && existsSync(path.join(dir, bodyFile))) {
      await this.remove(path.join(dir, bodyFile));
    }
  }

  /** Saved examples of a request, newest first. */
  async listExamples(requestId: string): Promise<SavedExample[]> {
    const req = await this.find(requestId);
    const dir = this.inside(req.path).replace(/\.ya?ml$/, '') + EXAMPLES_SUFFIX;
    if (!existsSync(dir)) return [];
    const out: SavedExample[] = [];
    for (const f of (await readdir(dir)).filter(isYaml)) {
      try {
        out.push(YAML.parse(await readFile(path.join(dir, f), 'utf8')) as SavedExample);
      } catch {
        // A broken example file should not hide the others.
      }
    }
    return out.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
  }

  private async findExampleFile(dir: string, id: string): Promise<string | undefined> {
    if (!existsSync(dir)) return undefined;
    for (const f of (await readdir(dir)).filter(isYaml)) {
      const full = path.join(dir, f);
      try {
        if ((YAML.parse(await readFile(full, 'utf8')) as { id?: string })?.id === id) return full;
      } catch {
        // ignore unreadable files
      }
    }
    return undefined;
  }

  // ---------- events ----------

  on(event: StoreEventType | '*', cb: (e: StoreEvent) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(cb);
    return () => set!.delete(cb);
  }

  private emit(e: StoreEvent): void {
    for (const key of [e.type, '*']) for (const cb of this.listeners.get(key) ?? []) cb(e);
  }

  private startWatching(): void {
    const root = this.root;
    this.watcher = watch(root, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 20 },
      ignored: (p: string) => {
        const rel = toRel(root, p);
        if (!rel || rel === LOCAL_DIR || rel === `${LOCAL_DIR}/${LOCAL_FILE}`) return false;
        if (rel.startsWith(`${LOCAL_DIR}/`)) return true; // caches, temp files
        return /(^|\/)(node_modules|\.git)(\/|$)/.test(rel) || /^reports(\/|$)/.test(rel) || rel.endsWith('.tmp');
      },
    });
    this.watcher.on('all', (evt, full) => {
      void this.onDiskChange(evt, full).catch(() => undefined);
    });
  }

  private async onDiskChange(evt: string, full: string): Promise<void> {
    const rel = toRel(this.root, full);
    const removed = evt === 'unlink' || evt === 'unlinkDir';
    this.stale = true;

    const readId = async (file: string) => {
      try {
        const id = (YAML.parse(await readFile(file, 'utf8')) as { id?: unknown })?.id;
        return isId(id) ? id : undefined;
      } catch {
        return undefined;
      }
    };

    if (rel === `${LOCAL_DIR}/${LOCAL_FILE}`) return this.emit({ type: 'local.updated' });
    if (rel.startsWith(`${LOCAL_DIR}`)) return;
    if (rel === COLLECTION_FILE) return this.emit({ type: 'collection.updated' });
    if (rel.split('/').some((s) => s.endsWith(EXAMPLES_SUFFIX))) {
      if (evt === 'addDir' || evt === 'unlinkDir') return;
      return this.emit({ type: removed ? 'example.deleted' : 'example.updated', path: rel });
    }
    if (rel.startsWith(`${ENV_DIR}/`)) {
      if (!isYaml(rel)) return;
      if (removed) return this.emit({ type: 'env.deleted', path: rel, id: this.pathIds.get(rel) });
      return this.emit({ type: 'env.updated', path: rel, id: await readId(full) });
    }
    if (evt === 'addDir') return this.emit({ type: 'folder.updated', path: rel });
    if (evt === 'unlinkDir') return this.emit({ type: 'folder.deleted', path: rel, id: this.pathIds.get(rel) });
    if (path.basename(rel) === FOLDER_FILE) {
      const folder = path.posix.dirname(rel);
      return this.emit({ type: 'folder.updated', path: folder, id: removed ? this.pathIds.get(folder) : await readId(full) });
    }
    if (!isYaml(rel)) return;
    if (removed) return this.emit({ type: 'request.deleted', path: rel, id: this.pathIds.get(rel) });
    return this.emit({ type: 'request.updated', path: rel, id: await readId(full) });
  }

  // ---------- helpers ----------

  private requireOpen(): void {
    if (!this.root) throw new Error('No collection is open');
  }

  /** Resolves a collection-relative path and refuses anything outside the root. */
  inside(rel: string): string {
    this.requireOpen();
    const full = path.resolve(this.root, ...rel.split(/[\\/]/).filter(Boolean));
    if (full !== this.root && !full.startsWith(this.root + path.sep)) throw new Error(`Path is outside the collection: ${rel}`);
    return full;
  }

  /** The request or folder with this id. */
  async find(id: string): Promise<RequestItem | FolderItem> {
    const search = (items: CollectionItem[]): RequestItem | FolderItem | undefined => {
      for (const it of items) {
        if ((it.kind === 'folder' ? it.id : it.request.id) === id) return it;
        if (it.kind === 'folder') {
          const found = search(it.items);
          if (found) return found;
        }
      }
      return undefined;
    };
    let found = search((await this.current()).items);
    if (!found) found = search((await this.reload()).items);
    if (!found) throw new Error(`No request or folder with id ${id}`);
    return found;
  }

  /** Writes the item's id into its file if the file doesn't have one yet. */
  async persistId(item: RequestItem | FolderItem): Promise<void> {
    if (item.kind === 'request') {
      const raw = YAML.parse(await readFile(this.inside(item.path), 'utf8')) as { id?: unknown } | null;
      if (raw?.id !== item.request.id) await this.saveRequest(item);
      return;
    }
    const metaFile = path.join(this.inside(item.path), FOLDER_FILE);
    const raw = existsSync(metaFile) ? (YAML.parse(await readFile(metaFile, 'utf8')) as { id?: unknown } | null) : null;
    if (raw?.id !== item.id) await this.saveFolder(item);
  }

  private async remove(full: string): Promise<void> {
    if (this.opts.trash) return this.opts.trash(full);
    const s = await stat(full);
    await rm(full, { recursive: s.isDirectory(), force: true });
  }
}

function header(headers: Record<string, string>, name: string): string | undefined {
  return Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
}

/** A plain file name with no path parts: an example may only point at files next to it. */
function isSafeName(name: string): boolean {
  return !name.includes('/') && !name.includes('\\') && name !== '.' && name !== '..';
}
