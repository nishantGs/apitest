import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import {
  COLLECTION_FILE,
  ENV_DIR,
  EXAMPLES_SUFFIX,
  FOLDER_FILE,
  foldersOf,
  loadCollection,
  serializeCollectionMeta,
  serializeEnvironment,
  serializeFolder,
  slugify,
} from './collection.js';
import { uuidv7 } from './ids.js';
import { isBinaryBody } from './response-files.js';
import { FORMAT_VERSION, type BundleSummary, type Collection, type CollectionItem, type FolderItem, type ScriptSet } from './types.js';

export type { BundleSummary } from './types.js';

/*
 * An apitest bundle: a whole collection (or one folder of it) in a single
 * portable file. It holds the collection's files exactly as they are on disk,
 * so importing it rebuilds the same collection: same ids, same layout, same
 * examples. Binary files (example bodies, upload files) are base64.
 *
 * Never included: .apitest/ (local values, secrets, caches). collection.yaml
 * and environments are re-serialized on the way out, which drops any secret
 * value an old-format file may still hold inline.
 */

export const BUNDLE_VERSION = 1;
export const BUNDLE_EXTENSION = '.apitest.json';
/** Refuse to build or read bundles bigger than this. */
const MAX_BUNDLE_BYTES = 200 * 1024 * 1024;

export type BundleFile = string | { base64: string };

export interface ApitestBundle {
  apitestBundle: typeof BUNDLE_VERSION;
  name: string;
  exportedAt: string;
  /** Format version of the files inside (collection.yaml formatVersion). */
  formatVersion: number;
  /** Set when only one folder was exported. */
  folder?: string;
  /** Collection-relative path ('/' separated) -> file content. */
  files: Record<string, BundleFile>;
}

export interface BundleOptions {
  /** Export only this folder (collection-relative path), with the collection settings around it. */
  folder?: string;
  /** Environment ids or names to include, or 'all'. Default: none. */
  environments?: string[] | 'all';
  /** Saved examples (with their bodies). Default true. */
  includeExamples?: boolean;
}


const isYaml = (f: string) => f.endsWith('.yaml') || f.endsWith('.yml');
const rel = (root: string, full: string) => path.relative(root, full).split(path.sep).join('/');

async function fileContent(full: string): Promise<BundleFile> {
  const bytes = await readFile(full);
  return isBinaryBody(undefined, bytes) ? { base64: bytes.toString('base64') } : bytes.toString('utf8');
}

function findFolder(items: CollectionItem[], p: string): FolderItem | undefined {
  for (const it of items) {
    if (it.kind !== 'folder') continue;
    if (it.path === p) return it;
    const found = findFolder(it.items, p);
    if (found) return found;
  }
  return undefined;
}

