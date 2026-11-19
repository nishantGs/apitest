import { evaluateAssertion, extractValue } from './assertions.js';
import { flattenRequests, foldersOf, inheritedAuthFor } from './collection.js';
import { prepareRequest, sendRequest, type PreparedRequest } from './executor.js';
import type { NetworkOptions } from './network.js';
import { newCookieJar } from './cookies.js';
import type { OAuth2Options } from './oauth2.js';
import { emptyChain, runScript, scriptChainFor, type ScriptChain, type ScriptInput, type ScriptLimits, type ScriptRequest, type ScriptResult } from './scripts/index.js';
import { effectiveValues, resolveDeep, resolveString, secretValuesFor, VariableScope } from './variables.js';
import { HTTP_METHODS, type RetryPolicy, type Auth, type Collection, type CollectionItem, type Environment, type HttpMethod, type HttpResponse, type RequestDef, type RequestResult, type RunSummary, type ScriptLog } from './types.js';

export interface RunRequestOptions {
  scope: VariableScope;
  root?: string;
  inheritedAuth?: Auth;
  signal?: AbortSignal;
  /** Path of the request file, for reporting. */
  path?: string;
  /** Proxy, TLS, client certificates, cookie jar. */
  network?: NetworkOptions;
  /** Token cache and sign-in for OAuth 2.0. */
  oauth2?: OAuth2Options;
  /** Scripts to run around the request (see scriptChainFor). */
  scripts?: ScriptChain;
  scriptLimits?: ScriptLimits;
  /** Retry setting for requests that have none of their own. */
  retries?: RetryPolicy;
  /**
   * A script set an environment, collection or global variable. The app saves
   * it (local value, or its globals); the CLI keeps it for the run (environment
   * and collection values can be saved with --persist-vars).
   */
  onVariableSet?: (target: ScriptVariableTarget, key: string, value: string) => void | Promise<void>;
}

/** What at.environment / at.collection / at.globals .set() write to. */
export type ScriptVariableTarget = 'environment' | 'collection' | 'globals';
const LAYER_OF: Record<ScriptVariableTarget, string> = { environment: 'environment', collection: 'collection', globals: 'global' };

/** Send one request: pre scripts, send, assertions, extracts, post scripts. */
export async function runRequest(def: RequestDef, opts: RunRequestOptions): Promise<RequestResult> {
  const result: RequestResult = {
    path: opts.path,
    name: def.name,
    request: { method: def.method, url: def.url, headers: {} },
    assertions: [],
    extracted: {},
    unresolved: [],
    passed: false,
  };
  const logs: ScriptLog[] = [];
  const finish = () => {
    if (logs.length) result.logs = logs;
    result.passed = !result.error && result.assertions.every((a) => a.passed);
    return result;
  };
  const chain = opts.scripts ?? emptyChain();

  let prepared: PreparedRequest;
  try {
    prepared = await prepareRequest(def, { scope: opts.scope, root: opts.root, inheritedAuth: opts.inheritedAuth, oauth2: opts.oauth2 });
    // Tokens are masked like secrets, but never serialized with the result.
    Object.defineProperty(result, 'extraSecrets', { value: prepared.secrets, enumerable: false });
    result.request = prepared.resolved;
    result.unresolved = prepared.unresolved;

    for (const step of chain.pre) {
      const out = await runScript(step.code, scriptInput('pre', step.source, opts.scope, prepared), opts.scriptLimits);
      logs.push(...out.logs);
      if (out.error) {
        result.error = `Pre-request script (${step.source}) failed: ${out.error}`;
        return finish();
      }
      await applyVariables(out, opts);
      applyRequestChanges(prepared, out.request);
    }
    if (chain.pre.length) {
      // Variables a pre script set ({{signature}} in a header) resolve now.
      resolveAgain(prepared, opts.scope);
      result.request = prepared.resolved;
      result.unresolved = prepared.unresolved;
    }

    result.response = await sendWithRetries(prepared, def.retries ?? opts.retries, opts, result, logs);
  } catch (err) {
    result.error = (err as Error).message;
    return finish();
  }

  const res = result.response;
  // Expected values and paths may use {{variables}} too, e.g. equals: "{{userId}}"
  for (const a of def.assert ?? []) {
    const resolved = { ...a, path: a.path && resolveString(a.path, { scope: opts.scope }), expected: resolveDeep(a.expected, { scope: opts.scope }) };
    result.assertions.push(evaluateAssertion(resolved, res));
  }

  for (const [name, spec] of Object.entries(def.extract ?? {})) {
    try {
      const value = extractValue(spec, res);
      if (value === undefined) {
        result.assertions.push({
          assertion: { target: 'jsonpath', path: spec, op: 'exists', expected: true },
          passed: false,
          actual: undefined,
          message: `extract "${name}" from ${spec}, but nothing was found`,
        });
      } else {
        result.extracted[name] = value;
        opts.scope.set(name, value);
      }
    } catch (err) {
      result.error = (err as Error).message;
    }
  }

  // Post scripts: their at.test() results count like assertions.
  for (const step of chain.post) {
    const out = await runScript(step.code, scriptInput('post', step.source, opts.scope, prepared, res), opts.scriptLimits);
    logs.push(...out.logs);
    for (const t of out.tests) {
      result.assertions.push({
        assertion: { target: 'script', path: t.name, op: 'exists', expected: true },
        passed: t.passed,
        actual: undefined,
        message: t.passed ? t.name : `${t.name}: ${t.error ?? 'failed'}`,
      });
    }
    if (out.error) {
      result.assertions.push({
        assertion: { target: 'script', path: `Script error (${step.source})`, op: 'exists', expected: true },
        passed: false,
        actual: undefined,
        message: `Post-response script (${step.source}) failed: ${out.error}`,
      });
    }
    await applyVariables(out, opts);
  }

  return finish();
}

