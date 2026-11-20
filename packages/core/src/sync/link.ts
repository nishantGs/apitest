import { existsSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LOCAL_DIR, ensureLocalDir } from '../local-state.js';

/*
 * A collection folder that is linked to a workspace on a sync server keeps
 * the link in .apitest/sync.json: which server, workspace and collection,
 * and the collection version the files match. It is local to this machine
 * (like everything in .apitest/), so it never travels in git, bundles or uploads.
 */

export const SYNC_LINK_FILE = 'sync.json';

export interface SyncLink {
  /** Server base URL, without a trailing slash. */
  server: string;
  workspaceId: string;
  workspaceName?: string;
  /** The collection id (same as in collection.yaml). */
  collectionId: string;
  /** The server version the files on disk were last downloaded or uploaded at. */
  version: number;
  /** ISO time of the last download or upload. */
  syncedAt: string;
  /**
   * SHA-256 of each shared file (collection-relative path) at that moment, to
   * tell which files were changed here since (sync/pull.ts).
   */
  files?: Record<string, string>;
  /**
   * The server's version of every item at that moment (itemHash by id): the
   * baseline that tells which items were changed or deleted here and still
   * need to be sent (M11b auto-sync).
   */
  items?: Record<string, string>;
}

export const syncLinkPath = (root: string) => path.join(root, LOCAL_DIR, SYNC_LINK_FILE);

/** The folder's link, or undefined if it isn't linked (or the file is unreadable). */
export async function readSyncLink(root: string): Promise<SyncLink | undefined> {
  const file = syncLinkPath(root);
  if (!existsSync(file)) return undefined;
  try {
    const v = JSON.parse(await readFile(file, 'utf8')) as Partial<SyncLink>;
    if (typeof v.server !== 'string' || typeof v.workspaceId !== 'string' || typeof v.collectionId !== 'string') return undefined;
    return {
      server: v.server,
      workspaceId: v.workspaceId,
      ...(typeof v.workspaceName === 'string' ? { workspaceName: v.workspaceName } : {}),
      collectionId: v.collectionId,
      version: Number(v.version) || 0,
      syncedAt: typeof v.syncedAt === 'string' ? v.syncedAt : '',
      ...(v.files && typeof v.files === 'object' && !Array.isArray(v.files)
        ? { files: Object.fromEntries(Object.entries(v.files).filter(([, h]) => typeof h === 'string')) as Record<string, string> }
        : {}),
      ...(v.items && typeof v.items === 'object' && !Array.isArray(v.items)
        ? { items: Object.fromEntries(Object.entries(v.items).filter(([, h]) => typeof h === 'string')) as Record<string, string> }
        : {}),
    };
  } catch {
    return undefined;
  }
}

let tmpCounter = 0;

export async function writeSyncLink(root: string, link: SyncLink): Promise<void> {
  await ensureLocalDir(root);
  const file = syncLinkPath(root);
  const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ ...link, server: link.server.replace(/\/+$/, '') }, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

export async function removeSyncLink(root: string): Promise<void> {
  await rm(syncLinkPath(root), { force: true });
}
