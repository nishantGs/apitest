/**
 * Small JSONPath subset:
 *   $                 root
 *   $.a.b             properties
 *   $['a b']          quoted properties
 *   $.items[0]        array index (negative allowed: [-1] = last)
 *   $.items[*].id     wildcard (returns an array)
 *   $.items.length    array/string length
 */
type Segment = { kind: 'prop'; name: string } | { kind: 'index'; index: number } | { kind: 'wildcard' };

export function parsePath(path: string): Segment[] {
  const p = path.trim();
  if (!p.startsWith('$')) throw new Error(`JSONPath must start with $: ${path}`);
  const segs: Segment[] = [];
  let i = 1;
  while (i < p.length) {
    const ch = p[i];
    if (ch === '.') {
      i++;
      if (p[i] === '*') {
        segs.push({ kind: 'wildcard' });
        i++;
        continue;
      }
      let name = '';
      while (i < p.length && p[i] !== '.' && p[i] !== '[') name += p[i++];
      if (!name) throw new Error(`Empty property in JSONPath: ${path}`);
      segs.push({ kind: 'prop', name });
    } else if (ch === '[') {
      const end = findClose(p, i);
      const inner = p.slice(i + 1, end).trim();
      i = end + 1;
      if (inner === '*') segs.push({ kind: 'wildcard' });
      else if (/^-?\d+$/.test(inner)) segs.push({ kind: 'index', index: Number(inner) });
      else if (/^(['"]).*\1$/.test(inner)) segs.push({ kind: 'prop', name: inner.slice(1, -1) });
      else throw new Error(`Unsupported JSONPath segment [${inner}] in ${path}`);
    } else {
      throw new Error(`Unexpected "${ch}" in JSONPath: ${path}`);
    }
  }
  return segs;
}

function findClose(p: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < p.length; i++) {
    const c = p[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ']') return i;
  }
  throw new Error(`Unclosed [ in JSONPath: ${p}`);
}

const NOT_FOUND = Symbol('notFound');

/** Returns { found, value }. Wildcards produce arrays of matches. */
export function queryPath(data: unknown, path: string): { found: boolean; value: unknown } {
  const segs = parsePath(path);
  let current: unknown[] = [data];
  let multi = false;
  for (const seg of segs) {
    const next: unknown[] = [];
    for (const node of current) {
      if (seg.kind === 'wildcard') {
        multi = true;
        if (Array.isArray(node)) next.push(...node);
        else if (node && typeof node === 'object') next.push(...Object.values(node));
      } else {
        const v = step(node, seg);
        if (v !== NOT_FOUND) next.push(v);
      }
    }
    current = next;
  }
  if (multi) return { found: current.length > 0, value: current };
  return current.length ? { found: true, value: current[0] } : { found: false, value: undefined };
}

function step(node: unknown, seg: Segment): unknown {
  if (seg.kind === 'index') {
    if (!Array.isArray(node)) return NOT_FOUND;
    const idx = seg.index < 0 ? node.length + seg.index : seg.index;
    return idx >= 0 && idx < node.length ? node[idx] : NOT_FOUND;
  }
  if (seg.kind === 'prop') {
    if (seg.name === 'length' && (Array.isArray(node) || typeof node === 'string')) return node.length;
    if (node && typeof node === 'object' && Object.prototype.hasOwnProperty.call(node, seg.name)) {
      return (node as Record<string, unknown>)[seg.name];
    }
  }
  return NOT_FOUND;
}
