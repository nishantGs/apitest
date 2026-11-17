import { evaluateAssertion, extractValue } from './assertions.js';
import { flattenRequests } from './collection.js';
import { prepareRequest, sendRequest } from './executor.js';
import { resolveDeep, resolveString, VariableScope } from './variables.js';
import type { Auth, Collection, Environment, RequestDef, RequestResult, RunSummary } from './types.js';

export interface RunRequestOptions {
  scope: VariableScope;
  root?: string;
  inheritedAuth?: Auth;
  signal?: AbortSignal;
  /** Path of the request file, for reporting. */
  path?: string;
}

/** Send one request, check its assertions and store extracted variables in the scope. */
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

  try {
    const prepared = await prepareRequest(def, { scope: opts.scope, root: opts.root, inheritedAuth: opts.inheritedAuth });
    result.request = prepared.resolved;
    result.unresolved = prepared.unresolved;
    result.response = await sendRequest(prepared, opts.signal);
  } catch (err) {
    result.error = (err as Error).message;
    return result;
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

  result.passed = !result.error && result.assertions.every((a) => a.passed);
  return result;
}

export interface RunCollectionOptions {
  /** Environment name (looked up in the collection) or an Environment object. */
  environment?: string | Environment;
  globals?: Record<string, string>;
  /** Highest-priority variables, e.g. from --var on the CLI. */
  overrides?: Record<string, string>;
  /** Only run requests under this folder path. */
  folder?: string;
  /** Stop at the first failed request. */
  bail?: boolean;
  /** Wait between requests. */
  delayMs?: number;
  signal?: AbortSignal;
  onRequestStart?: (info: { name: string; path: string; index: number; total: number }) => void;
  onResult?: (result: RequestResult, index: number, total: number) => void;
}

export function findEnvironment(collection: Collection, env?: string | Environment): Environment | undefined {
  if (!env) return undefined;
  if (typeof env !== 'string') return env;
  const found = collection.environments.find((e) => e.name === env) ??
    collection.environments.find((e) => e.name.toLowerCase() === env.toLowerCase());
  if (!found) {
    const names = collection.environments.map((e) => e.name).join(', ') || 'none';
    throw new Error(`Environment "${env}" not found. Available: ${names}`);
  }
  return found;
}

/** Values of variables marked as secret, for masking output. */
export function secretValues(env?: Environment): string[] {
  if (!env?.secrets) return [];
  return env.secrets.map((k) => env.variables[k]).filter((v): v is string => typeof v === 'string' && v.length > 0);
}

export async function runCollection(collection: Collection, opts: RunCollectionOptions = {}): Promise<RunSummary> {
  const env = findEnvironment(collection, opts.environment);
  const runtime: Record<string, unknown> = {};
  const scope = new VariableScope(runtime, opts.overrides, env?.variables, opts.globals, collection.variables);
  const requests = flattenRequests(collection.items, opts.folder);
  if (opts.folder && requests.length === 0) throw new Error(`No requests found under folder "${opts.folder}"`);

  const startedAt = new Date();
  const t0 = performance.now();
  const results: RequestResult[] = [];

  for (let i = 0; i < requests.length; i++) {
    if (opts.signal?.aborted) break;
    const item = requests[i];
    opts.onRequestStart?.({ name: item.request.name, path: item.path, index: i, total: requests.length });
    const r = await runRequest(item.request, {
      scope,
      root: collection.root,
      inheritedAuth: collection.auth,
      signal: opts.signal,
      path: item.path,
    });
    results.push(r);
    opts.onResult?.(r, i, requests.length);
    if (!r.passed && opts.bail) break;
    if (opts.delayMs && i < requests.length - 1) await new Promise((res) => setTimeout(res, opts.delayMs));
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
    results,
    totals,
    passed: totals.failedRequests === 0,
  };
}
