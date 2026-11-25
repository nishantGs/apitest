import { appendFileSync } from 'node:fs';
import { WebSocket } from 'undici';
import { readSyncLink, type TeamRun } from '@apitest/core';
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

/** APITEST_DEBUG_SYNC=<file>: a timestamped log of lock requests and messages (for support; off by default). */
const debugFile = process.env.APITEST_DEBUG_SYNC;
const debug = (...parts: unknown[]) => {
  if (debugFile) appendFileSync(debugFile, `${new Date().toISOString()} ${parts.join(' ')}
`);
};

const PING_MS = 25_000;
/** Held locks are renewed this often (the server keeps one for 60 s). */
const RENEW_MS = 30_000;
/** A lock is let go this long after the editor is done, so the save that ended the edit is sent first. */
const RELEASE_DELAY_MS = 1500;

type Holder = { userId: string; name: string };
type Viewer = { userId: string; name: string; itemId: string | null };
type LockReply = { type?: string; holder?: Holder; message?: string };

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
  /** Who holds which item of the followed collection (from the server). */
  private locks = new Map<string, Holder>();
  /** Items this app holds a lock on: renewed while held, taken again after reconnecting. */
  private mine = new Set<string>();
  private renew?: NodeJS.Timeout;
  /** Replies to lock requests, by message id. */
  private replies = new Map<string, (m: LockReply) => void>();
  /** Releases waiting for RELEASE_DELAY_MS, by item. */
  private releasing = new Map<string, NodeJS.Timeout>();
  private nextId = 0;
  /** What this app shows (M12 presence): sent when following that root, and again after every reconnect. */
  private viewing?: { root: string; itemId: string | null };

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
    this.mine.clear();
    for (const t of this.releasing.values()) clearTimeout(t);
    this.releasing.clear();
    this.setLocks(new Map(), root);
    if (root) this.emit({ root, kind: 'presence', viewers: [] });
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
    clearInterval(this.renew);
    this.retry = this.ping = this.renew = undefined;
    for (const done of this.replies.values()) done({ type: 'closed' });
    this.replies.clear();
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
      clearInterval(this.renew);
      this.renew = setInterval(() => {
        for (const itemId of this.mine) this.sendLock('lock', itemId);
      }, RENEW_MS);
    });
    socket.addEventListener('message', (ev) => {
      if (gen !== this.generation) return;
      let msg: {
        type?: string;
        id?: string;
        workspaceId?: string;
        collectionId?: string;
        version?: number;
        name?: string;
        by?: { id: string; name: string };
        reason?: string;
        locks?: { collectionId: string; itemId: string; holder: Holder }[];
        collections?: { collectionId: string; viewers: Viewer[] }[];
      };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id && this.replies.has(msg.id)) {
        this.replies.get(msg.id)!(msg as LockReply);
        this.replies.delete(msg.id);
        return;
      }
      if (msg.type === 'locks' && msg.workspaceId === w.workspaceId) {
        this.setLocks(new Map((msg.locks ?? []).filter((l) => l.collectionId === w.collectionId).map((l) => [l.itemId, l.holder])));
        // Locks held before a reconnect are taken again.
        for (const itemId of this.mine) this.sendLock('lock', itemId);
        return;
      }
      if (msg.type === 'presence' && msg.workspaceId === w.workspaceId) {
        const mine = (msg.collections ?? []).find((c) => c.collectionId === w.collectionId);
        this.setViewers(mine?.viewers ?? []);
        return;
      }
      if (msg.type === 'subscribed') {
        this.sendView();
        void this.catchUp(gen);
      }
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
    msg: {
      type?: string;
      collectionId?: string;
      itemId?: string;
      holder?: unknown;
      version?: number;
      name?: string;
      by?: { id: string; name: string };
      reason?: string;
      viewers?: Viewer[];
      run?: TeamRun;
    },
  ) {
    const w = this.watch;
    if (!w || gen !== this.generation) return;
    if (msg.type === 'workspace.removed') {
      this.emit({ root: w.root, kind: 'removed', reason: msg.reason ?? 'You no longer have access to this workspace.' });
      return;
    }
    // Someone joined, left or changed role: the Shared list counts members (M12).
    if (msg.type === 'members.changed') {
      this.emit({ root: w.root, kind: 'members' });
      return;
    }
    if (msg.collectionId !== w.collectionId) return;
    if (msg.type === 'lock.changed') {
      if (!msg.itemId) return;
      const next = new Map(this.locks);
      if (msg.holder) next.set(msg.itemId, msg.holder as Holder);
      else next.delete(msg.itemId);
      this.setLocks(next);
      if (msg.holder === null) this.handlers.onLockReleased(w.root, msg.itemId);
      return;
    }
    if (msg.type === 'presence.changed') {
      this.setViewers(msg.viewers ?? []);
      return;
    }
    if (msg.type === 'run.added') {
      if (msg.run) this.emit({ root: w.root, kind: 'run', run: msg.run });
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

  // ----- presence (M12) -----

  /** Others viewing the followed collection (your own other windows left out). */
  private setViewers(viewers: Viewer[]): void {
    const w = this.watch;
    if (!w) return;
    this.emit({ root: w.root, kind: 'presence', viewers: viewers.filter((v) => v.userId !== w.me).map((v) => ({ name: v.name, itemId: v.itemId })) });
  }

  private sendView(): void {
    const w = this.watch;
    const s = this.socket;
    if (!w || !s || s.readyState !== WebSocket.OPEN) return;
    const v = this.viewing?.root === w.root ? this.viewing : undefined;
    s.send(JSON.stringify({ type: 'view', workspaceId: w.workspaceId, collectionId: v ? w.collectionId : null, itemId: v?.itemId ?? null }));
  }

  /** The window shows this request (itemId) of the collection at root, or no request (null). */
  view(root: string, itemId: string | null): void {
    if (this.viewing?.root === root && this.viewing.itemId === itemId) return;
    this.viewing = { root, itemId };
    if (this.watch?.root === root) this.sendView();
  }

  // ----- edit locks (M11b step 9) -----

  private setLocks(next: Map<string, Holder>, root = this.watch?.root): void {
    this.locks = next;
    if (!root) return;
    const me = this.watch?.me;
    const locks: Record<string, { name: string; mine: boolean }> = {};
    for (const [itemId, h] of next) locks[itemId] = { name: h.name, mine: h.userId === me };
    this.emit({ root, kind: 'locks', locks });
  }

  private sendLock(type: 'lock' | 'unlock', itemId: string, id?: string): boolean {
    const w = this.watch;
    const s = this.socket;
    debug('send', type, itemId, w ? 'following' : 'not following', s?.readyState === WebSocket.OPEN ? 'open' : 'not connected');
    if (!w || !s || s.readyState !== WebSocket.OPEN) return false;
    s.send(JSON.stringify({ type, workspaceId: w.workspaceId, collectionId: w.collectionId, itemId, ...(id ? { id } : {}) }));
    return true;
  }

  /**
   * Takes the edit lock on an item of the followed collection. `ok` when it
   * is ours, or when there is nothing to lock against (not shared, offline:
   * edits then wait in the sync engine). Not ok: someone else holds it.
   */
  async lock(root: string, itemId: string): Promise<{ ok: true } | { ok: false; holder: string }> {
    const w = this.watch;
    debug('lock()', itemId, w?.root === root ? 'this collection' : 'not followed', this.releasing.has(itemId) ? 'release pending' : '', this.mine.has(itemId) ? 'held' : '');
    if (!w || w.root !== root) return { ok: true };
    // Editing again before a pending release went out: just keep it.
    const pendingRelease = this.releasing.get(itemId);
    if (pendingRelease) {
      clearTimeout(pendingRelease);
      this.releasing.delete(itemId);
      if (this.mine.has(itemId)) return { ok: true };
    }
    const id = `l${++this.nextId}`;
    const reply = new Promise<LockReply>((resolve) => {
      this.replies.set(id, resolve);
      setTimeout(() => {
        if (this.replies.delete(id)) resolve({ type: 'timeout' });
      }, 5000);
    });
    // Wanted from now on: an unlock that comes before the server's reply (a quick edit and save) cancels it,
    // so a late "lock.ok" can't put it back and keep renewing a lock nobody uses.
    this.mine.add(itemId);
    if (!this.sendLock('lock', itemId, id)) {
      this.replies.delete(id);
      return { ok: true };
    }
    const m = await reply;
    debug('reply', itemId, m.type);
    if (m.type === 'lock.ok') {
      if (!this.mine.has(itemId)) this.sendLock('unlock', itemId); // released while we waited
      return { ok: true };
    }
    this.mine.delete(itemId);
    if (m.type === 'lock.denied' && m.holder) return { ok: false, holder: m.holder.name };
    // Viewers get an error (their edits stay local anyway); a timeout means no answer: edit, and let sync sort it out.
    return { ok: true };
  }

  unlock(root: string, itemId: string): void {
    debug('unlock()', itemId, this.watch?.root === root ? 'this collection' : 'not followed', this.releasing.has(itemId) ? 'release pending' : '');
    if (this.watch?.root !== root || this.releasing.has(itemId)) return;
    this.releasing.set(
      itemId,
      setTimeout(() => {
        this.releasing.delete(itemId);
        this.mine.delete(itemId);
        this.sendLock('unlock', itemId);
      }, RELEASE_DELAY_MS),
    );
  }
}
