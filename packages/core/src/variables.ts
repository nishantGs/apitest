import { randomUUID, randomInt } from 'node:crypto';
import type { CollectionItem, Environment, LocalState, Variable } from './types.js';

/** Names of the scopes, highest priority first (see buildScope). */
export type ScopeName = 'runtime' | 'data' | 'override' | 'environment' | 'collection' | 'global';

/**
 * Layers of variables, highest priority first. The first layer is writable
 * (runtime values set by `extract` or scripts).
 */
export class VariableScope {
  private layers: Record<string, unknown>[];
  private names: string[];

  constructor(...layers: (Record<string, unknown> | undefined)[]) {
    this.layers = layers.map((l) => l ?? {});
    this.names = this.layers.map((_, i) => `layer${i}`);
  }

  /** Builds a scope whose layers have names, so `source()` can report where a value came from. */
  static named(layers: [string, Record<string, unknown> | undefined][]): VariableScope {
    const s = new VariableScope(...layers.map(([, values]) => values));
    s.names = layers.map(([name]) => name);
    return s;
  }

  /** The values of one named layer (e.g. "environment"), or undefined if the scope has no such layer. */
  layer(name: string): Record<string, unknown> | undefined {
    const i = this.names.indexOf(name);
    return i < 0 ? undefined : this.layers[i];
  }

  /**
   * A scope with `extra` layers inserted just before the layer named `before`
   * (at the end if there is none). Every existing layer is shared, not copied,
   * so values set through either scope (extracts, scripts) are seen by both.
   */
  withLayers(extra: [string, Record<string, unknown>][], before: string): VariableScope {
    if (!extra.length) return this;
    const at = this.names.indexOf(before);
    const i = at < 0 ? this.layers.length : at;
    const s = new VariableScope();
    s.layers = [...this.layers.slice(0, i), ...extra.map(([, v]) => v), ...this.layers.slice(i)];
    s.names = [...this.names.slice(0, i), ...extra.map(([n]) => n), ...this.names.slice(i)];
    return s;
  }

  /** Sets a value in a named layer; without that layer, in the runtime layer. */
  setIn(name: string, key: string, value: unknown): void {
    (this.layer(name) ?? this.layers[0])[key] = value;
  }

  /** Which layer a variable resolves from, e.g. "environment". Undefined if not set anywhere. */
  source(name: string): string | undefined {
    const i = this.layers.findIndex((l) => Object.prototype.hasOwnProperty.call(l, name));
    return i < 0 ? undefined : this.names[i];
  }

  /** The first layer is the writable runtime layer. */
  set(name: string, value: unknown): void {
    this.layers[0][name] = value;
  }

  get(name: string): unknown {
    for (const layer of this.layers) {
      if (Object.prototype.hasOwnProperty.call(layer, name)) return layer[name];
    }
    return undefined;
  }

  has(name: string): boolean {
    return this.layers.some((l) => Object.prototype.hasOwnProperty.call(l, name));
  }

  /** Merged view, lowest priority first so higher layers win. */
  all(): Record<string, unknown> {
    return Object.assign({}, ...[...this.layers].reverse());
  }
}

// ---------- the variable model ----------

/**
 * Reads variables from a file: the list form (current) or the old `key: value`
 * map, whose values are treated as shared values. `secretKeys` comes from the
 * old `secrets:` list.
 */
export function parseVariables(raw: unknown, what: string, secretKeys: string[] = []): Variable[] {
  if (raw == null) return [];
  const secret = new Set(secretKeys);
  if (Array.isArray(raw)) {
    return raw.map((v, i) => {
      if (!v || typeof v !== 'object' || typeof (v as Record<string, unknown>).key !== 'string') {
        throw new Error(`${what}[${i}] needs a "key"`);
      }
      const r = v as Record<string, unknown>;
      const out: Variable = { key: r.key as string };
      if (r.value != null) out.value = typeof r.value === 'string' ? r.value : String(r.value);
      if (r.secret === true || secret.has(out.key)) out.secret = true;
      if (r.enabled === false) out.enabled = false;
      if (typeof r.description === 'string' && r.description) out.description = r.description;
      return out;
    });
  }
  if (typeof raw !== 'object') throw new Error(`"${what}" must be a list of variables`);
  return Object.entries(raw).map(([key, value]) => {
    const out: Variable = { key, value: value == null ? '' : typeof value === 'string' ? value : String(value) };
    if (secret.has(key)) out.secret = true;
    return out;
  });
}

/**
 * The list as written to a shared file. Secret values are dropped here, which
 * is what guarantees they never reach git: they belong in local state.
 */
export function serializeVariables(vars: Variable[]): Record<string, unknown>[] {
  return vars.map((v) => {
    const out: Record<string, unknown> = { key: v.key };
    if (!v.secret && v.value !== undefined) out.value = v.value;
    if (v.secret) out.secret = true;
    if (v.enabled === false) out.enabled = false;
    if (v.description) out.description = v.description;
    return out;
  });
}

