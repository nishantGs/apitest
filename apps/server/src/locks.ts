/*
 * Edit locks (M11b): while someone edits a request, it is theirs. Held in
 * memory, like the WebSocket hub (one server process). A lock belongs to one
 * WebSocket connection: it lasts LOCK_MS unless renewed (the app renews
 * while the editor is open) and goes when that connection closes, so a
 * crashed app never keeps a request locked for long.
 *
 * Saves are checked against locks on the server (item changes and whole
 * uploads), so a lock is enforced, not just shown.
 */

export const LOCK_MS = 60_000;

export interface LockHolder {
  userId: string;
  name: string;
}

export interface LockInfo {
  workspaceId: string;
  collectionId: string;
  itemId: string;
  holder: LockHolder;
  expiresAt: number;
}

interface Entry extends LockInfo {
  /** The connection that took it. */
  owner: object;
}

const key = (w: string, c: string, i: string) => `${w}/${c}/${i}`;

export class Locks {
  private entries = new Map<string, Entry>();
  private sweeper: NodeJS.Timeout;

  /** `onChange` hears about every lock taken, released or expired (to tell the workspace). */
  constructor(
    private onChange: (lock: Omit<LockInfo, 'expiresAt' | 'holder'> & { holder: LockHolder | null }) => void,
    private now: () => number = Date.now,
  ) {
    this.sweeper = setInterval(() => this.sweep(), 5000);
    this.sweeper.unref?.();
  }

  close(): void {
    clearInterval(this.sweeper);
  }

  private live(k: string): Entry | undefined {
    const e = this.entries.get(k);
    if (e && e.expiresAt <= this.now()) {
      this.entries.delete(k);
      this.onChange({ workspaceId: e.workspaceId, collectionId: e.collectionId, itemId: e.itemId, holder: null });
      return undefined;
    }
    return e;
  }

  private sweep(): void {
    for (const k of [...this.entries.keys()]) this.live(k);
  }

  /** Takes or renews a lock. Returns the other holder when someone else has it. */
  acquire(owner: object, workspaceId: string, collectionId: string, itemId: string, holder: LockHolder): { ok: true; expiresAt: number } | { ok: false; holder: LockHolder } {
    const k = key(workspaceId, collectionId, itemId);
    const e = this.live(k);
    if (e && e.holder.userId !== holder.userId) return { ok: false, holder: e.holder };
    const expiresAt = this.now() + LOCK_MS;
    const fresh = !e;
    // The same person in a second window takes it over (it moves to the newer connection).
    this.entries.set(k, { workspaceId, collectionId, itemId, holder, expiresAt, owner });
    if (fresh) this.onChange({ workspaceId, collectionId, itemId, holder });
    return { ok: true, expiresAt };
  }

  /** Releases a lock this person holds (no-op otherwise). */
  release(userId: string, workspaceId: string, collectionId: string, itemId: string): void {
    const k = key(workspaceId, collectionId, itemId);
    const e = this.live(k);
    if (!e || e.holder.userId !== userId) return;
    this.entries.delete(k);
    this.onChange({ workspaceId, collectionId, itemId, holder: null });
  }

  /** Everything a connection held (it closed). */
  releaseOwner(owner: object): void {
    for (const [k, e] of [...this.entries]) {
      if (e.owner !== owner) continue;
      this.entries.delete(k);
      this.onChange({ workspaceId: e.workspaceId, collectionId: e.collectionId, itemId: e.itemId, holder: null });
    }
  }

  /** Everything in a workspace someone left or was removed from. */
  releaseUser(workspaceId: string, userId: string): void {
    for (const [k, e] of [...this.entries]) {
      if (e.workspaceId !== workspaceId || e.holder.userId !== userId) continue;
      this.entries.delete(k);
      this.onChange({ workspaceId, collectionId: e.collectionId, itemId: e.itemId, holder: null });
    }
  }

  /** Current locks in a workspace (for a client that just subscribed). */
  inWorkspace(workspaceId: string): LockInfo[] {
    const out: LockInfo[] = [];
    for (const k of [...this.entries.keys()]) {
      const e = this.live(k);
      if (e && e.workspaceId === workspaceId) out.push({ workspaceId: e.workspaceId, collectionId: e.collectionId, itemId: e.itemId, holder: e.holder, expiresAt: e.expiresAt });
    }
    return out;
  }

  /** The first of these items someone other than `userId` has locked. */
  heldByOthers(workspaceId: string, collectionId: string, itemIds: Iterable<string>, userId: string): (LockInfo & { itemId: string }) | undefined {
    for (const id of itemIds) {
      const e = this.live(key(workspaceId, collectionId, id));
      if (e && e.holder.userId !== userId) return { workspaceId, collectionId, itemId: id, holder: e.holder, expiresAt: e.expiresAt };
    }
    return undefined;
  }
}
