import { createHash, createHmac, randomUUID } from 'node:crypto';
import { getQuickJS, shouldInterruptAfterDeadline, type QuickJSWASMModule } from 'quickjs-emscripten';
import type { ScriptLog } from '../types.js';

/*
 * Runs user JavaScript in QuickJS (WebAssembly), not node:vm: node:vm is not a
 * security boundary. A script gets no file system, network, timers or
 * process: only the `at` API and console, defined below in JavaScript inside
 * the sandbox, plus a handful of host functions for crypto and logging.
 * Data goes in and out as JSON.
 */

export const DEFAULT_SCRIPT_TIME_MS = 5_000;
export const DEFAULT_SCRIPT_MEMORY = 64 * 1024 * 1024;
const MAX_LOG_ENTRIES = 500;
const MAX_LOG_CHARS = 10_000;

export interface ScriptRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** The body as text; null when it isn't text (multipart). */
  body: string | null;
}

export interface ScriptResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  timeMs: number;
}

export interface ScriptInput {
  phase: 'pre' | 'post';
  /** Label for logs and errors: "request", "folder Users", "collection". */
  source: string;
  /** Every variable as it resolves right now. */
  variables: Record<string, unknown>;
  environment: Record<string, string>;
  collection: Record<string, string>;
  /** Global variables (the app's globals; in the CLI only what scripts set during the run). Optional for older callers. */
  globals?: Record<string, string>;
  request: ScriptRequest;
  response?: ScriptResponse;
}

export interface ScriptTest {
  name: string;
  passed: boolean;
  error?: string;
}

export interface ScriptResult {
  /** The request after the script (pre scripts may change it). */
  request: ScriptRequest;
  /** at.variables.set: runtime values for this send/run. */
  variables: Record<string, unknown>;
  /** at.environment.set / at.collection.set / at.globals.set. */
  environment: Record<string, string>;
  collection: Record<string, string>;
  globals: Record<string, string>;
  tests: ScriptTest[];
  logs: ScriptLog[];
  /** Set when the script threw, failed to parse, ran out of time or memory. */
  error?: string;
}

export interface ScriptLimits {
  timeMs?: number;
  memoryBytes?: number;
}

let quickjs: Promise<QuickJSWASMModule> | undefined;
const loadQuickJS = () => (quickjs ??= getQuickJS());

