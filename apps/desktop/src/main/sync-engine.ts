import {
  applyItemsToFolder,
  collectionToItems,
  hashFiles,
  itemHash,
  itemHashes,
  itemsToBundle,
  loadCollection,
  readSyncLink,
  writeSyncLink,
  type SyncClient,
  type SyncItem,
} from '@apitest/core';
import type { SyncEvent } from '../shared/ipc.js';

/*
 * Auto-sync for a collection folder linked to a workspace (M11b step 8).
 *
 * The folder stays a normal collection on disk (FileStore, runner, CLI and
 * git keep working); this engine keeps it in step with the server:
 *
 *   push  every item changed or deleted here since the last sync (compared
 *         with the server's version kept in .apitest/sync.json `items`) goes
 *         up as one item change; last writer wins per item
 *   pull  the server's collection comes down and is written into the
 *         folder, except items whose local edits could not be sent yet
 *         (offline, someone else's edit lock, view-only): those stay as they
 *         are here and are retried on the next pass
 *
 * A pass runs after local changes (debounced), when someone else's change is
 * announced, and after reconnecting. Passes for one folder never overlap.
 * No Electron imports, so it can be tested against a real server.
 */

export interface EngineAccount {
  client: SyncClient;
  server: string;
  user: { id: string; name: string };
}

export interface EngineDeps {
  /** The signed-in account, or undefined when nobody is signed in. */
  account(): Promise<EngineAccount | undefined>;
  /** How files that left the collection are removed (the Recycle Bin in the app). */
  remove?(fullPath: string): Promise<void>;
  emit(e: SyncEvent): void;
  /** Debounce for local changes, ms. */
  localDelayMs?: number;
}

export type PassReason = 'local' | 'remote';

export interface EngineState {
  /** Items changed or deleted here that the server doesn't have yet. */
  pending: number;
  /** Why they weren't sent (someone's edit lock, offline, an invalid change). */
  message?: string;
  offline?: boolean;
  /** Viewers' local edits are never sent. */
  viewOnly?: boolean;
}

interface Folder {
  timer?: NodeJS.Timeout;
  running?: Promise<void>;
  /** A pass was asked for while one was running: run again with this reason. */
  rerun?: { reason: PassReason; by?: string };
  state: EngineState;
}

const statusOf = (err: unknown) => (err as { status?: number })?.status;
const isNetwork = (err: unknown) => !statusOf(err) && /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|fetch failed|connect|socket/i.test(String((err as Error)?.message ?? err));
const bare = (it: SyncItem): SyncItem => ({ id: it.id, kind: it.kind, parentId: it.parentId, sort: it.sort, name: it.name, fileName: it.fileName, data: it.data }) as SyncItem;

export class SyncEngine {
  private folders = new Map<string, Folder>();

  constructor(private deps: EngineDeps) {}

  private folder(root: string): Folder {
    let f = this.folders.get(root);
    if (!f) this.folders.set(root, (f = { state: { pending: 0 } }));
    return f;
  }

  state(root: string): EngineState {
    return { ...this.folder(root).state };
  }

  /**
   * Asks for a pass. Local changes wait a moment (several saves become one
   * pass); remote news runs at once. Resolves when that pass is done.
   */
  schedule(root: string, reason: PassReason, by?: string): Promise<void> {
    const f = this.folder(root);
    if (reason === 'local' && this.deps.localDelayMs !== 0) {
      clearTimeout(f.timer);
      return new Promise((resolve) => {
        f.timer = setTimeout(() => void this.run(root, reason, by).then(resolve, resolve), this.deps.localDelayMs ?? 400);
      });
    }
    return this.run(root, reason, by);
  }

  /** Runs a pass now, or once the running one is done. */
  private run(root: string, reason: PassReason, by?: string): Promise<void> {
    const f = this.folder(root);
    if (f.running) {
      // Remote news beats a local-only pass: the rerun must also pull.
      if (!f.rerun || reason === 'remote') f.rerun = { reason, by: by ?? f.rerun?.by };
      return f.running;
    }
    f.running = (async () => {
      try {
        await this.pass(root, reason, by);
      } finally {
        f.running = undefined;
      }
      const next = f.rerun;
      f.rerun = undefined;
      if (next) await this.run(root, next.reason, next.by);
    })();
    return f.running;
  }

  /**
   * Runs `fn` for a folder while no pass runs (e.g. moving it to another
   * workspace, which rewrites its link). Passes asked for meanwhile run after.
   */
  async exclusive<T>(root: string, fn: () => Promise<T>): Promise<T> {
    const f = this.folder(root);
    while (f.running) await f.running.catch(() => undefined);
    let result!: T;
    let failure: unknown;
    f.running = (async () => {
      try {
        result = await fn();
      } catch (err) {
        failure = err;
      } finally {
        f.running = undefined;
      }
      const next = f.rerun;
      f.rerun = undefined;
      if (next) void this.run(root, next.reason, next.by);
    })();
    await f.running;
    if (failure) throw failure;
    return result;
  }

