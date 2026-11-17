import { randomUUID, randomInt } from 'node:crypto';

/**
 * Variable scopes, highest priority first:
 * runtime (extracted during a run) > CLI overrides > environment > globals > collection
 */
export class VariableScope {
  private layers: Record<string, unknown>[];

  constructor(...layers: (Record<string, unknown> | undefined)[]) {
    this.layers = layers.map((l) => l ?? {});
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

const VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
// Non-global copy for .test() so it never shares lastIndex state with VAR_RE.
const HAS_VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}/;

function dynamicValue(name: string): string | undefined {
  if (name === '$uuid' || name === '$guid') return randomUUID();
  if (name === '$timestamp') return String(Math.floor(Date.now() / 1000));
  if (name === '$timestampMs') return String(Date.now());
  if (name === '$isoTimestamp') return new Date().toISOString();
  if (name === '$randomInt') return String(randomInt(0, 1000));
  if (name.startsWith('$env.')) return process.env[name.slice(5)];
  return undefined;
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
