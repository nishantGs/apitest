import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { parseAssertions, serializeAssertions } from './assertions.js';
import { isId, legacyId, uuidv7 } from './ids.js';
import { applyLocalPatch, emptyLocalState, readLocalState, writeLocalState } from './local-state.js';
import { parseVariables, serializeVariables } from './variables.js';
import {
  CONFLICT_MESSAGE,
  FORMAT_VERSION,
  HTTP_METHODS,
  type Auth,
  type Body,
  type Collection,
  type CollectionItem,
  type CollectionMeta,
  type Environment,
  type EnvironmentInput,
  type ExampleSummary,
  type FolderItem,
  type HttpMethod,
  type LocalState,
  type OAuth2Auth,
  type RequestDef,
  type RequestOptions,
  type RetryPolicy,
  type ScriptSet,
  type ScriptSource,
  type RequestItem,
} from './types.js';

/*
 * On-disk layout (designed to be diff-friendly in git):
 *
 *   my-api/
 *     collection.yaml          formatVersion, id, name, variables, default auth
 *     environments/
 *       local.yaml             id, name, variables (secret values are never here)
 *       staging.yaml
 *     01-login.yaml            a request
 *     users/                   a folder
 *       folder.yaml            optional: id, name, seq, auth
 *       01-create-user.yaml
 *       01-create-user.examples/   saved responses (not loaded as a folder)
 *     .apitest/                local to this machine, git-ignored
 *       local.yaml             local values and secrets, active environment
 *
 * Format versions: files without `formatVersion` are version 0 (variables as a
 * `key: value` map, a separate `secrets:` list, no ids). They load as-is and are
 * upgraded when saved.
 */

export const COLLECTION_FILE = 'collection.yaml';
export const FOLDER_FILE = 'folder.yaml';
export const ENV_DIR = 'environments';
export const EXAMPLES_SUFFIX = '.examples';
const SKIP_DIRS = new Set([ENV_DIR, 'node_modules', 'reports']);

const isYaml = (f: string) => f.endsWith('.yaml') || f.endsWith('.yml');

/** True when a file still has git's merge conflict markers (a "<<<<<<<" line and a ">>>>>>>" line). */
export function hasConflictMarkers(text: string): boolean {
  return /^<{7}(?: |$)/m.test(text) && /^>{7}(?: |$)/m.test(text);
}


async function readYaml(file: string): Promise<unknown> {
  const text = await readFile(file, 'utf8');
  // A half-merged file must never be read as if it were fine (YAML may even parse it).
  if (hasConflictMarkers(text)) throw new Error(CONFLICT_MESSAGE);
  return YAML.parse(text) ?? {};
}

const dump = (v: unknown) => YAML.stringify(v, { lineWidth: 0 });

function asStringMap(v: unknown, what: string): Record<string, string> | undefined {
  if (v == null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error(`"${what}" must be a map of key: value`);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) out[k] = val == null ? '' : typeof val === 'string' ? val : String(val);
  return out;
}

export function normalizeAuth(v: unknown): Auth | undefined {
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
    case 'oauth2': {
      const grant = a.grant === 'authorization_code' ? 'authorization_code' : 'client_credentials';
      const out: OAuth2Auth = { type, grant, tokenUrl: String(a.tokenUrl ?? ''), clientId: String(a.clientId ?? '') };
      for (const k of ['clientSecret', 'scope', 'audience', 'authUrl', 'redirectUri'] as const) {
        if (a[k] != null && a[k] !== '') out[k] = String(a[k]);
      }
      if (a.clientAuth === 'body') out.clientAuth = 'body';
      if (a.pkce === false) out.pkce = false;
      return out;
    }
    default:
      throw new Error(`Unknown auth type "${type}". Use none, inherit, bearer, basic, apikey or oauth2`);
  }
}

function normalizeScriptSource(v: unknown, what: string): ScriptSource | undefined {
  if (v == null || v === '') return undefined;
  if (typeof v === 'string') return v;
  if (typeof v === 'object' && typeof (v as Record<string, unknown>).file === 'string') {
    return { file: String((v as Record<string, unknown>).file) };
  }
  throw new Error(`"${what}" must be JavaScript text or { file: path }`);
}