  private setState(root: string, s: EngineState): void {
    const f = this.folder(root);
    const before = JSON.stringify(f.state);
    f.state = s;
    if (JSON.stringify(s) !== before) this.deps.emit({ root, kind: 'state', ...s });
  }

  private async pass(root: string, reason: PassReason, by?: string): Promise<void> {
    const link = await readSyncLink(root);
    if (!link) return;
    const acc = await this.deps.account();
    if (!acc || acc.server !== link.server) return;

    let local: SyncItem[];
    try {
      local = await collectionToItems(await loadCollection(root));
    } catch (err) {
      this.setState(root, { ...this.folder(root).state, message: `Can't read the collection: ${(err as Error).message}` });
      return;
    }
    // A link made before auto-sync has no baseline: take the files as they are as the synced state.
    if (!link.items) {
      link.items = itemHashes(local);
      await writeSyncLink(root, link);
    }
    const baseline = link.items;
    const localById = new Map(local.map((i) => [i.id, i]));
    const changed = local.filter((i) => itemHash(i) !== baseline[i.id]);
    const deleted = Object.keys(baseline).filter((id) => !localById.has(id));
    const dirty = changed.length + deleted.length;
    if (reason === 'local' && !dirty) return;

    // ----- push -----
    const prev = this.folder(root).state;
    let state: EngineState = { pending: 0 };
    let pushed = false;
    /** The server version this folder accounts for: what it synced last, or what our own push made. */
    let known = link.version;
    if (dirty && prev.viewOnly && reason === 'local') {
      this.setState(root, { ...prev, pending: dirty });
      return;
    }
    if (dirty) {
      try {
        const res = await acc.client.changeItems(link.workspaceId, link.collectionId, { put: changed.map(bare), delete: deleted });
        known = res.collection.version;
        pushed = true;
      } catch (err) {
        const status = statusOf(err);
        if (isNetwork(err)) {
          this.setState(root, { pending: dirty, offline: true, message: 'Offline: your changes are kept here and sent when the server can be reached.' });
          return;
        }
        if (status === 404) {
          this.deps.emit({ root, kind: 'deleted' });
          this.setState(root, { pending: dirty, message: 'This collection is no longer in the workspace.' });
          return;
        }
        state =
          status === 403
            ? { pending: dirty, viewOnly: true, message: 'View only: your changes stay on this computer.' }
            : status === 423
              ? { pending: dirty, message: `${(err as Error).message.replace(/ Try again when they are done\.$/, '')} Your change is kept here and sent when they are done.` }
              : { pending: dirty, message: `Your changes could not be sent: ${(err as Error).message}` };
      }
    }

    // ----- pull -----
    let remote: Awaited<ReturnType<SyncClient['getItems']>>;
    try {
      remote = await acc.client.getItems(link.workspaceId, link.collectionId);
    } catch (err) {
      if (isNetwork(err)) this.setState(root, { pending: pushed ? 0 : dirty, offline: true, message: 'Offline: changes are sent and received when the server can be reached.' });
      else if (statusOf(err) === 404) this.deps.emit({ root, kind: 'deleted' });
      else this.setState(root, { ...state, message: `Could not get the workspace's version: ${(err as Error).message}` });
      return;
    }
    const serverItems = remote.items.map(bare);
    // Keep what couldn't be sent: local edits replace the server's item, local deletions stay deleted.
    const merged = new Map(serverItems.map((i) => [i.id, i]));
    if (!pushed && dirty) {
      for (const it of changed) merged.set(it.id, bare(it));
      for (const id of deleted) merged.delete(id);
      // Anything whose parent is gone here goes too (a folder deleted locally while a request was added in it remotely).
      for (let grew = true; grew; ) {
        grew = false;
        for (const it of merged.values()) {
          if (it.parentId && !merged.has(it.parentId)) {
            merged.delete(it.id);
            grew = true;
          }
        }
      }
    }
    let written: string[] = [];
    let removed: string[] = [];
    try {
      const res = await applyItemsToFolder(root, [...merged.values()], { remove: this.deps.remove });
      written = res.written;
      removed = res.removed;
    } catch (err) {
      this.setState(root, { ...state, message: `Your changes and the workspace's could not be combined: ${(err as Error).message}. Use Workspaces → Upload or Reload to choose a version.` });
      return;
    }
    await writeSyncLink(root, {
      ...link,
      version: remote.collection.version,
      syncedAt: new Date().toISOString(),
      items: itemHashes(serverItems),
      files: hashFiles(itemsToBundle(serverItems).files),
    });
    const files = written.length + removed.length;
    // Only someone else's changes are announced: the server must be past what this folder knew of. A pass
    // also rewrites files for other reasons (older-format files in the current format right after one's own
    // first upload), which must not read as a teammate's change.
    if (files && remote.collection.version > known) this.deps.emit({ root, kind: 'applied', by, files });
    this.setState(root, state);
  }
}