// ---------- retries ----------

/** Longest wait between two attempts, however many there are. */
const MAX_RETRY_WAIT_MS = 30_000;

/** Wait before retry number `retry` (1-based): delayMs, then doubling. */
export function retryDelay(policy: RetryPolicy, retry: number): number {
  return Math.min(MAX_RETRY_WAIT_MS, (policy.delayMs ?? 500) * 2 ** (retry - 1));
}

/**
 * Sends, and sends again after a network error or a listed status, up to
 * `policy.count` more times. A stopped run is never retried. Each retry is
 * noted in the request's console (source "retry").
 */
async function sendWithRetries(
  prepared: PreparedRequest,
  policy: RetryPolicy | undefined,
  opts: RunRequestOptions,
  result: RequestResult,
  logs: ScriptLog[],
): Promise<HttpResponse> {
  const retries = policy?.count ?? 0;
  for (let attempt = 1; ; attempt++) {
    let res: HttpResponse | undefined;
    let error: Error | undefined;
    try {
      res = await sendRequest(prepared, opts.signal, opts.network);
    } catch (err) {
      error = err as Error;
    }
    if (attempt > 1) result.attempts = attempt;
    const retryable = error ? true : !!policy?.statuses?.includes(res!.status);
    if (!retryable || attempt > retries || opts.signal?.aborted) {
      if (error) throw error;
      return res!;
    }
    const wait = retryDelay(policy!, attempt);
    const why = error ? error.message : `${res!.status} ${res!.statusText}`.trim();
    logs.push({ level: 'warn', source: 'retry', message: `Attempt ${attempt} failed (${why}); retrying in ${wait} ms (${attempt} of ${retries} retries)` });
    await sleep(wait, opts.signal);
    // Stopped while waiting: report the last attempt as it was.
    if (opts.signal?.aborted) {
      if (error) throw error;
      return res!;
    }
  }
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

// ---------- scripts ----------

function scriptRequest(p: PreparedRequest): ScriptRequest {
  const b = p.init.body;
  return {
    method: String(p.init.method),
    url: p.url,
    headers: { ...(p.init.headers as Record<string, string>) },
    body: typeof b === 'string' ? b : b instanceof URLSearchParams ? b.toString() : null,
  };
}

function scriptInput(phase: 'pre' | 'post', source: string, scope: VariableScope, p: PreparedRequest, res?: HttpResponse): ScriptInput {
  const strings = (o: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return {
    phase,
    source,
    variables: scope.all(),
    environment: strings(scope.layer('environment')),
    collection: strings(scope.layer('collection')),
    globals: strings(scope.layer('global')),
    request: scriptRequest(p),
    ...(res
      ? { response: { status: res.status, statusText: res.statusText, headers: res.headers, body: res.body, timeMs: res.timeMs } }
      : {}),
  };
}

async function applyVariables(out: ScriptResult, opts: RunRequestOptions): Promise<void> {
  for (const [k, v] of Object.entries(out.variables)) opts.scope.set(k, v);
  for (const target of ['environment', 'collection', 'globals'] as const) {
    for (const [k, v] of Object.entries(out[target])) {
      opts.scope.setIn(LAYER_OF[target], k, v);
      await opts.onVariableSet?.(target, k, v);
    }
  }
}

/** Applies what a pre script changed in at.request. */
function applyRequestChanges(p: PreparedRequest, next: ScriptRequest): void {
  const before = scriptRequest(p);
  const method = String(next.method || before.method).toUpperCase() as HttpMethod;
  if (!HTTP_METHODS.includes(method)) throw new Error(`A pre-request script set an unsupported method: ${method}`);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(next.headers ?? {})) if (v !== undefined && v !== null) headers[k] = String(v);

  let body = p.init.body;
  if (typeof next.body === 'string' && next.body !== before.body) {
    if (p.init.body instanceof URLSearchParams && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    body = next.body;
    p.resolved.body = { type: 'text', text: next.body };
    p.resolved.bodyPreview = next.body;
  }
  p.url = String(next.url || before.url);
  p.init = { ...p.init, method, headers, body };
  p.resolved = { ...p.resolved, method, url: p.url, headers };
}

/** Resolves {{variables}} left in the request after the pre scripts. */
function resolveAgain(p: PreparedRequest, scope: VariableScope): void {
  const unresolved = new Set<string>();
  const ctx = { scope, unresolved };
  const url = resolveString(p.url, ctx);
  try {
    new URL(url);
  } catch {
    throw new Error(`Invalid URL after pre-request scripts: ${url}`);
  }
  const headers = Object.fromEntries(Object.entries(p.init.headers as Record<string, string>).map(([k, v]) => [k, resolveString(v, ctx)]));
  let body = p.init.body;
  if (typeof body === 'string') {
    body = resolveString(body, ctx);
    if (p.resolved.body?.type === 'text') p.resolved.body = { type: 'text', text: body };
    p.resolved.bodyPreview = body;
  }
  p.url = url;
  p.init = { ...p.init, headers, body };
  p.resolved = { ...p.resolved, url, headers };
  p.unresolved = [...unresolved];
}

export interface RunCollectionOptions {
  /** Environment name (looked up in the collection) or an Environment object. */
  environment?: string | Environment;
  globals?: Record<string, string>;
  /** Variables given on the command line (--var). */
  overrides?: Record<string, string>;
  /** One data row for every iteration (see `dataRows` for a data-driven run). */
  data?: Record<string, string>;
  /**
   * Data-driven run: the collection runs once per row, and each row is the
   * "data" variable layer for its iteration. With `iterations` too, rows repeat
   * from the start when there are more iterations than rows.
   */
  dataRows?: Record<string, string>[];
  /** Name of the data file, for the report. */
  dataFile?: string;
  /** How many times to run the requests. Default: the number of data rows, else 1. */
  iterations?: number;
  /** Only run requests under this folder path. */
  folder?: string;
  /** Only run these requests (paths), e.g. to re-run the ones that failed. */
  only?: string[];
  /** Stop at the first failed request. */
  bail?: boolean;
  /** Wait between requests. */
  delayMs?: number;
  /** Retry setting for requests that have none of their own. */
  retries?: RetryPolicy;
  signal?: AbortSignal;
  /** Proxy, TLS, client certificates, cookie jar (one jar for the whole run). */
  network?: NetworkOptions;
  oauth2?: OAuth2Options;
  scriptLimits?: ScriptLimits;
  /** A script set an environment or collection variable (see RunRequestOptions). */
  onVariableSet?: RunRequestOptions['onVariableSet'];
  /** `index` counts across iterations; `total` is requests × iterations. */
  onRequestStart?: (info: { name: string; path: string; index: number; total: number; iteration?: number }) => void;
  onResult?: (result: RequestResult, index: number, total: number) => void;
}

export function findEnvironment(collection: Collection, env?: string | Environment): Environment | undefined {
  if (!env) return undefined;
  if (typeof env !== 'string') return env;
  const found =
    collection.environments.find((e) => e.name === env || e.id === env) ??
    collection.environments.find((e) => e.name.toLowerCase() === env.toLowerCase());
  if (!found) {
    const names = collection.environments.map((e) => e.name).join(', ') || 'none';
    throw new Error(`Environment "${env}" not found. Available: ${names}`);
  }
  return found;
}

/**
 * Values of variables marked as secret, for masking output. Pass the collection
 * too so local values (where secrets live) and secret collection variables count.
 */
export function secretValues(env?: Environment, collection?: Collection): string[] {
  return secretValuesFor(collection, env);
}

export interface ScopeInput {
  /** With `items` and `path`, the variables of the folders around `path` count too. */
  collection?: Pick<Collection, 'variables' | 'local'> & { items?: CollectionItem[] };
  /** The request (or folder) whose folders' variables apply. */
  path?: string;
  environment?: Environment;
  /** Writable layer for values set by extract (and scripts later). */
  runtime?: Record<string, unknown>;
  data?: Record<string, string>;
  overrides?: Record<string, string>;
  /** Per-machine globals from the app settings. */
  globals?: Record<string, string>;
}

/**
 * Variable scopes, highest priority first:
 * runtime > data row > --var overrides > environment > folders (inner first) > collection > globals.
 * Environment, folder and collection values are the local value if set, else the shared one.
 */
export function buildScope(input: ScopeInput): VariableScope {
  const local = input.collection?.local;
  return VariableScope.named([
    ['runtime', input.runtime ?? {}],
    ['data', input.data],
    ['override', input.overrides],
    ['environment', input.environment ? effectiveValues(input.environment.variables, local?.environments[input.environment.id]) : undefined],
    ...(input.collection ? folderLayers(input.collection, input.path) : []),
    ['collection', input.collection ? effectiveValues(input.collection.variables, local?.collection) : undefined],
    ['global', input.globals ?? {}],
  ]);
}

/**
 * Scope layers for the folders around a request (or a folder, itself included),
 * innermost first so the closest folder wins. Named "folder <name>".
 */
export function folderLayers(
  collection: Pick<Collection, 'local'> & { items?: CollectionItem[] },
  itemPath?: string,
): [string, Record<string, unknown>][] {
  if (!itemPath || !collection.items) return [];
  return foldersOf(collection.items, itemPath)
    .reverse()
    .map((f) => [`folder ${f.name}`, effectiveValues(f.variables ?? [], collection.local?.folders?.[f.id])]);
}

export async function runCollection(collection: Collection, opts: RunCollectionOptions = {}): Promise<RunSummary> {
  const env = findEnvironment(collection, opts.environment);
  const rows = opts.dataRows;
  if (rows && !rows.length) throw new Error('The data file has no rows');
  const iterations = opts.iterations ?? rows?.length ?? 1;
  if (!Number.isInteger(iterations) || iterations < 1) throw new Error('Iterations must be a whole number of at least 1');
  // One data layer for the whole run; its contents change with each iteration.
  const dataLayer: Record<string, string> = { ...opts.data };
  const scope = buildScope({ collection, environment: env, data: dataLayer, overrides: opts.overrides, globals: opts.globals });
  // Cookies carry from one request to the next within a run (log in, then call).
  const network: NetworkOptions = { ...opts.network, cookieJar: opts.network?.cookieJar ?? newCookieJar() };
  let requests = flattenRequests(collection.items, opts.folder);
  if (opts.folder && requests.length === 0) throw new Error(`No requests found under folder "${opts.folder}"`);
  if (opts.only) {
    const wanted = new Set(opts.only);
    requests = requests.filter((r) => wanted.has(r.path));
    if (!requests.length) throw new Error('None of the requests to run exist any more');
  }

  const startedAt = new Date();
  const t0 = performance.now();
  const results: RequestResult[] = [];
  const total = requests.length * iterations;
  const pause = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

  run: for (let it = 0; it < iterations; it++) {
    if (rows) {
      for (const k of Object.keys(dataLayer)) delete dataLayer[k];
      Object.assign(dataLayer, opts.data, rows[it % rows.length]);
    }
    for (let i = 0; i < requests.length; i++) {
      if (opts.signal?.aborted) break run;
      const item = requests[i];
      const index = it * requests.length + i;
      const iteration = iterations > 1 ? it : undefined;
      opts.onRequestStart?.({ name: item.request.name, path: item.path, index, total, ...(iteration !== undefined ? { iteration } : {}) });
      const r = await runRequest(item.request, {
        // Shares the run's layers (extracts and script values carry over) plus this request's folders.
        scope: scope.withLayers(folderLayers(collection, item.path), 'collection'),
        root: collection.root,
        inheritedAuth: inheritedAuthFor(collection, item.path),
        signal: opts.signal,
        path: item.path,
        network,
        oauth2: opts.oauth2,
        scripts: await scriptChainFor(collection, item.path, item.request),
        scriptLimits: opts.scriptLimits,
        retries: opts.retries,
        onVariableSet: opts.onVariableSet,
      });
      if (iteration !== undefined) r.iteration = iteration;
      results.push(r);
      opts.onResult?.(r, index, total);
      if (!r.passed && opts.bail) break run;
      if (opts.delayMs && index < total - 1) await pause(opts.delayMs);
    }
  }

  const assertions = results.flatMap((r) => r.assertions);
  const totals = {
    requests: results.length,
    failedRequests: results.filter((r) => !r.passed).length,
    assertions: assertions.length,
    failedAssertions: assertions.filter((a) => !a.passed).length,
  };
  return {
    collection: collection.name,
    environment: env?.name,
    startedAt: startedAt.toISOString(),
    durationMs: Math.round(performance.now() - t0),
    ...(iterations > 1 ? { iterations } : {}),
    ...(opts.dataFile ? { dataFile: opts.dataFile } : {}),
    results,
    totals,
    passed: totals.failedRequests === 0,
  };
}