/**
 * Effective values: the local value if there is one, otherwise the shared
 * value. Disabled variables are left out. Local values for keys that are not
 * defined in the file still count (local-only variables).
 */
export function effectiveValues(vars: Variable[], local: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const disabled = new Set<string>();
  for (const v of vars) {
    if (v.enabled === false) {
      disabled.add(v.key);
      continue;
    }
    if (v.value !== undefined) out[v.key] = v.value;
  }
  for (const [k, v] of Object.entries(local)) if (!disabled.has(k)) out[k] = v;
  return out;
}

/** Shared values only, as a plain map. Convenient for tests and simple callers. */
export const variablesToMap = (vars: Variable[]) => effectiveValues(vars);

/** `{ a: '1' }` -> `[{ key: 'a', value: '1' }]` */
export function mapToVariables(map: Record<string, string>, secretKeys: string[] = []): Variable[] {
  return parseVariables(map, 'variables', secretKeys);
}

/** Values that must be masked in output: secret variables of the collection and the environment. */
export function secretValuesFor(
  collection: { variables: Variable[]; local?: LocalState; items?: CollectionItem[] } | undefined,
  env?: Environment,
): string[] {
  const out: string[] = [];
  const add = (vars: Variable[], local: Record<string, string> = {}) => {
    const values = effectiveValues(vars, local);
    for (const v of vars) if (v.secret && values[v.key]) out.push(values[v.key]);
  };
  if (collection) add(collection.variables, collection.local?.collection);
  if (env) add(env.variables, collection?.local?.environments[env.id]);
  // Secret folder variables, in every folder (a run can reach any of them).
  const walk = (items: CollectionItem[]) => {
    for (const it of items) {
      if (it.kind !== 'folder') continue;
      if (it.variables?.length) add(it.variables, collection?.local?.folders?.[it.id]);
      walk(it.items);
    }
  };
  if (collection?.items) walk(collection.items);
  return [...new Set(out)];
}

const VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
// Non-global copy for .test() so it never shares lastIndex state with VAR_RE.
const HAS_VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}/;

function dynamicValue(name: string): string | undefined {
  if (name === '$uuid' || name === '$guid') return randomUUID();
  if (name === '$timestamp') return String(Math.floor(Date.now() / 1000));
  if (name === '$timestampMs') return String(Date.now());
  if (name === '$isoTimestamp') return new Date().toISOString();
  if (name === '$randomInt') return String(randomInt(0, 1000));
  if (name === '$randomString') return randomString(12);
  if (name === '$randomEmail') return `user.${randomString(8)}@example.com`;
  if (name.startsWith('$date:')) return formatDate(new Date(), name.slice(6));
  if (name === '$date') return formatDate(new Date(), 'YYYY-MM-DD');
  if (name.startsWith('$env.')) return process.env[name.slice(5)];
  return undefined;
}

const ALPHANUM = 'abcdefghijklmnopqrstuvwxyz0123456789';
function randomString(n: number): string {
  let out = '';
  for (let i = 0; i < n; i++) out += ALPHANUM[randomInt(0, ALPHANUM.length)];
  return out;
}

/** Formats a date with YYYY, MM, DD, HH, mm and ss (local time). Other characters are kept. */
export function formatDate(d: Date, format: string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const parts: Record<string, string> = {
    YYYY: String(d.getFullYear()),
    MM: pad(d.getMonth() + 1),
    DD: pad(d.getDate()),
    HH: pad(d.getHours()),
    mm: pad(d.getMinutes()),
    ss: pad(d.getSeconds()),
  };
  return format.replace(/YYYY|MM|DD|HH|mm|ss/g, (t) => parts[t]);
}

export interface ResolveContext {
  scope: VariableScope;
  /** Collects names that could not be resolved. */
  unresolved?: Set<string>;
}

/** Replace {{var}} in a string. Unknown variables are left as-is and recorded. */
export function resolveString(input: string, ctx: ResolveContext, depth = 0): string {
  return input.replace(VAR_RE, (match, rawName: string) => {
    const name = rawName.trim();
    let value: unknown;
    if (name.startsWith('$')) {
      value = dynamicValue(name);
    } else if (ctx.scope.has(name)) {
      value = ctx.scope.get(name);
    }
    if (value === undefined || value === null) {
      ctx.unresolved?.add(name);
      return match;
    }
    const str = typeof value === 'string' ? value : JSON.stringify(value);
    // Variables may reference other variables; cap depth to avoid cycles.
    return depth < 5 && HAS_VAR_RE.test(str) ? resolveString(str, ctx, depth + 1) : str;
  });
}

/** Deeply resolve variables in strings inside objects and arrays. */
export function resolveDeep<T>(value: T, ctx: ResolveContext): T {
  if (typeof value === 'string') return resolveString(value, ctx) as T;
  if (Array.isArray(value)) return value.map((v) => resolveDeep(v, ctx)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[resolveString(k, ctx)] = resolveDeep(v, ctx);
    return out as T;
  }
  return value;
}

/** Replace secret values with **** in text for safe display/logging. */
export function maskSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 3) out = out.split(s).join('****');
  }
  return out;
}
