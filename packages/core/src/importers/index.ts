import { existsSync } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { ENV_DIR, loadEnvironments, normalizeRequest, slugify } from '../collection.js';
import { uuidv7 } from '../ids.js';
import { isBundle, validateBundle } from '../bundle.js';
import { FileStore } from '../store/file-store.js';
import { mapToVariables } from '../variables.js';
import type { EnvironmentInput } from '../types.js';
import { isObject, str, Warnings, type ImportedCollection, type ImportedItem, type ImportResult } from './common.js';
import { parseOpenApi } from './openapi.js';
import { parsePostmanCollection, parsePostmanEnvironment, postmanVersion } from './postman.js';

export { countItems, type ImportedCollection, type ImportedItem, type ImportFormat, type ImportResult } from './common.js';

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
  });
  await mkdir(path.join(root, ENV_DIR), { recursive: true });

  const result: WriteResult = { root, requests: 0, folders: 0, environments: [], warnings: [] };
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

async function writeItems(store: FileStore, dir: string, items: ImportedItem[], result: WriteResult): Promise<void> {
  // Number-prefix everything so the on-disk order matches the source.
  const width = Math.max(2, String(items.length).length);
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const prefix = String(i + 1).padStart(width, '0');
    const stem = `${prefix}-${slugify(it.kind === 'folder' ? it.name : it.request.name).slice(0, 60).replace(/-+$/, '')}`;
    const rel = dir ? `${dir}/${stem}` : stem;
    if (it.kind === 'folder') {
      await store.saveFolder({ kind: 'folder', id: uuidv7(), name: it.name, path: rel, auth: it.auth, items: [] });
      result.folders++;
      await writeItems(store, rel, it.items, result);
    } else {
      try {
        // Validate exactly like loading would, so the written file always loads back.
        const { id: _sourceId, ...rest } = normalizeRequest(JSON.parse(JSON.stringify(it.request)));
        await store.saveRequest({ kind: 'request', path: `${rel}.yaml`, request: { id: uuidv7(), ...rest } });
        result.requests++;
      } catch (err) {
        result.warnings.push(`Skipped "${it.request.name}": ${(err as Error).message}`);
      }
    }
  }
}
