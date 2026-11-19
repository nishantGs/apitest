import { existsSync } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { ENV_DIR, loadEnvironments, normalizeRequest, serializeFolder, serializeRequest, slugify } from '../collection.js';
import { uuidv7 } from '../ids.js';
import { isBundle, validateBundle } from '../bundle.js';
import { FileStore } from '../store/file-store.js';
import { mapToVariables } from '../variables.js';
import type { CollectionItem, EnvironmentInput, FolderItem, RequestDef, RequestItem } from '../types.js';
import { isObject, str, Warnings, type ImportedCollection, type ImportedExample, type ImportedItem, type ImportResult } from './common.js';
import { parseOpenApi } from './openapi.js';
import { parsePostmanCollection, parsePostmanEnvironment, postmanVersion } from './postman.js';

export { countItems, type ImportedCollection, type ImportedExample, type ImportedItem, type ImportFormat, type ImportResult } from './common.js';

export const IMPORT_FORMATS_HELP =
  'an apitest bundle (.apitest.json), Postman collection v2.0/v2.1, Postman environment, OpenAPI 3.0/3.1 or Swagger 2.0 (JSON or YAML)';

/**
 * Detects the format of an exported file and converts it.
 * Throws with a readable message for unknown or unsupported files.
 */
export function parseImport(text: string): ImportResult {
  let doc: unknown;
  const trimmed = text.replace(/^﻿/, '').trim();
  if (!trimmed) throw new Error('The file is empty');
  try {
    doc = JSON.parse(trimmed);
  } catch {
    try {
      doc = YAML.parse(trimmed, { maxAliasCount: 1000 });
    } catch (err) {
      throw new Error(`The file is neither valid JSON nor YAML: ${(err as Error).message}`);
    }
  }
  if (!isObject(doc)) throw new Error(`Unrecognized file. Supported: ${IMPORT_FORMATS_HELP}.`);

  // Postman API responses wrap the collection: { "collection": { "info": ... } }
  let d: Record<string, unknown> = doc;
  if (isObject(d.collection) && isObject(d.collection.info)) d = d.collection;
  if (isObject(d.environment) && Array.isArray(d.environment.values)) d = d.environment;

  const warn = new Warnings();

  // An apitest bundle is our own format: nothing to convert.
  if (isBundle(d)) {
    return { format: 'apitest', formatLabel: 'apitest bundle', bundle: validateBundle(d), environments: [], warnings: [] };
  }

  if (typeof d.openapi === 'string' && d.openapi.startsWith('3')) {
    const { collection, environments } = parseOpenApi(d, warn);
    return { format: 'openapi', formatLabel: `OpenAPI ${d.openapi}`, collection, environments, warnings: warn.list() };
  }
  if (str(d.swagger).startsWith('2')) {
    const { collection, environments } = parseOpenApi(d, warn);
    return { format: 'swagger', formatLabel: `Swagger ${str(d.swagger)}`, collection, environments, warnings: warn.list() };
  }
  if (isObject(d.info) && (Array.isArray(d.item) || str(d.info.schema).includes('getpostman') || d.info._postman_id)) {
    const collection = parsePostmanCollection(d, warn);
    return {
      format: 'postman',
      formatLabel: `Postman collection v${postmanVersion(d)}`,
      collection,
      environments: [],
      warnings: warn.list(),
    };
  }
  if (Array.isArray(d.values) && (d._postman_variable_scope || typeof d.name === 'string')) {
    const env = parsePostmanEnvironment(d, warn);
    const scope = str(d._postman_variable_scope);
    return {
      format: 'postman-environment',
      formatLabel: scope === 'globals' ? 'Postman globals' : 'Postman environment',
      environments: [env],
      warnings: warn.list(),
    };
  }
  if (Array.isArray(d.requests) && (Array.isArray(d.order) || d.folders)) {
    throw new Error('This is a Postman v1 collection, which is no longer supported. In Postman, export it again as "Collection v2.1".');
  }
  if (typeof d.openapi === 'string') throw new Error(`OpenAPI ${d.openapi} is not supported. Use OpenAPI 3.x or Swagger 2.0.`);
  if (d._type === 'export' && Array.isArray(d.resources)) {
    throw new Error('This looks like an Insomnia export, which is not supported yet. Export it from Insomnia as a Postman v2.1 collection or OpenAPI file.');
  }
  throw new Error(`Unrecognized file. Supported: ${IMPORT_FORMATS_HELP}.`);
}

export interface WriteResult {
  root: string;
  requests: number;
  folders: number;
  /** Saved examples written (Postman saved responses, OpenAPI response examples). */
  examples: number;
  environments: string[];
  /** Requests that failed validation and were not written. */
  warnings: string[];
}

/**
 * Writes an imported collection as a new collection folder, through FileStore:
 * every item gets a fresh id and secret values go to local state, never into
 * shared files. Refuses a folder that already has files in it.
 */