/** The `at` API and console, as JavaScript that runs inside the sandbox. */
const PRELUDE = String.raw`
const __in = JSON.parse(__input);
for (const k of ['environment', 'collection', 'globals']) __in[k] = __in[k] || {};
const __out = { request: __in.request, variables: {}, environment: {}, collection: {}, globals: {}, tests: [], logs: [], error: null };
const __vars = Object.assign({}, __in.variables);
const __show = (v) => {
  if (typeof v === 'string') return v;
  if (v === undefined) return 'undefined';
  try { const s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch (e) { return String(v); }
};
const __quote = (v) => (typeof v === 'string' ? JSON.stringify(v) : __show(v));
const __typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const __equal = (a, b) => {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && __equal(a[k], b[k]));
};
const __path = (obj, path) => {
  const parts = Array.isArray(path) ? path : String(path).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined || !Object.prototype.hasOwnProperty.call(Object(cur), p)) return { found: false };
    cur = cur[p];
  }
  return { found: true, value: cur };
};
const __expect = (actual, negate) => {
  const check = (ok, words) => {
    if (negate ? ok : !ok) throw new Error('expected ' + __quote(actual) + (negate ? ' not ' : ' ') + words);
  };
  const api = {
    toBe: (e) => check(Object.is(actual, e), 'to be ' + __quote(e)),
    toEqual: (e) => check(__equal(actual, e), 'to equal ' + __quote(e)),
    toContain: (e) => check(
      (typeof actual === 'string' && actual.includes(String(e))) || (Array.isArray(actual) && actual.some((x) => __equal(x, e))),
      'to contain ' + __quote(e)),
    toMatch: (re) => check((re instanceof RegExp ? re : new RegExp(re)).test(String(actual)), 'to match ' + String(re)),
    toBeGreaterThan: (n) => check(actual > n, 'to be greater than ' + __quote(n)),
    toBeGreaterThanOrEqual: (n) => check(actual >= n, 'to be at least ' + __quote(n)),
    toBeLessThan: (n) => check(actual < n, 'to be less than ' + __quote(n)),
    toBeLessThanOrEqual: (n) => check(actual <= n, 'to be at most ' + __quote(n)),
    toHaveProperty: (path, ...value) => {
      const r = __path(actual, path);
      if (value.length) check(r.found && __equal(r.value, value[0]), 'to have property ' + String(path) + ' = ' + __quote(value[0]));
      else check(r.found, 'to have property ' + String(path));
    },
    toBeType: (t) => check(__typeOf(actual) === t, 'to be of type ' + t),
    toBeTruthy: () => check(!!actual, 'to be truthy'),
    toBeFalsy: () => check(!actual, 'to be falsy'),
  };
  if (!negate) api.not = __expect(actual, true);
  return api;
};
const __log = (level, args) => __host_log(level, args.map(__show).join(' '));
globalThis.console = {
  log: (...a) => __log('log', a), info: (...a) => __log('info', a),
  warn: (...a) => __log('warn', a), error: (...a) => __log('error', a),
};
const __replaceIn = (s) => String(s).replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (m, n) => (n in __vars ? __show(__vars[n]) : m));
const __store = (name) => ({
  get: (k) => __in[name][k],
  has: (k) => Object.prototype.hasOwnProperty.call(__in[name], k),
  set: (k, v) => {
    const s = __show(v);
    __in[name][k] = s;
    __out[name][k] = s;
    if (!Object.prototype.hasOwnProperty.call(__out.variables, k)) __vars[k] = s;
  },
});
const __response = __in.response && {
  status: __in.response.status,
  statusText: __in.response.statusText,
  headers: __in.response.headers,
  timeMs: __in.response.timeMs,
  text: () => __in.response.body,
  json: () => JSON.parse(__in.response.body),
  header: (name) => __in.response.headers[String(name).toLowerCase()],
};
globalThis.at = Object.freeze({
  phase: __in.phase,
  variables: {
    get: (k) => __vars[k],
    has: (k) => Object.prototype.hasOwnProperty.call(__vars, k),
    set: (k, v) => { __vars[k] = v; __out.variables[k] = v; },
    replaceIn: __replaceIn,
  },
  environment: __store('environment'),
  collection: __store('collection'),
  globals: __store('globals'),
  request: __out.request,
  response: __response,
  test: (name, fn) => {
    try {
      fn();
      __out.tests.push({ name: String(name), passed: true });
    } catch (e) {
      __out.tests.push({ name: String(name), passed: false, error: String(e && e.message ? e.message : e) });
    }
  },
  expect: (actual) => __expect(actual, false),
  uuid: () => __host_uuid(),
  base64: { encode: (s) => __host_base64('encode', String(s)), decode: (s) => __host_base64('decode', String(s)) },
  crypto: {
    sha256: (s, enc) => __host_hash('sha256', String(s), enc || 'hex'),
    hmacSha256: (key, msg, enc) => __host_hmac('sha256', String(key), String(msg), enc || 'hex'),
    sha512: (s, enc) => __host_hash('sha512', String(s), enc || 'hex'),
    hmacSha512: (key, msg, enc) => __host_hmac('sha512', String(key), String(msg), enc || 'hex'),
  },
});
`;

const label = (input: ScriptInput) => `${input.source} ${input.phase}`;

/**
 * Runs one script. Never throws for problems in the script itself: they come
 * back in `error` (and the request is left as it was for errors in pre scripts).
 */
