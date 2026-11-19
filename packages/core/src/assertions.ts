import { queryPath } from './jsonpath.js';
import {
  ASSERTION_OPS,
  type Assertion,
  type AssertionOp,
  type AssertionResult,
  type AssertionTarget,
  type HttpResponse,
} from './types.js';

const TARGETS: AssertionTarget[] = ['status', 'responseTime', 'header', 'jsonpath', 'body'];
const PATH_TARGETS = new Set<AssertionTarget>(['header', 'jsonpath']);

/**
 * Convert the YAML shorthand into normalized assertions.
 *
 *   - status: 201                      -> status equals 201
 *   - status: { in: [200, 201] }
 *   - responseTime: { lt: 800 }
 *   - header: content-type
 *     contains: application/json
 *   - jsonpath: $.id                   -> exists: true
 *   - jsonpath: $.name
 *     equals: Ram
 *   - body: { contains: "ok" }
 */
export function parseAssertions(raw: unknown): Assertion[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new Error('"assert" must be a list');
  return raw.flatMap((entry, i) => parseOne(entry, i));
}

function parseOne(entry: unknown, i: number): Assertion[] {
  if (!entry || typeof entry !== 'object') throw new Error(`assert[${i}] must be an object`);
  const e = entry as Record<string, unknown>;

  // Already-normalized form (what the UI writes)
  if (typeof e.target === 'string' && typeof e.op === 'string') {
    return [{ target: e.target as AssertionTarget, path: e.path as string | undefined, op: e.op as AssertionOp, expected: e.expected }];
  }

  const targets = TARGETS.filter((t) => t in e);
  if (targets.length !== 1) {
    throw new Error(`assert[${i}] needs exactly one of: ${TARGETS.join(', ')}`);
  }
  const target = targets[0];

  if (PATH_TARGETS.has(target)) {
    const path = String(e[target]);
    const ops = Object.keys(e).filter((k) => k !== target);
    if (ops.length === 0) return [{ target, path, op: 'exists', expected: true }];
    return ops.map((op) => ({ target, path, op: checkOp(op, i), expected: e[op] }));
  }

  const v = e[target];
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    return Object.entries(v).map(([op, expected]) => ({ target, op: checkOp(op, i), expected }));
  }
  return [{ target, op: 'equals', expected: v }];
}

function checkOp(op: string, i: number): AssertionOp {
  if (!(ASSERTION_OPS as string[]).includes(op)) {
    throw new Error(`assert[${i}]: unknown operator "${op}". Use one of: ${ASSERTION_OPS.join(', ')}`);
  }
  return op as AssertionOp;
}

/** Turn normalized assertions back into the readable YAML shorthand. */
export function serializeAssertions(list: Assertion[]): Record<string, unknown>[] {
  return list.map((a) => {
    if (a.path !== undefined) {
      if (a.op === 'exists' && a.expected === true) return { [a.target]: a.path };
      return { [a.target]: a.path, [a.op]: a.expected };
    }
    if (a.op === 'equals') return { [a.target]: a.expected };
    return { [a.target]: { [a.op]: a.expected } };
  });
}

function actualFor(a: Assertion, res: HttpResponse): { found: boolean; value: unknown } {
  switch (a.target) {
    case 'status':
      return { found: true, value: res.status };
    case 'responseTime':
      return { found: true, value: res.timeMs };
    case 'body':
      return { found: true, value: res.body };
    case 'header': {
      const v = res.headers[(a.path ?? '').toLowerCase()];
      return { found: v !== undefined, value: v };
    }
    case 'jsonpath':
      if (res.json === undefined) return { found: false, value: undefined };
      return queryPath(res.json, a.path ?? '$');
    case 'script':
      // Script tests are decided by at.test() in the sandbox, never evaluated here.
      return { found: false, value: undefined };
  }
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function looseEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'string' && b.trim() !== '') return a === Number(b);
  if (typeof b === 'number' && typeof a === 'string' && a.trim() !== '') return b === Number(a);
  if (typeof a === 'object' && typeof b === 'object' && a && b) return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

function fmt(v: unknown): string {
  if (typeof v === 'string') return v.length > 80 ? JSON.stringify(v.slice(0, 77) + '...') : JSON.stringify(v);
  const s = JSON.stringify(v);
  if (s === undefined) return String(v);
  return s.length > 80 ? s.slice(0, 77) + '...' : s;
}

export function describeAssertion(a: Assertion): string {
  if (a.target === 'script') return a.path ?? 'script test';
  const subject = a.path !== undefined ? `${a.target} ${a.path}` : a.target;
  if (a.op === 'exists') return `${subject} ${a.expected === false ? 'does not exist' : 'exists'}`;
  return `${subject} ${a.op} ${fmt(a.expected)}`;
}

export function evaluateAssertion(a: Assertion, res: HttpResponse): AssertionResult {
  const { found, value } = actualFor(a, res);
  let passed: boolean;
  try {
    passed = check(a.op, value, found, a.expected);
  } catch (err) {
    return { assertion: a, passed: false, actual: value, message: `${describeAssertion(a)}: ${(err as Error).message}` };
  }
  const desc = describeAssertion(a);
  const message = passed
    ? desc
    : !found && a.op !== 'exists'
      ? `${desc}, but it was not found`
      : `${desc}, but got ${fmt(value)}`;
  return { assertion: a, passed, actual: value, message };
}

function check(op: AssertionOp, actual: unknown, found: boolean, expected: unknown): boolean {
  switch (op) {
    case 'exists':
      return expected === false ? !found : found;
    case 'equals':
      return found && looseEqual(actual, expected);
    case 'notEquals':
      return !looseEqual(actual, expected);
    case 'contains':
    case 'notContains': {
      let has: boolean;
      if (Array.isArray(actual)) has = actual.some((x) => looseEqual(x, expected));
      else if (typeof actual === 'string') has = actual.includes(String(expected));
      else if (actual && typeof actual === 'object') has = String(expected) in actual;
      else has = false;
      return op === 'contains' ? found && has : !has;
    }
    case 'matches':
      return found && new RegExp(String(expected)).test(String(actual));
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      const x = Number(actual);
      const y = Number(expected);
      if (!found || Number.isNaN(x) || Number.isNaN(y)) return false;
      return op === 'lt' ? x < y : op === 'lte' ? x <= y : op === 'gt' ? x > y : x >= y;
    }
    case 'in':
      if (!Array.isArray(expected)) throw new Error('"in" needs a list');
      return found && expected.some((e) => looseEqual(actual, e));
    case 'type':
      return found && typeOf(actual) === String(expected);
  }
}

/**
 * Extract a value from a response.
 *   "$.data.token"     JSONPath into the body
 *   "header:Location"  response header
 *   "status"           status code
 *   "body"             raw body text
 */
export function extractValue(spec: string, res: HttpResponse): unknown {
  const s = spec.trim();
  if (s === 'status') return res.status;
  if (s === 'body') return res.body;
  if (s.toLowerCase().startsWith('header:')) return res.headers[s.slice(7).trim().toLowerCase()];
  if (s.startsWith('$')) return res.json === undefined ? undefined : queryPath(res.json, s).value;
  throw new Error(`Invalid extract "${spec}". Use a JSONPath ($.x), header:<name>, status or body`);
}