export async function writeImportedCollection(
  dir: string,
  collection: ImportedCollection,
  environments: EnvironmentInput[] = [],
): Promise<WriteResult> {
  const root = path.resolve(dir);
  if (existsSync(root) && (await readdir(root)).length > 0) {
    throw new Error(`Folder is not empty: ${root}. Choose a new or empty folder.`);
  }
  await mkdir(root, { recursive: true });
  const store = new FileStore();
  await store.open(root);
  await store.saveCollectionMeta({
    id: uuidv7(),
    name: collection.name,
    variables: mapToVariables(collection.variables),
    auth: collection.auth,
    ...(collection.scripts ? { scripts: collection.scripts } : {}),
    ...(collection.description ? { description: collection.description } : {}),
  });
  await mkdir(path.join(root, ENV_DIR), { recursive: true });

  const result: WriteResult = { root, requests: 0, folders: 0, examples: 0, environments: [], warnings: [] };
  await writeItems(store, '', collection.items, result);
  result.environments = await addEnvironments(root, environments, store);
  return result;
}

/** Saves environments into a collection, renaming any whose name is already taken. Returns the names used. */
export async function addEnvironments(root: string, environments: EnvironmentInput[], store?: FileStore): Promise<string[]> {
  const s = store ?? new FileStore();
  if (!store) await s.open(root);
  const taken = new Set((await loadEnvironments(root)).envs.map((e) => e.name.toLowerCase()));
  const names: string[] = [];
  for (const env of environments) {
    let name = env.name;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${env.name} ${i}`;
    taken.add(name.toLowerCase());
    // A fresh id: importing the same file twice gives two environments, not one overwritten.
    await s.saveEnvironment({ name, variables: env.variables });
    names.push(name);
  }
  return names;
}

/** "03-get-user": numbered so the on-disk order matches the source. */
function stemFor(index: number, width: number, name: string): string {
  return `${String(index).padStart(width, '0')}-${slugify(name).slice(0, 60).replace(/-+$/, '')}`;
}

async function writeItems(store: FileStore, dir: string, items: ImportedItem[], result: WriteResult): Promise<void> {
  const width = Math.max(2, String(items.length).length);
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const stem = stemFor(i + 1, width, it.kind === 'folder' ? it.name : it.request.name);
    await writeItem(store, dir ? `${dir}/${stem}` : stem, it, result);
  }
}

/** Writes one new item at `rel` (no extension); a folder with everything inside it. */
async function writeItem(store: FileStore, rel: string, it: ImportedItem, result: WriteResult): Promise<void> {
  if (it.kind === 'folder') {
    await store.saveFolder({
      kind: 'folder',
      id: uuidv7(),
      name: it.name,
      path: rel,
      auth: it.auth,
      ...(it.scripts ? { scripts: it.scripts } : {}),
      ...(it.description ? { description: it.description } : {}),
      ...(it.importedFrom ? { importedFrom: it.importedFrom } : {}),
      items: [],
    });
    result.folders++;
    await writeItems(store, rel, it.items, result);
    return;
  }
  let def: RequestDef;
  try {
    // Validate exactly like loading would, so the written file always loads back.
    const { id: _sourceId, ...rest } = normalizeRequest(JSON.parse(JSON.stringify(it.request)));
    def = { id: uuidv7(), ...rest };
    await store.saveRequest({ kind: 'request', path: `${rel}.yaml`, request: def });
    result.requests++;
  } catch (err) {
    result.warnings.push(`Skipped "${it.request.name}": ${(err as Error).message}`);
    return;
  }
  await writeExamples(store, def, it.examples ?? [], new Set(), result);
}

async function writeExamples(store: FileStore, def: RequestDef, examples: ImportedExample[], existingNames: Set<string>, result: WriteResult): Promise<void> {
  const savedAt = new Date().toISOString();
  for (const ex of examples) {
    if (existingNames.has(ex.name.toLowerCase())) continue;
    try {
      await store.saveExample(def.id!, {
        id: uuidv7(),
        name: ex.name,
        savedAt,
        // OpenAPI examples have no request of their own: describe the request they belong to.
        request: ex.request ?? { method: def.method, url: def.url, headers: {} },
        response: ex.response,
      });
      existingNames.add(ex.name.toLowerCase());
      result.examples++;
    } catch (err) {
      result.warnings.push(`Skipped example "${ex.name}" of "${def.name}": ${(err as Error).message}`);
    }
  }
}

// ---------- updating a collection imported earlier ----------

export interface UpdateResult extends WriteResult {
  /** Requests and folders that matched an earlier import and changed. */
  updated: { requests: number; folders: number };
  /** Items imported earlier that are no longer in the source (left as they are). */
  notInSource: string[];
  /** Environments skipped because one with that name exists. */
  skippedEnvironments: string[];
}

/**
 * Imports the same source again into a collection it was imported into
 * before. Items are matched by `importedFrom`:
 * - a matched request keeps its id, file and everything the source doesn't
 *   set (your assertions, scripts, retries); fields the source sets replace yours;
 * - new requests and folders are added (numbered after what is there);
 * - saved examples are added when no example of that name exists;
 * - nothing is deleted: items gone from the source are listed in `notInSource`;
 * - collection variables are added when missing, never overwritten;
 * - environments are added unless one with the same name exists.
 */
export async function updateImportedCollection(
  dir: string,
  imported: ImportedCollection,
  environments: EnvironmentInput[] = [],
): Promise<UpdateResult> {
  const root = path.resolve(dir);
  if (!existsSync(path.join(root, 'collection.yaml'))) throw new Error(`No collection.yaml in ${root}`);
  const store = new FileStore();
  const col = await store.open(root);

  const requests = new Map<string, RequestItem>();
  const folders = new Map<string, FolderItem>();
  const walk = (items: CollectionItem[]) => {
    for (const it of items) {
      if (it.kind === 'folder') {
        if (it.importedFrom) folders.set(it.importedFrom, it);
        walk(it.items);
      } else if (it.request.importedFrom) requests.set(it.request.importedFrom, it);
    }
  };
  walk(col.items);
  if (!requests.size && !folders.size) {
    throw new Error(
      `"${col.name}" has no imported requests to update (it was not imported, or was imported before updates were possible). Import the file as a new collection instead.`,
    );
  }

  const result: UpdateResult = {
    root,
    requests: 0,
    folders: 0,
    examples: 0,
    environments: [],
    warnings: [],
    updated: { requests: 0, folders: 0 },
    notInSource: [],
    skippedEnvironments: [],
  };
  const seen = new Set<string>();

  // Collection: add missing variables; take the source's auth; keep your scripts and description.
  const known = new Set(col.variables.map((v) => v.key));
  const added = mapToVariables(imported.variables).filter((v) => !known.has(v.key));
  const nextAuth = imported.auth ?? col.auth;
  if (added.length || JSON.stringify(nextAuth ?? null) !== JSON.stringify(col.auth ?? null)) {
    await store.saveCollectionMeta({
      id: col.id,
      name: col.name,
      variables: [...col.variables, ...added],
      ...(nextAuth ? { auth: nextAuth } : {}),
      ...(col.scripts ? { scripts: col.scripts } : {}),
      ...(col.description ? { description: col.description } : {}),
    });
  }

  const merge = async (dirPath: string, existing: CollectionItem[], items: ImportedItem[]) => {
    let next = existing.length + 1;
    const width = Math.max(2, String(existing.length + items.length).length);
    const freeStem = (name: string, ext: string) => {
      const inDir = (stem: string) => path.join(root, ...(dirPath ? dirPath.split('/') : []), stem + ext);
      let stem = stemFor(next++, width, name);
      while (existsSync(inDir(stem))) stem = stemFor(next++, width, name);
      return dirPath ? `${dirPath}/${stem}` : stem;
    };
    for (const it of items) {
      if (it.kind === 'folder') {
        const match = it.importedFrom ? folders.get(it.importedFrom) : undefined;
        if (!match) {
          await writeItem(store, freeStem(it.name, ''), it, result);
          continue;
        }
        seen.add(it.importedFrom!);
        const nextFolder: FolderItem = {
          ...match,
          name: it.name,
          auth: it.auth ?? match.auth,
          scripts: match.scripts ?? it.scripts,
          description: match.description ?? it.description,
        };
        if (serializeFolder(nextFolder) !== serializeFolder(match)) {
          await store.saveFolder(nextFolder);
          result.updated.folders++;
        }
        await merge(match.path, match.items, it.items);
        continue;
      }
      const match = it.request.importedFrom ? requests.get(it.request.importedFrom) : undefined;
      if (!match) {
        await writeItem(store, freeStem(it.request.name, '.yaml'), it, result);
        continue;
      }
      seen.add(it.request.importedFrom!);
      let def: RequestDef;
      try {
        const { id: _sourceId, ...source } = normalizeRequest(JSON.parse(JSON.stringify(it.request)));
        // Your scripts win over a commented-out copy of the source's.
        if (match.request.scripts) delete source.scripts;
        def = { ...match.request, ...source, id: match.request.id };
      } catch (err) {
        result.warnings.push(`Skipped "${it.request.name}": ${(err as Error).message}`);
        continue;
      }
      if (serializeRequest(def) !== serializeRequest(match.request)) {
        await store.saveRequest({ kind: 'request', path: match.path, request: def });
        result.updated.requests++;
      }
      const names = new Set((match.examples ?? []).map((e) => e.name.toLowerCase()));
      await writeExamples(store, def, it.examples ?? [], names, result);
    }
  };
  await merge('', col.items, imported.items);

  for (const [source, item] of folders) if (!seen.has(source)) result.notInSource.push(item.path);
  for (const [source, item] of requests) if (!seen.has(source)) result.notInSource.push(item.path);

  const taken = new Set(col.environments.map((e) => e.name.toLowerCase()));
  result.skippedEnvironments = environments.filter((e) => taken.has(e.name.toLowerCase())).map((e) => e.name);
  result.environments = await addEnvironments(
    root,
    environments.filter((e) => !taken.has(e.name.toLowerCase())),
    store,
  );
  return result;
}
