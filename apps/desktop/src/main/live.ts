import { WebSocket } from 'undici';
import { readSyncLink } from '@apitest/core';
import type { SyncEvent } from '../shared/ipc.js';
import { accountClient } from './account.js';
import { syncStatus } from './workspaces.js';

/*
 * Live updates for the open collection (M11a step 4; M11b hands them to the
 * sync engine, which applies them). When the collection in
 * the window is linked to a workspace (.apitest/sync.json), the main process
 * keeps one WebSocket to the server (/api/ws, token in the Authorization
 * header), subscribes to that workspace, and tells the window when someone
 * else uploads a newer version, deletes the collection, or removes you.
 *
 * Reconnects with backoff (2 s doubling to 30 s). After every (re)connect it
 * compares versions once, so an upload made while offline is not missed.
 * Your own uploads are not reported (the event's `by` is you).
 */

type Emit = (e: SyncEvent) => void;

export interface LiveHandlers {
  /** Deleted collection, removed from the workspace. */
  emit: Emit;
  /** Someone else changed the collection (or did while we weren't listening): sync now. */
  onRemoteChange(root: string, by?: string): void;
  /** A lock on an item of this collection was released (unsent edits may go now). */
  onLockReleased(root: string, itemId: string): void;
}

interface Watch {
  root: string;
  server: string;
  workspaceId: string;
  collectionId: string;
  me: string;
}

const PING_MS = 25_000;

export class LiveSync {
  private watch?: Watch;
  /** The root last asked for (followed or not: it may not be linked). */
  private root?: string;
  private socket?: WebSocket;
  private retry?: NodeJS.Timeout;
  private ping?: NodeJS.Timeout;
  private backoff = 2000;
  /** Bumped on every watch change, so a late event from an old socket is ignored. */
  private generation = 0;
  private emit: Emit;

  constructor(private handlers: LiveHandlers) {
    this.emit = handlers.emit;
  }

  /**
   * Follows the collection at `root` (or nothing). Calling it again for the
   * same root does nothing unless `restart` (after signing in or out, or a
   * first upload that linked the folder).
   */
  async follow(root: string | undefined, opts: { restart?: boolean } = {}): Promise<void> {
    if (!opts.restart && root && this.root === root) return;
    this.root = root;
    const gen = ++this.generation;
    this.close();
    this.watch = undefined;
    if (!root) return;
    const link = await readSyncLink(root);
    if (!link) return;
    let account: Awaited<ReturnType<typeof accountClient>>;
    try {
      account = await accountClient();
    } catch {
      return; // not signed in: nothing to follow
    }
    if (gen !== this.generation || account.server !== link.server) return;
    this.watch = { root, server: link.server, workspaceId: link.workspaceId, collectionId: link.collectionId, me: account.user.id };
    this.backoff = 2000;
    this.connect(gen);
  }

  stop(): void {
    this.root = undefined;
    this.generation++;
    this.close();
    this.watch = undefined;
  }

  private close(): void {
    clearTimeout(this.retry);
    clearInterval(this.ping);
    this.retry = this.ping = undefined;
    const s = this.socket;
    this.socket = undefined;
    if (s && s.readyState <= WebSocket.OPEN) {
      try {
        s.close(1000, 'done');
      } catch {
        // already closing
      }
    }
  }

  private async connect(gen: number): Promise<void> {
    const w = this.watch;
    if (!w || gen !== this.generation) return;
    let token: string;
    try {
      token = (await accountClient()).client.token!;
    } catch {
      return;
    }
    if (gen !== this.generation) return;
    const url = `${w.server.replace(/^http/i, 'ws')}/api/ws`;
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as never);
    this.socket = socket;

    socket.addEventListener('open', () => {
      if (gen !== this.generation) return;
      this.backoff = 2000;
      socket.send(JSON.stringify({ type: 'subscribe', workspaceId: w.workspaceId }));
      this.ping = setInterval(() => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify({ type: 'ping' })), PING_MS);
    });
    socket.addEventListener('message', (ev) => {
      if (gen !== this.generation) return;
      let msg: { type?: string; workspaceId?: string; collectionId?: string; version?: number; name?: string; by?: { id: string; name: string }; reason?: string };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === 'subscribed') void this.catchUp(gen);
      else if (msg.workspaceId === w.workspaceId) void this.onEvent(gen, msg);
    });
    const retry = () => {
      if (gen !== this.generation || this.socket !== socket) return;
      clearInterval(this.ping);
      this.socket = undefined;
      this.retry = setTimeout(() => void this.connect(gen), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30_000);
    };
    socket.addEventListener('close', (ev) => {
      // 4001: the session is no longer valid; following again needs a new sign-in.
      if (ev.code === 4001) return;
      retry();
    });
    socket.addEventListener('error', () => undefined);
  }

  /** After (re)connecting: report a newer version that was uploaded while we weren't listening. */
  private async catchUp(gen: number): Promise<void> {
    const w = this.watch;
    if (!w) return;
    const s = await syncStatus(w.root).catch(() => undefined);
    if (gen !== this.generation || !s?.linked || s.remoteVersion === undefined || s.version === undefined) return;
    // Always one pass after (re)connecting: it pulls what we missed and sends what was changed here meanwhile.
    this.handlers.onRemoteChange(w.root, s.remoteVersion > s.version ? s.remoteUpdatedBy : undefined);
  }

  private async onEvent(
    gen: number,
    msg: { type?: string; collectionId?: string; itemId?: string; holder?: unknown; version?: number; name?: string; by?: { id: string; name: string }; reason?: string },
  ) {
    const w = this.watch;
    if (!w || gen !== this.generation) return;
    if (msg.type === 'workspace.removed') {
      this.emit({ root: w.root, kind: 'removed', reason: msg.reason ?? 'You no longer have access to this workspace.' });
      return;
    }
    if (msg.collectionId !== w.collectionId) return;
    if (msg.type === 'lock.changed') {
      if (msg.holder === null && msg.itemId) this.handlers.onLockReleased(w.root, msg.itemId);
      return;
    }
    if (msg.type === 'collection.deleted') {
      this.emit({ root: w.root, kind: 'deleted', by: msg.by?.name });
      return;
    }
    if (msg.type !== 'collection.changed' || typeof msg.version !== 'number') return;
    if (msg.by?.id === w.me) return; // our own upload
    // Already at (or past) that version: a reload or upload got there first.
    const link = await readSyncLink(w.root);
    if (gen !== this.generation || (link && link.version >= msg.version)) return;
    this.handlers.onRemoteChange(w.root, msg.by?.name);
  }
}