export function normalizeScripts(v: unknown): ScriptSet | undefined {
  if (v == null) return undefined;
  if (typeof v !== 'object') throw new Error('"scripts" must have pre and/or post');
  const s = v as Record<string, unknown>;
  const out: ScriptSet = {};
  const pre = normalizeScriptSource(s.pre, 'scripts.pre');
  const post = normalizeScriptSource(s.post, 'scripts.post');
  if (pre !== undefined) out.pre = pre;
  if (post !== undefined) out.post = post;
  return pre === undefined && post === undefined ? undefined : out;
}

function normalizeOptions(v: unknown): RequestOptions | undefined {
  if (v == null || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const out: RequestOptions = {};
  if (typeof o.cookies === 'boolean') out.cookies = o.cookies;
  if (typeof o.verifyTls === 'boolean') out.verifyTls = o.verifyTls;
  return Object.keys(out).length ? out : undefined;
}

/**
 * `retries: 2` or `{ count, delayMs?, statuses? }`. Returns undefined for a
 * missing value; throws a readable error for a malformed one.
 */
export function normalizeRetries(v: unknown): RetryPolicy | undefined {
  if (v == null) return undefined;
  const count = (n: unknown) => {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 10) throw new Error('"retries" must be a whole number from 0 to 10');
    return n;
  };
  if (typeof v === 'number') return { count: count(v) };
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error('"retries" must be a number or { count, delayMs, statuses }');
  const o = v as Record<string, unknown>;
  const out: RetryPolicy = { count: count(o.count ?? 0) };
  if (o.delayMs !== undefined) {
    if (typeof o.delayMs !== 'number' || o.delayMs < 0) throw new Error('"retries.delayMs" must be a number of milliseconds');
    out.delayMs = o.delayMs;
  }
  if (o.statuses !== undefined) {
    const list = Array.isArray(o.statuses) ? o.statuses : [o.statuses];
    if (!list.every((x) => Number.isInteger(x) && (x as number) >= 100 && (x as number) <= 599)) {
      throw new Error('"retries.statuses" must be a list of HTTP status codes, e.g. [502, 503]');
    }
    if (list.length) out.statuses = list as number[];
  }
  return out;
}

/** The short form `retries: 2` when nothing else is set. */
function serializeRetries(r: RetryPolicy): unknown {
  return r.delayMs === undefined && !r.statuses?.length ? r.count : { count: r.count, ...(r.delayMs !== undefined ? { delayMs: r.delayMs } : {}), ...(r.statuses?.length ? { statuses: r.statuses } : {}) };
}

const hasScripts = (s?: ScriptSet) => !!s && (s.pre !== undefined || s.post !== undefined);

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
  if (isId(r.id)) def.id = r.id;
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
  const retries = normalizeRetries(r.retries);
  if (retries) def.retries = retries;
  const options = normalizeOptions(r.options);
  if (options) def.options = options;
  const scripts = normalizeScripts(r.scripts);
  if (scripts) def.scripts = scripts;
  if (typeof r.importedFrom === 'string' && r.importedFrom) def.importedFrom = r.importedFrom;
  // Keep the id first so the visible fields stay in their usual order.
  return def.id ? { id: def.id, ...def } : def;
}

/** Serialize a request to the readable YAML format. */
export function serializeRequest(def: RequestDef): string {
  const out: Record<string, unknown> = {};
  if (def.id) out.id = def.id;
  out.name = def.name;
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
  if (def.retries) out.retries = serializeRetries(def.retries);
  if (def.options && Object.keys(def.options).length) out.options = def.options;
  if (hasScripts(def.scripts)) out.scripts = def.scripts;
  if (def.importedFrom) out.importedFrom = def.importedFrom;
  return dump(out);
}

/** folder.yaml. Secret variable values are never included (FileStore.saveFolder moves them to local state). */
export function serializeFolder(
  folder: Pick<FolderItem, 'id' | 'name' | 'seq' | 'auth' | 'scripts' | 'variables' | 'description' | 'importedFrom'>,
): string {
  const out: Record<string, unknown> = { id: folder.id, name: folder.name };
  if (folder.seq !== undefined && Number.isFinite(folder.seq)) out.seq = folder.seq;
  if (folder.description?.trim()) out.description = folder.description;
  if (folder.variables?.length) out.variables = serializeVariables(folder.variables);
  if (folder.auth && folder.auth.type !== 'inherit') out.auth = folder.auth;
  if (hasScripts(folder.scripts)) out.scripts = folder.scripts;
  if (folder.importedFrom) out.importedFrom = folder.importedFrom;
  return dump(out);
}

