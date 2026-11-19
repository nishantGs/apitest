import type { Assertion, Collection, CollectionItem, FolderItem, RequestDef, RequestItem } from '@apitest/core';

export const api = window.api;

/**
 * What the editor works on. A JSON body is edited as text and only parsed
 * on save/send, so invalid JSON mid-typing never loses what was typed.
 */
export interface Draft {
  def: RequestDef;
  jsonText: string;
}

export function toDraft(def: RequestDef): Draft {
  const jsonText = def.body?.type === 'json' ? JSON.stringify(def.body.content, null, 2) : '';
  return { def: structuredClone(def), jsonText };
}

/** Builds the RequestDef to save or send. Throws if the JSON body is invalid. */
export function fromDraft(d: Draft): RequestDef {
  const def = structuredClone(d.def);
  if (def.body?.type === 'json') {
    const text = d.jsonText.trim();
    try {
      def.body = { type: 'json', content: text ? JSON.parse(text) : null };
    } catch (err) {
      throw new Error(`Body is not valid JSON: ${(err as Error).message}`);
    }
  }
  return def;
}

export const draftKey = (d: Draft | null) => (d ? JSON.stringify(d) : '');

export function errorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  // ipcRenderer.invoke wraps errors: "Error invoking remote method 'x': Error: message"
  return msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

export function findRequest(items: CollectionItem[], path: string): RequestItem | undefined {
  for (const it of items) {
    if (it.kind === 'request' && it.path === path) return it;
    if (it.kind === 'folder') {
      const found = findRequest(it.items, path);
      if (found) return found;
    }
  }
  return undefined;
}

export function allFolders(items: CollectionItem[], out: FolderItem[] = []): FolderItem[] {
  for (const it of items) {
    if (it.kind === 'folder') {
      out.push(it);
      allFolders(it.items, out);
    }
  }
  return out;
}

export function newRequest(col: Collection | null, name: string): RequestDef {
  const hasBase = (vars: { key: string }[]) => vars.some((v) => v.key === 'baseUrl');
  const base = !!col && (hasBase(col.variables) || col.environments.some((e) => hasBase(e.variables)));
  return { name, method: 'GET', url: base ? '{{baseUrl}}/' : 'http://localhost' };
}

/** Assertion values are typed in a text box: numbers, booleans, arrays stay typed, the rest is a string. */
export function parseExpected(text: string): unknown {
  const t = text.trim();
  if (t === '') return '';
  if (/^(-?\d+(\.\d+)?|true|false|null)$/.test(t) || t.startsWith('[') || t.startsWith('{')) {
    try {
      return JSON.parse(t);
    } catch {
      return text;
    }
  }
  return text;
}

export function formatExpected(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === undefined) return '';
  return JSON.stringify(v);
}

export function describeAssertion(a: Assertion): string {
  // A script test (at.test): its name says what it checks.
  if (a.target === 'script') return a.path ?? 'script test';
  const subject = a.path !== undefined && a.path !== '' ? `${a.target} ${a.path}` : a.target;
  if (a.op === 'exists') return `${subject} ${a.expected === false ? 'does not exist' : 'exists'}`;
  return `${subject} ${a.op} ${JSON.stringify(a.expected)}`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function statusClass(status?: number): string {
  if (!status) return 'status-err';
  if (status < 300) return 'status-ok';
  if (status < 400) return 'status-redirect';
  return 'status-err';
}

export const METHOD_CLASS: Record<string, string> = {
  GET: 'm-get',
  POST: 'm-post',
  PUT: 'm-put',
  PATCH: 'm-patch',
  DELETE: 'm-delete',
  HEAD: 'm-other',
  OPTIONS: 'm-other',
};

export function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function storageSet(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage is a convenience only.
  }
}

/** Drops empty and default fields and sorts keys, so equivalent requests compare equal. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      const c = canonical((v as Record<string, unknown>)[k]);
      if (c === undefined) continue;
      if (c && typeof c === 'object' && !Array.isArray(c) && Object.keys(c).length === 0 && k !== 'content') continue;
      if (Array.isArray(c) && c.length === 0 && k === 'assert') continue;
      out[k] = c;
    }
    return out;
  }
  return v;
}

/** True when the draft holds the same request as `def` (e.g. what was just reloaded from disk). */
export function sameRequest(d: Draft, def: RequestDef): boolean {
  try {
    const strip = (r: RequestDef) => ({
      ...r,
      body: r.body?.type === 'none' ? undefined : r.body,
      auth: r.auth?.type === 'inherit' ? undefined : r.auth,
    });
    return JSON.stringify(canonical(strip(fromDraft(d)))) === JSON.stringify(canonical(strip(def)));
  } catch {
    return false;
  }
}

/** Every request in the collection, in tree order. */
export function allRequests(items: CollectionItem[], out: RequestItem[] = []): RequestItem[] {
  for (const it of items) {
    if (it.kind === 'request') out.push(it);
    else allRequests(it.items, out);
  }
  return out;
}

export const findRequestById = (items: CollectionItem[], id: string) => allRequests(items).find((r) => r.request.id === id);

/** "users/admin/x.yaml" -> "users/admin"; "x.yaml" -> "" */
export const parentPath = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
