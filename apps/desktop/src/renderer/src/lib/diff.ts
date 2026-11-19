/** One row of a side-by-side diff. Line numbers are 1-based; missing on the side without a line. */
export interface DiffRow {
  kind: 'same' | 'removed' | 'added' | 'changed';
  left?: string;
  right?: string;
  leftNo?: number;
  rightNo?: number;
}

type Op = { kind: 'same' | 'removed' | 'added'; line: string };

/**
 * Myers' O((N+M)·D) diff of two line arrays, as a list of operations.
 * Fast when the two texts are similar, which is the usual case for responses.
 */
export function diffLines(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        trace.push(v.slice());
        break outer;
      }
    }
  }

  // Walk back through the trace to recover the path.
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 2; d >= 0 && (x > 0 || y > 0); d--) {
    const vd = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && vd[offset + k - 1] < vd[offset + k + 1]) ? k + 1 : k - 1;
    const prevX = vd[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) ops.push({ kind: 'same', line: a[--x] }), y--;
    if (d === 0) break;
    if (x === prevX) ops.push({ kind: 'added', line: b[--y] });
    else ops.push({ kind: 'removed', line: a[--x] });
  }
  while (x > 0 && y > 0) ops.push({ kind: 'same', line: a[--x] }), y--;
  while (x > 0) ops.push({ kind: 'removed', line: a[--x] });
  while (y > 0) ops.push({ kind: 'added', line: b[--y] });
  return ops.reverse();
}

/** Side-by-side rows: runs of removed+added lines are paired up as "changed". */
export function sideBySide(left: string, right: string): DiffRow[] {
  const ops = diffLines(left.split('\n'), right.split('\n'));
  const rows: DiffRow[] = [];
  let l = 0;
  let r = 0;
  for (let i = 0; i < ops.length; ) {
    if (ops[i].kind === 'same') {
      rows.push({ kind: 'same', left: ops[i].line, right: ops[i].line, leftNo: ++l, rightNo: ++r });
      i++;
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    while (i < ops.length && ops[i].kind !== 'same') {
      (ops[i].kind === 'removed' ? removed : added).push(ops[i].line);
      i++;
    }
    for (let j = 0; j < Math.max(removed.length, added.length); j++) {
      const a = removed[j];
      const b = added[j];
      rows.push({
        kind: a !== undefined && b !== undefined ? 'changed' : a !== undefined ? 'removed' : 'added',
        left: a,
        right: b,
        leftNo: a !== undefined ? ++l : undefined,
        rightNo: b !== undefined ? ++r : undefined,
      });
    }
  }
  return rows;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  }
  return v;
}

/** Text to compare: JSON pretty-printed with sorted keys (so key order is not a difference), else as-is. */
export function comparable(body: string | undefined, json?: unknown): string {
  if (json !== undefined) return JSON.stringify(sortKeys(json), null, 2);
  const text = body ?? '';
  if (/^\s*[[{]/.test(text)) {
    try {
      return JSON.stringify(sortKeys(JSON.parse(text)), null, 2);
    } catch {
      // not JSON
    }
  }
  return text;
}