export function serializeCollectionMeta(meta: CollectionMeta): string {
  const out: Record<string, unknown> = { formatVersion: FORMAT_VERSION, id: meta.id, name: meta.name };
  if (meta.description?.trim()) out.description = meta.description;
  out.variables = serializeVariables(meta.variables);
  if (meta.auth && meta.auth.type !== 'inherit') out.auth = meta.auth;
  if (hasScripts(meta.scripts)) out.scripts = meta.scripts;
  return dump(out);
}

/** The shared file for an environment. Secret values are never included. */
export function serializeEnvironment(env: Environment): string {
  return dump({ id: env.id, name: env.name, variables: serializeVariables(env.variables) });
}

const nameFromFile = (file: string) =>
  path
    .basename(file)
    .replace(/\.ya?ml$/, '')
    .replace(/^\d+[-_ ]*/, '')
    .replace(/[-_]+/g, ' ') || path.basename(file);

/** Hands out ids while loading and repairs duplicates (for example a file copied in Explorer). */
class IdRegistry {
  private seen = new Set<string>();
  take(stored: unknown, kind: string, key: string): string {
    let id = isId(stored) ? stored : legacyId(kind, key);
    if (this.seen.has(id)) id = legacyId(`${kind}:dup`, key);
    while (this.seen.has(id)) id = uuidv7();
    this.seen.add(id);
    return id;
  }
}

async function loadFolder(
  root: string,
  dir: string,
  errors: Collection['errors'],
  ids: IdRegistry,
): Promise<{ items: CollectionItem[] }> {
  const entries = await readdir(dir, { withFileTypes: true });
  const items: { item: CollectionItem; seq: number; sortName: string }[] = [];

  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    const rel = path.relative(root, full).split(path.sep).join('/');

    if (ent.isDirectory()) {
      if (dir === root && SKIP_DIRS.has(ent.name)) continue;
      if (ent.name.endsWith(EXAMPLES_SUFFIX)) continue;
      let meta: Record<string, unknown> = {};
      const folderFile = path.join(full, FOLDER_FILE);
      if (existsSync(folderFile)) {
        try {
          meta = (await readYaml(folderFile)) as Record<string, unknown>;
        } catch (err) {
          errors.push({ path: `${rel}/${FOLDER_FILE}`, message: (err as Error).message });
        }
      }
      const folder: FolderItem = {
        kind: 'folder',
        id: ids.take(meta.id, 'folder', rel),
        name: typeof meta.name === 'string' && meta.name ? meta.name : ent.name,
        path: rel,
        items: [],
      };
      if (typeof meta.seq === 'number') folder.seq = meta.seq;
      if (typeof meta.description === 'string' && meta.description) folder.description = meta.description;
      if (typeof meta.importedFrom === 'string' && meta.importedFrom) folder.importedFrom = meta.importedFrom;
      try {
        const auth = normalizeAuth(meta.auth);
        if (auth) folder.auth = auth;
        const scripts = normalizeScripts(meta.scripts);
        if (scripts) folder.scripts = scripts;
        const variables = parseVariables(meta.variables, 'variables');
        if (variables.length) folder.variables = variables;
      } catch (err) {
        errors.push({ path: `${rel}/${FOLDER_FILE}`, message: (err as Error).message });
      }
      folder.items = (await loadFolder(root, full, errors, ids)).items;
      items.push({ item: folder, seq: folder.seq ?? Infinity, sortName: ent.name });
    } else if (ent.isFile() && isYaml(ent.name)) {
      if (ent.name === FOLDER_FILE || (dir === root && ent.name === COLLECTION_FILE)) continue;
      try {
        const request = normalizeRequest(await readYaml(full), nameFromFile(ent.name));
        const id = ids.take(request.id, 'request', rel);
        const item: RequestItem = { kind: 'request', path: rel, request: { ...request, id } };
        const examples = await loadExampleSummaries(full.replace(/\.ya?ml$/, '') + EXAMPLES_SUFFIX);
        if (examples.length) item.examples = examples;
        items.push({ item, seq: request.seq ?? Infinity, sortName: ent.name });
      } catch (err) {
        errors.push({ path: rel, message: (err as Error).message });
      }
    }
  }

  items.sort((a, b) => (a.seq !== b.seq ? a.seq - b.seq : a.sortName.localeCompare(b.sortName, undefined, { numeric: true })));
  return { items: items.map((i) => i.item) };
}

