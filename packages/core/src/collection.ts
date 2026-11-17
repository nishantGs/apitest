import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { parseAssertions, serializeAssertions } from './assertions.js';
import {
  HTTP_METHODS,
  type Auth,
  type Body,
  type Collection,
  type CollectionItem,
  type Environment,
  type FolderItem,
  type HttpMethod,
  type RequestDef,
  type RequestItem,
} from './types.js';

/*
 * On-disk layout (designed to be diff-friendly in git):
 *
 *   my-api/
 *     collection.yaml          name, variables, default auth
 *     environments/
 *       local.yaml             variables, secrets
 *       staging.yaml
 *     01-login.yaml            a request
 *     users/                   a folder
 *       folder.yaml            optional: name, seq
 *       01-create-user.yaml
 */

const COLLECTION_FILE = 'collection.yaml';
const FOLDER_FILE = 'folder.yaml';
const ENV_DIR = 'environments';
const SKIP_DIRS = new Set([ENV_DIR, 'node_modules', 'reports']);

const isYaml = (f: string) => f.endsWith('.yaml') || f.endsWith('.yml');

async function readYaml(file: string): Promise<unknown> {
  const text = await readFile(file, 'utf8');
  return YAML.parse(text) ?? {};
}

function asStringMap(v: unknown, what: string): Record<string, string> | undefined {
  if (v == null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error(`"${what}" must be a map of key: value`);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) out[k] = val == null ? '' : typeof val === 'string' ? val : String(val);
  return out;
}

function normalizeAuth(v: unknown): Auth | undefined {
  if (v == null) return undefined;
  if (typeof v !== 'object') throw new Error('"auth" must be an object');
  const a = v as Record<string, unknown>;
  const type = String(a.type ?? '');
  switch (type) {
    case 'none':
    case 'inherit':
      return { type };
    case 'bearer':
      return { type, token: String(a.token ?? '') };
    case 'basic':
      return { type, username: String(a.username ?? ''), password: String(a.password ?? '') };
    case 'apikey':
      return { type, key: String(a.key ?? ''), value: String(a.value ?? ''), in: a.in === 'query' ? 'query' : 'header' };
    default:
      throw new Error(`Unknown auth type "${type}". Use none, inherit, bearer, basic or apikey`);
  }
}

function normalizeBody(v: unknown): Body | undefined {
  if (v == null) return undefined;
  if (typeof v !== 'object') throw new Error('"body" must be an object with a "type"');
  const b = v as Record<string, unknown>;
  switch (b.type) {
    case 'none':
      return { type: 'none' };
    case 'json':
      return { type: 'json', content: b.content ?? null };
    case 'text':
      return { type: 'text', content: String(b.content ?? ''), contentType: b.contentType as string | undefined };
    case 'form':
      return { type: 'form', fields: asStringMap(b.fields, 'body.fields') ?? {} };
    case 'multipart':
      return { type: 'multipart', fields: asStringMap(b.fields, 'body.fields'), files: asStringMap(b.files, 'body.files') };
    default:
      throw new Error(`Unknown body type "${String(b.type)}". Use none, json, text, form or multipart`);
  }
}

/** Validate and normalize a raw (parsed YAML) request. */
export function normalizeRequest(raw: unknown, fallbackName = 'Untitled'): RequestDef {
  if (!raw || typeof raw !== 'object') throw new Error('Request file is empty or not an object');
  const r = raw as Record<string, unknown>;
  const method = String(r.method ?? 'GET').toUpperCase() as HttpMethod;
  if (!HTTP_METHODS.includes(method)) throw new Error(`Unsupported method "${method}"`);
  if (typeof r.url !== 'string' || !r.url.trim()) throw new Error('"url" is required');
  const def: RequestDef = { name: typeof r.name === 'string' && r.name ? r.name : fallbackName, method, url: r.url };
  if (typeof r.seq === 'number') def.seq = r.seq;
  const params = asStringMap(r.params, 'params');
  if (params) def.params = params;
  const headers = asStringMap(r.headers, 'headers');
  if (headers) def.headers = headers;
  const body = normalizeBody(r.body);
  if (body) def.body = body;
  const auth = normalizeAuth(r.auth);
  if (auth) def.auth = auth;
  const assert = parseAssertions(r.assert);
  if (assert.length) def.assert = assert;
  const extract = asStringMap(r.extract, 'extract');
  if (extract) def.extract = extract;
  if (typeof r.timeoutMs === 'number') def.timeoutMs = r.timeoutMs;
  return def;
}

/** Serialize a request to the readable YAML format. */
export function serializeRequest(def: RequestDef): string {
  const out: Record<string, unknown> = { name: def.name };
  if (def.seq !== undefined) out.seq = def.seq;
  out.method = def.method;
  out.url = def.url;
  if (def.params && Object.keys(def.params).length) out.params = def.params;
  if (def.headers && Object.keys(def.headers).length) out.headers = def.headers;
  if (def.auth && def.auth.type !== 'inherit') out.auth = def.auth;
  if (def.body && def.body.type !== 'none') out.body = def.body;
  if (def.assert?.length) out.assert = serializeAssertions(def.assert);
  if (def.extract && Object.keys(def.extract).length) out.extract = def.extract;
  if (def.timeoutMs !== undefined) out.timeoutMs = def.timeoutMs;
  return YAML.stringify(out, { lineWidth: 0 });
}

const nameFromFile = (file: string) =>
  path
    .basename(file)
    .replace(/\.ya?ml$/, '')
    .replace(/^\d+[-_ ]*/, '')
    .replace(/[-_]+/g, ' ') || path.basename(file);