export async function runScript(code: string, input: ScriptInput, limits: ScriptLimits = {}): Promise<ScriptResult> {
  const timeMs = limits.timeMs ?? DEFAULT_SCRIPT_TIME_MS;
  const logs: ScriptLog[] = [];
  let logChars = 0;
  const empty: ScriptResult = { request: input.request, variables: {}, environment: {}, collection: {}, globals: {}, tests: [], logs };

  const QuickJS = await loadQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes ?? DEFAULT_SCRIPT_MEMORY);
  runtime.setMaxStackSize(1024 * 1024);
  const deadline = Date.now() + timeMs;
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  const vm = runtime.newContext();

  try {
    const host = (name: string, fn: (...args: string[]) => string | undefined) => {
      const h = vm.newFunction(name, (...handles) => {
        const out = fn(...handles.map((x) => vm.getString(x)));
        return out === undefined ? vm.undefined : vm.newString(out);
      });
      vm.setProp(vm.global, name, h);
      h.dispose();
    };
    host('__host_log', (level, message) => {
      if (logs.length >= MAX_LOG_ENTRIES || logChars > MAX_LOG_CHARS * MAX_LOG_ENTRIES) return undefined;
      const msg = message.length > MAX_LOG_CHARS ? message.slice(0, MAX_LOG_CHARS) + '…' : message;
      logChars += msg.length;
      logs.push({ level: (['log', 'info', 'warn', 'error'].includes(level) ? level : 'log') as ScriptLog['level'], message: msg, source: label(input) });
      return undefined;
    });
    host('__host_uuid', () => randomUUID());
    host('__host_base64', (dir, s) => (dir === 'decode' ? Buffer.from(s, 'base64').toString('utf8') : Buffer.from(s, 'utf8').toString('base64')));
    const algorithm = (alg: string) => {
      if (alg !== 'sha256' && alg !== 'sha512') throw new Error(`unsupported hash ${alg}`);
      return alg;
    };
    host('__host_hash', (alg, s, enc) => createHash(algorithm(alg)).update(s, 'utf8').digest(enc === 'base64' ? 'base64' : 'hex'));
    host('__host_hmac', (alg, key, msg, enc) => createHmac(algorithm(alg), key).update(msg, 'utf8').digest(enc === 'base64' ? 'base64' : 'hex'));
    const inputHandle = vm.newString(JSON.stringify(input));
    vm.setProp(vm.global, '__input', inputHandle);
    inputHandle.dispose();

    const prelude = vm.evalCode(PRELUDE, 'apitest-prelude.js');
    if (prelude.error) {
      const e = vm.dump(prelude.error);
      prelude.error.dispose();
      throw new Error(`Script prelude failed: ${JSON.stringify(e)}`);
    }
    prelude.value.dispose();

    // The user's code runs inside a function, so `return` works and its names stay local.
    const run = vm.evalCode(`(function () {\n${code}\n})();`, `${input.source}-${input.phase}.js`);
    let error: string | undefined;
    if (run.error) {
      error = describeError(vm.dump(run.error), Date.now() >= deadline, timeMs);
      run.error.dispose();
    } else {
      run.value.dispose();
    }

    const outHandle = vm.unwrapResult(vm.evalCode('JSON.stringify(__out)'));
    const { error: _none, ...out } = JSON.parse(vm.getString(outHandle)) as Omit<ScriptResult, 'logs'>;
    outHandle.dispose();
    const result: ScriptResult = { ...out, logs, ...(error ? { error } : {}) };
    if (error) logs.push({ level: 'error', message: error, source: label(input) });
    return result;
  } catch (err) {
    // The sandbox itself broke down (usually: out of memory while copying the result back).
    const error = describeError(err, Date.now() >= deadline, timeMs);
    logs.push({ level: 'error', message: error, source: label(input) });
    return { ...empty, error };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

function describeError(e: unknown, timedOut: boolean, timeMs: number): string {
  const obj = (e && typeof e === 'object' ? e : {}) as { name?: string; message?: string; stack?: string };
  const message = obj.message ?? (typeof e === 'string' ? e : JSON.stringify(e));
  // Memory first: a script can run out of memory after the deadline has also passed.
  if (/out of memory|memory limit|allocation failed/i.test(message)) return 'Script stopped: it used more than 64 MB of memory';
  if (timedOut || /interrupted/i.test(message)) return `Script stopped: it ran longer than ${timeMs / 1000} s (an endless loop?)`;
  const where = obj.stack ? /:(\d+)/.exec(obj.stack)?.[1] : undefined;
  // Line numbers count from the first line of the script (the wrapper adds one line).
  const line = where ? ` (line ${Math.max(1, Number(where) - 1)})` : '';
  return `${obj.name && obj.name !== 'Error' ? `${obj.name}: ` : ''}${message}${line}`;
}