/** Names and statuses of the saved examples in a `<request>.examples` folder, by name. */
async function loadExampleSummaries(dir: string): Promise<ExampleSummary[]> {
  if (!existsSync(dir)) return [];
  const out: ExampleSummary[] = [];
  for (const f of (await readdir(dir)).filter(isYaml)) {
    try {
      const raw = (await readYaml(path.join(dir, f))) as Record<string, unknown>;
      if (!isId(raw.id)) continue;
      const res = (raw.response ?? {}) as Record<string, unknown>;
      out.push({
        id: raw.id,
        name: typeof raw.name === 'string' && raw.name ? raw.name : f.replace(/\.ya?ml$/, ''),
        status: typeof res.status === 'number' ? res.status : undefined,
        savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : undefined,
      });
    } catch {
      // A broken example file must not stop the collection from loading.
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

export async function loadEnvironments(root: string): Promise<{ envs: Environment[]; errors: Collection['errors'] }> {
  const dir = path.join(root, ENV_DIR);
  const envs: Environment[] = [];
  const errors: Collection['errors'] = [];
  if (!existsSync(dir)) return { envs, errors };
  const ids = new IdRegistry();
  for (const f of (await readdir(dir)).filter(isYaml).sort()) {
    const rel = `${ENV_DIR}/${f}`;
    try {
      const env = parseEnvironment(await readYaml(path.join(dir, f)), f.replace(/\.ya?ml$/, ''));
      env.id = ids.take(env.id, 'env', rel);
      env.path = rel;
      envs.push(env);
    } catch (err) {
      errors.push({ path: rel, message: (err as Error).message });
    }
  }
  return { envs, errors };
}

/**
 * Reads an environment in either format. Old files (`variables:` map plus a
 * `secrets:` list) still work; inline secret values are kept in memory until
 * the next save moves them to local state.
 */
export function parseEnvironment(raw: unknown, fallbackName: string): Environment {
  const r = (raw ?? {}) as Record<string, unknown>;
  const secrets = Array.isArray(r.secrets) ? r.secrets.map(String) : [];
  return {
    id: isId(r.id) ? r.id : legacyId('env', `${ENV_DIR}/${fallbackName}.yaml`),
    name: typeof r.name === 'string' && r.name ? r.name : fallbackName,
    variables: parseVariables(r.variables, 'variables', secrets),
  };
}

export async function loadCollection(rootDir: string): Promise<Collection> {
  const root = path.resolve(rootDir);
  if (!existsSync(root)) throw new Error(`Collection folder not found: ${root}`);
  const errors: Collection['errors'] = [];

  let meta: Record<string, unknown> = {};
  const colFile = path.join(root, COLLECTION_FILE);
  if (existsSync(colFile)) {
    try {
      meta = (await readYaml(colFile)) as Record<string, unknown>;
    } catch (err) {
      errors.push({ path: COLLECTION_FILE, message: (err as Error).message });
    }
  }
  const formatVersion = typeof meta.formatVersion === 'number' ? meta.formatVersion : 0;
  if (formatVersion > FORMAT_VERSION) {
    throw new Error(
      `This collection uses format version ${formatVersion}, but this apitest only reads up to ${FORMAT_VERSION}. Update apitest to open it.`,
    );
  }

  const name = typeof meta.name === 'string' && meta.name ? meta.name : path.basename(root);
  const description = typeof meta.description === 'string' && meta.description ? meta.description : undefined;
  let variables: Collection['variables'] = [];
  let auth: Auth | undefined;
  let scripts: ScriptSet | undefined;
  try {
    variables = parseVariables(meta.variables, 'variables');
    auth = normalizeAuth(meta.auth);
    scripts = normalizeScripts(meta.scripts);
  } catch (err) {
    errors.push({ path: COLLECTION_FILE, message: (err as Error).message });
  }

  const ids = new IdRegistry();
  // The collection id is derived from its name when missing: that is the same on every clone.
  const id = ids.take(meta.id, 'collection', name);
  const { items } = await loadFolder(root, root, errors, ids);
  const env = await loadEnvironments(root);
  errors.push(...env.errors);

  let local: LocalState = emptyLocalState();
  try {
    local = await readLocalState(root);
  } catch (err) {
    errors.push({ path: '.apitest/local.yaml', message: (err as Error).message });
  }

  return { id, name, root, formatVersion, variables, auth, ...(scripts ? { scripts } : {}), ...(description ? { description } : {}), items, environments: env.envs, local, errors };
}

/**
 * The folders a request or folder is in, outermost first. For a folder path the
 * folder itself is included last (its own variables and scripts apply inside it).
 */
export function foldersOf(items: CollectionItem[], itemPath: string): FolderItem[] {
  const out: FolderItem[] = [];
  const parts = itemPath.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const p = parts.slice(0, i).join('/');
    const folder = items.find((it): it is FolderItem => it.kind === 'folder' && it.path === p);
    if (!folder) break;
    out.push(folder);
    items = folder.items;
  }
  return out;
}

/** All folders, depth first. */
export function allFolders(items: CollectionItem[]): FolderItem[] {
  return items.flatMap((it) => (it.kind === 'folder' ? [it, ...allFolders(it.items)] : []));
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

/**
 * The auth a request inherits: from the nearest folder above it that sets one,
 * otherwise from the collection. A folder with `none` stops inheritance.
 */
export function inheritedAuthFor(collection: Pick<Collection, 'auth' | 'items'>, requestPath: string): Auth | undefined {
  let auth = collection.auth;
  let items = collection.items;
  const parts = requestPath.split('/');
  for (let i = 1; i < parts.length; i++) {
    const folderPath = parts.slice(0, i).join('/');
    const folder = items.find((it): it is FolderItem => it.kind === 'folder' && it.path === folderPath);
    if (!folder) break;
    if (folder.auth && folder.auth.type !== 'inherit') auth = folder.auth;
    items = folder.items;
  }
  return auth;
}

/** Writes a request file. Assigns a new id if the request has none. Returns the id. */
export async function saveRequest(root: string, relPath: string, def: RequestDef): Promise<string> {
  const full = path.join(root, relPath);
  const id = def.id ?? uuidv7();
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, serializeRequest({ ...def, id }), 'utf8');
  return id;
}

/** Finds the environment file holding this id, or undefined. */
async function findEnvironmentFile(root: string, id: string): Promise<string | undefined> {
  const { envs } = await loadEnvironments(root);
  const env = envs.find((e) => e.id === id);
  return env?.path;
}

/**
 * Saves an environment. Secret values are moved to local state (.apitest/local.yaml)
 * and never written to the shared file. An existing environment keeps its file even
 * when renamed; a new one gets `environments/<name>.yaml`.
 */
export async function saveEnvironment(root: string, input: EnvironmentInput): Promise<Environment> {
  const env: Environment = { ...input, id: input.id ?? uuidv7() };
  let rel = input.path ?? (input.id ? await findEnvironmentFile(root, input.id) : undefined);
  if (!rel) {
    const base = slugify(env.name);
    rel = `${ENV_DIR}/${base}.yaml`;
    for (let i = 2; existsSync(path.join(root, rel)); i++) rel = `${ENV_DIR}/${base}-${i}.yaml`;
  }

  const secretValues: Record<string, string> = {};
  for (const v of env.variables) if (v.secret && v.value !== undefined && v.value !== '') secretValues[v.key] = v.value;
  if (Object.keys(secretValues).length) {
    // Local first: if this fails, the shared file still has the old content and nothing is lost.
    const local = await readLocalState(root);
    await writeLocalState(root, applyLocalPatch(local, { environments: { [env.id]: secretValues } }));
  }

  await mkdir(path.join(root, ENV_DIR), { recursive: true });
  await writeFile(path.join(root, rel), serializeEnvironment(env), 'utf8');
  return { ...env, path: rel, variables: env.variables.map((v) => (v.secret ? { ...v, value: undefined } : v)) };
}

/** Writes collection.yaml in the current format. Secret collection variables go to local state. */
export async function saveCollectionMeta(root: string, meta: CollectionMeta): Promise<void> {
  const secretValues: Record<string, string> = {};
  for (const v of meta.variables) if (v.secret && v.value) secretValues[v.key] = v.value;
  if (Object.keys(secretValues).length) {
    const local = await readLocalState(root);
    await writeLocalState(root, applyLocalPatch(local, { collection: secretValues }));
  }
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, COLLECTION_FILE), serializeCollectionMeta(meta), 'utf8');
}

export async function createCollection(rootDir: string, name: string): Promise<Collection> {
  const root = path.resolve(rootDir);
  await mkdir(path.join(root, ENV_DIR), { recursive: true });
  if (!existsSync(path.join(root, COLLECTION_FILE))) {
    await saveCollectionMeta(root, { id: uuidv7(), name, variables: [] });
  }
  return loadCollection(root);
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'untitled';
}
