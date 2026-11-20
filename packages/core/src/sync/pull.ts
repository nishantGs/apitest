import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BundleFile } from '../bundle.js';
import { loadCollection } from '../collection.js';
import { LOCAL_DIR, readLocalState, writeLocalState } from '../local-state.js';
import type { CollectionItem, Variable } from '../types.js';
import { collectionToItems, itemsToBundle, type SyncItem } from './items.js';

/*
 * Bringing a workspace's newer version into a linked folder ("Reload"), and
 * telling whether the folder was changed locally since it last synced.
 *
 * Both work on the collection's *shared files*: what an upload would send,
 * normalized the same way (collectionToItems → itemsToBundle), so formatting
 * differences on disk never count as a change. Fingerprints (SHA-256 per
 * path) are kept in .apitest/sync.json at every upload, download and reload.
 * Nothing in .apitest/ (local values, secrets, tokens, caches) is ever
 * touched, and files the collection doesn't know (a README) are left alone.
 */

export type FileHashes = Record<string, string>;

const bytes = (f: BundleFile) => (typeof f === 'string' ? Buffer.from(f, 'utf8') : Buffer.from(f.base64, 'base64'));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** JSON with sorted keys: the same comparison the server makes before it counts an item as changed. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const keys = Object.keys(v)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * Fingerprint of one sync item: what it is, where it is and what it holds.
 * `sort` is left out on purpose: it follows the order of files on disk, so
 * deleting one request would otherwise "change" all its later siblings and
 * push them (and overwrite a teammate's edit to one of them).
 */
export function itemHash(it: SyncItem): string {
  const { id, kind, parentId, name, fileName, data } = it;
  return createHash('sha256')
    .update(stableJson({ id, kind, parentId, name, fileName, data: JSON.parse(JSON.stringify(data)) }))
    .digest('hex');
}

export const itemHashes = (items: SyncItem[]): Record<string, string> => Object.fromEntries(items.map((i) => [i.id, itemHash(i)]));

export function hashFiles(files: Record<string, BundleFile>): FileHashes {
  return Object.fromEntries(Object.entries(files).map(([p, f]) => [p, sha(bytes(f))]));
}

/** The files of the collection at `root` as they would be shared. */
export async function sharedFiles(root: string): Promise<Record<string, BundleFile>> {
  return itemsToBundle(await collectionToItems(await loadCollection(root))).files;
}

/** Paths added, changed or removed in `now` compared to `before`, sorted. */
export function changedPaths(before: FileHashes, now: FileHashes): string[] {
  const all = new Set([...Object.keys(before), ...Object.keys(now)]);
  return [...all].filter((p) => before[p] !== now[p]).sort();
}

/**
 * Moves secret values that are still in shared files (environments, collection.yaml, folder.yaml)
 * into .apitest/local.yaml, unless a local value is set already. Returns how many were moved.
 * Sync never sends secret values, so without this a sync would replace those files and lose them.
 */
export async function keepSecretsLocal(root: string): Promise<number> {
  const col = await loadCollection(root);
  const local = await readLocalState(root);
  let moved = 0;
  const keep = (target: Record<string, string>, vars: Variable[] | undefined) => {
    for (const v of vars ?? []) {
      if (!v.secret || v.value === undefined || v.value === '' || target[v.key] !== undefined) continue;
      target[v.key] = v.value;
      moved++;
    }
  };
  for (const env of col.environments) keep((local.environments[env.id] ??= {}), env.variables);
  keep(local.collection, col.variables);
  const walk = (list: CollectionItem[]) => {
    for (const it of list) {
      if (it.kind !== 'folder') continue;
      local.folders ??= {};
      keep((local.folders[it.id] ??= {}), it.variables);
      walk(it.items);
    }
  };
  walk(col.items);
  if (moved) await writeLocalState(root, local);
  return moved;
}

export interface ApplyResult {
  written: string[];
  removed: string[];
  /** Fingerprints of the shared files now in the folder (record them in the sync link). */
  hashes: FileHashes;
}

/**
 * Makes the folder's shared files match `items` (a full collection from the
 * server): writes new and changed files, removes the collection's files that
 * are no longer in it (through `remove`, e.g. the Recycle Bin), then drops
 * folders left empty.
 */
export async function applyItemsToFolder(root: string, items: SyncItem[], opts: { remove?: (fullPath: string) => Promise<void> } = {}): Promise<ApplyResult> {
  const base = path.resolve(root);
  const next = itemsToBundle(items).files;
  // Shared files are about to be replaced by versions that (rightly) carry no secret values: a secret
  // whose value still sits in a shared file (an older or hand-written collection) moves to local state first.
  if (existsSync(path.join(base, 'collection.yaml'))) await keepSecretsLocal(base);
  const current = existsSync(path.join(base, 'collection.yaml')) ? await sharedFiles(base) : {};
  const full = (p: string) => {
    const f = path.join(base, ...p.split('/'));
    // itemsToBundle already rejects unsafe paths; this keeps .apitest/ and everything outside root out of reach regardless.
    if (!f.startsWith(base + path.sep) || p.split('/')[0] === LOCAL_DIR) throw new Error(`Refusing to write outside the collection: ${p}`);
    return f;
  };

  const written: string[] = [];
  for (const [p, content] of Object.entries(next)) {
    const target = full(p);
    const data = bytes(content);
    const onDisk = existsSync(target) ? await readFile(target).catch(() => undefined) : undefined;
    if (onDisk && onDisk.equals(data)) continue;
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data);
    written.push(p);
  }

  const removed: string[] = [];
  const remove = opts.remove ?? ((f: string) => rm(f, { force: true }));
  for (const p of Object.keys(current)) {
    if (p in next) continue;
    const target = full(p);
    if (!existsSync(target)) continue;
    await remove(target);
    removed.push(p);
  }
  // Folders the removed files leave empty (a deleted folder, an example folder), innermost first.
  const dirs = new Set<string>();
  for (const p of removed) {
    const parts = p.split('/').slice(0, -1);
    for (let i = parts.length; i > 0; i--) dirs.add(parts.slice(0, i).join('/'));
  }
  for (const d of [...dirs].sort((a, b) => b.split('/').length - a.split('/').length)) {
    const target = full(d);
    if (existsSync(target) && (await readdir(target)).length === 0) await rmdir(target).catch(() => undefined);
  }

  return { written: written.sort(), removed: removed.sort(), hashes: hashFiles(next) };
}