async function loadFolder(
  root: string,
  dir: string,
  errors: Collection['errors'],
): Promise<{ items: CollectionItem[] }> {
  const entries = await readdir(dir, { withFileTypes: true });
  const items: { item: CollectionItem; seq: number; sortName: string }[] = [];

  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    const rel = path.relative(root, full).split(path.sep).join('/');

    if (ent.isDirectory()) {
      if (dir === root && SKIP_DIRS.has(ent.name)) continue;
      let name = ent.name;
      let seq = Infinity;
      const folderFile = path.join(full, FOLDER_FILE);
      if (existsSync(folderFile)) {
        try {
          const meta = (await readYaml(folderFile)) as Record<string, unknown>;
          if (typeof meta.name === 'string') name = meta.name;
          if (typeof meta.seq === 'number') seq = meta.seq;
        } catch (err) {
          errors.push({ path: `${rel}/${FOLDER_FILE}`, message: (err as Error).message });
        }
      }
      const sub = await loadFolder(root, full, errors);
      const folder: FolderItem = { kind: 'folder', name, path: rel, items: sub.items };
      items.push({ item: folder, seq, sortName: ent.name });
    } else if (ent.isFile() && isYaml(ent.name)) {
      if (ent.name === FOLDER_FILE || (dir === root && ent.name === COLLECTION_FILE)) continue;
      try {
        const request = normalizeRequest(await readYaml(full), nameFromFile(ent.name));
        const item: RequestItem = { kind: 'request', path: rel, request };
        items.push({ item, seq: request.seq ?? Infinity, sortName: ent.name });
      } catch (err) {
        errors.push({ path: rel, message: (err as Error).message });
      }
    }
  }

  items.sort((a, b) => (a.seq !== b.seq ? a.seq - b.seq : a.sortName.localeCompare(b.sortName, undefined, { numeric: true })));
  return { items: items.map((i) => i.item) };
}

export async function loadEnvironments(root: string): Promise<{ envs: Environment[]; errors: Collection['errors'] }> {
  const dir = path.join(root, ENV_DIR);
  const envs: Environment[] = [];
  const errors: Collection['errors'] = [];
  if (!existsSync(dir)) return { envs, errors };
  for (const f of (await readdir(dir)).filter(isYaml).sort()) {
    try {
      envs.push(parseEnvironment(await readYaml(path.join(dir, f)), f.replace(/\.ya?ml$/, '')));
    } catch (err) {
      errors.push({ path: `${ENV_DIR}/${f}`, message: (err as Error).message });
    }
  }
  return { envs, errors };
}

export function parseEnvironment(raw: unknown, fallbackName: string): Environment {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    name: typeof r.name === 'string' ? r.name : fallbackName,
    variables: asStringMap(r.variables, 'variables') ?? {},
    secrets: Array.isArray(r.secrets) ? r.secrets.map(String) : undefined,
  };
}

export async function loadCollection(rootDir: string): Promise<Collection> {
  const root = path.resolve(rootDir);
  if (!existsSync(root)) throw new Error(`Collection folder not found: ${root}`);
  const errors: Collection['errors'] = [];

  let name = path.basename(root);
  let variables: Record<string, string> = {};
  let auth: Auth | undefined;
  const colFile = path.join(root, COLLECTION_FILE);
  if (existsSync(colFile)) {
    try {
      const meta = (await readYaml(colFile)) as Record<string, unknown>;
      if (typeof meta.name === 'string') name = meta.name;
      variables = asStringMap(meta.variables, 'variables') ?? {};
      auth = normalizeAuth(meta.auth);
    } catch (err) {
      errors.push({ path: COLLECTION_FILE, message: (err as Error).message });
    }
  }

  const { items } = await loadFolder(root, root, errors);
  const env = await loadEnvironments(root);
  errors.push(...env.errors);
  return { name, root, variables, auth, items, environments: env.envs, errors };
}

/** All requests in run order. Optionally only those under a folder path. */
export function flattenRequests(items: CollectionItem[], folder?: string): RequestItem[] {
  const out: RequestItem[] = [];
  // Accept Windows-style "users\admin" as well as "users/admin"
  const prefix = folder?.replace(/\\/g, '/').replace(/^\.?\/*|\/+$/g, '');
  const walk = (list: CollectionItem[]) => {
    for (const it of list) {
      if (it.kind === 'folder') walk(it.items);
      else if (!prefix || it.path === prefix || it.path.startsWith(prefix + '/')) out.push(it);
    }
  };
  walk(items);
  return out;
}

export async function saveRequest(root: string, relPath: string, def: RequestDef): Promise<void> {
  const full = path.join(root, relPath);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, serializeRequest(def), 'utf8');
}

export async function saveEnvironment(root: string, env: Environment): Promise<void> {
  const dir = path.join(root, ENV_DIR);
  await mkdir(dir, { recursive: true });
  const out: Record<string, unknown> = { name: env.name, variables: env.variables };
  if (env.secrets?.length) out.secrets = env.secrets;
  await writeFile(path.join(dir, `${slugify(env.name)}.yaml`), YAML.stringify(out), 'utf8');
}

export async function createCollection(rootDir: string, name: string): Promise<Collection> {
  const root = path.resolve(rootDir);
  await mkdir(path.join(root, ENV_DIR), { recursive: true });
  if (!existsSync(path.join(root, COLLECTION_FILE))) {
    await writeFile(path.join(root, COLLECTION_FILE), YAML.stringify({ name, variables: {} }), 'utf8');
  }
  return loadCollection(root);
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'untitled';
}