/** Builds a bundle from a loaded collection (reads the files it points at). */
export async function exportBundle(collection: Collection, opts: BundleOptions = {}): Promise<{ bundle: ApitestBundle; summary: BundleSummary }> {
  const root = collection.root;
  const files: Record<string, BundleFile> = {};
  const add = async (full: string) => {
    files[rel(root, full)] = await fileContent(full);
  };

  // Script files (`file:` scripts) travel with the collection.
  const scriptFiles = new Set<string>();
  const addScripts = (s?: ScriptSet) => {
    for (const src of [s?.pre, s?.post]) if (src && typeof src === 'object') scriptFiles.add(src.file);
  };
  // folder.yaml is re-serialized too, so a secret value typed into it by hand can't leave.
  const addFolder = (f: FolderItem) => {
    files[`${f.path}/${FOLDER_FILE}`] = serializeFolder(f);
    addScripts(f.scripts);
  };

  let items = collection.items;
  let name = collection.name;
  let id = collection.id;
  const folderPath = opts.folder?.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (folderPath) {
    const folder = findFolder(collection.items, folderPath);
    if (!folder) throw new Error(`Folder not found: ${opts.folder}`);
    items = [folder];
    name = `${collection.name} - ${folder.name}`;
    id = uuidv7(); // a folder becomes a collection of its own
    // Keep the folders above it (their folder.yaml holds auth, variables and scripts the requests inherit).
    for (const above of foldersOf(collection.items, folderPath).slice(0, -1)) {
      if (existsSync(path.join(root, ...above.path.split('/'), FOLDER_FILE))) addFolder(above);
    }
  }

  // Re-serialized: secret values never leave, and old formats come out current.
  files[COLLECTION_FILE] = serializeCollectionMeta({
    id,
    name,
    variables: collection.variables,
    auth: collection.auth,
    scripts: collection.scripts,
    description: collection.description,
  });
  addScripts(collection.scripts);

  const summary: BundleSummary = { name, requests: 0, folders: 0, examples: 0, environments: [] };
  const uploads = new Set<string>();
  const walk = async (list: CollectionItem[]) => {
    for (const it of list) {
      const full = path.join(root, ...it.path.split('/'));
      if (it.kind === 'folder') {
        summary.folders++;
        if (existsSync(path.join(full, FOLDER_FILE))) addFolder(it);
        await walk(it.items);
        continue;
      }
      summary.requests++;
      await add(full);
      addScripts(it.request.scripts);
      for (const f of Object.values(it.request.body?.type === 'multipart' ? (it.request.body.files ?? {}) : {})) uploads.add(f);
      const exDir = full.replace(/\.ya?ml$/, '') + EXAMPLES_SUFFIX;
      if (opts.includeExamples !== false && existsSync(exDir)) {
        for (const f of await readdir(exDir)) {
          if (isYaml(f)) summary.examples++;
          await add(path.join(exDir, f));
        }
      }
    }
  };
  await walk(items);

  // Files that multipart bodies upload and script files, when they live inside the collection.
  for (const f of [...uploads, ...scriptFiles]) {
    if (/\{\{/.test(f)) continue;
    const full = path.resolve(root, f);
    if (full.startsWith(path.resolve(root) + path.sep) && existsSync(full) && (await stat(full)).isFile()) await add(full);
  }

  const wanted = opts.environments ?? [];
  for (const env of collection.environments) {
    if (wanted !== 'all' && !wanted.includes(env.id) && !wanted.includes(env.name)) continue;
    files[env.path ?? `${ENV_DIR}/${slugify(env.name)}.yaml`] = serializeEnvironment(env);
    summary.environments.push(env.name);
  }

  const bundle: ApitestBundle = {
    apitestBundle: BUNDLE_VERSION,
    name,
    exportedAt: new Date().toISOString(),
    formatVersion: FORMAT_VERSION,
    ...(folderPath ? { folder: folderPath } : {}),
    files,
  };
  if (JSON.stringify(bundle).length > MAX_BUNDLE_BYTES) throw new Error('This collection is too large to export as one file (over 200 MB).');
  return { bundle, summary };
}

export const isBundle = (doc: unknown): doc is ApitestBundle =>
  !!doc && typeof doc === 'object' && (doc as Record<string, unknown>).apitestBundle !== undefined;

/** A path inside a bundle must stay inside the collection: relative, no '..', no drive letters, no .apitest. */
function checkBundlePath(p: string): void {
  const bad =
    !p ||
    p.includes('\\') ||
    p.startsWith('/') ||
    /^[a-zA-Z]:/.test(p) ||
    p.split('/').some((s) => s === '..' || s === '.' || s === '') ||
    p.split('/')[0] === '.apitest' ||
    /[\x00-\x1f<>:"|?*]/.test(p);
  if (bad) throw new Error(`The bundle contains an unsafe file path: ${JSON.stringify(p)}`);
}

/** Checks a parsed bundle and returns it typed. Throws a readable error for anything unexpected. */
export function validateBundle(doc: unknown): ApitestBundle {
  if (!isBundle(doc)) throw new Error('Not an apitest bundle');
  if (doc.apitestBundle !== BUNDLE_VERSION) {
    throw new Error(`This bundle is version ${String(doc.apitestBundle)}; this apitest reads version ${BUNDLE_VERSION}. Update apitest to open it.`);
  }
  if (typeof doc.formatVersion === 'number' && doc.formatVersion > FORMAT_VERSION) {
    throw new Error(`This bundle uses collection format ${doc.formatVersion}; this apitest reads up to ${FORMAT_VERSION}. Update apitest to open it.`);
  }
  if (!doc.files || typeof doc.files !== 'object') throw new Error('The bundle has no files');
  for (const [p, v] of Object.entries(doc.files)) {
    checkBundlePath(p);
    const ok = typeof v === 'string' || (!!v && typeof v === 'object' && typeof (v as { base64?: unknown }).base64 === 'string');
    if (!ok) throw new Error(`The bundle entry ${p} is not a file`);
  }
  if (typeof doc.files[COLLECTION_FILE] !== 'string') throw new Error('The bundle has no collection.yaml');
  return doc;
}

/** What a bundle contains, without writing anything (for the import preview). */
export function summarizeBundle(bundle: ApitestBundle): BundleSummary {
  const paths = Object.keys(bundle.files);
  const inExamples = (p: string) => p.split('/').some((s) => s.endsWith(EXAMPLES_SUFFIX));
  const requests = paths.filter(
    (p) => isYaml(p) && p !== COLLECTION_FILE && !p.startsWith(`${ENV_DIR}/`) && !p.endsWith(`/${FOLDER_FILE}`) && !inExamples(p),
  );
  const folders = new Set<string>();
  for (const p of requests) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
  }
  const environments: string[] = [];
  for (const p of paths.filter((x) => x.startsWith(`${ENV_DIR}/`) && isYaml(x))) {
    try {
      const raw = YAML.parse(bundle.files[p] as string) as { name?: unknown };
      environments.push(typeof raw?.name === 'string' ? raw.name : path.posix.basename(p).replace(/\.ya?ml$/, ''));
    } catch {
      environments.push(path.posix.basename(p));
    }
  }
  const examples = paths.filter((p) => inExamples(p) && isYaml(p)).length;
  return { name: bundle.name, requests: requests.length, folders: folders.size, examples, environments };
}

/**
 * Writes a bundle into a new (or empty) folder and loads it back to check it.
 * Returns the collection and any files that did not load.
 */
export async function writeBundle(dir: string, bundle: ApitestBundle): Promise<{ root: string; collection: Collection; warnings: string[] }> {
  const valid = validateBundle(bundle);
  const root = path.resolve(dir);
  if (existsSync(root) && (await readdir(root)).length > 0) {
    throw new Error(`Folder is not empty: ${root}. Choose a new or empty folder.`);
  }
  for (const [p, content] of Object.entries(valid.files)) {
    const full = path.join(root, ...p.split('/'));
    // Belt and braces: the path checks above already keep everything inside root.
    if (!full.startsWith(root + path.sep)) throw new Error(`The bundle contains an unsafe file path: ${p}`);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, typeof content === 'string' ? content : Buffer.from(content.base64, 'base64'));
  }
  await mkdir(path.join(root, ENV_DIR), { recursive: true });
  const collection = await loadCollection(root);
  return { root, collection, warnings: collection.errors.map((e) => `${e.path}: ${e.message}`) };
}

export const bundleFileName = (name: string) => `${slugify(name)}${BUNDLE_EXTENSION}`;
