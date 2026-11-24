/*
 * Presence (M12): who has which collection and request open. In memory, like
 * the edit locks (one server process). One view per WebSocket connection: an
 * app shows one request at a time. A view goes when its connection closes,
 * unsubscribes from the workspace, or its user leaves the workspace.
 */

export interface Viewer {
  userId: string;
  name: string;
  /** The request (or other item) shown; null: the collection is open, no request. */
  itemId: string | null;
}

interface View extends Viewer {
  workspaceId: string;
  collectionId: string;
}

/** A collection whose viewers changed, to announce. */
export interface PresenceChange {
  workspaceId: string;
  collectionId: string;
  viewers: Viewer[];
}

export class Presence {
  private views = new Map<object, View>();

  /** Sets (or with `view` null clears) what a connection shows. Returns the collections whose viewers changed. */
  set(conn: object, user: { userId: string; name: string }, view: { workspaceId: string; collectionId: string; itemId: string | null } | null): PresenceChange[] {
    const before = this.views.get(conn);
    if (view) {
      if (before && before.workspaceId === view.workspaceId && before.collectionId === view.collectionId && before.itemId === view.itemId) return [];
      this.views.set(conn, { ...user, ...view });
    } else {
      if (!before) return [];
      this.views.delete(conn);
    }
    const touched = new Map<string, { workspaceId: string; collectionId: string }>();
    for (const v of [before, view]) if (v) touched.set(`${v.workspaceId}/${v.collectionId}`, { workspaceId: v.workspaceId, collectionId: v.collectionId });
    return [...touched.values()].map((c) => ({ ...c, viewers: this.inCollection(c.workspaceId, c.collectionId) }));
  }

  /** The connection closed or left the workspace (`workspaceId`: only a view there). */
  clear(conn: object, workspaceId?: string): PresenceChange[] {
    const v = this.views.get(conn);
    if (!v || (workspaceId && v.workspaceId !== workspaceId)) return [];
    return this.set(conn, v, null);
  }

  /** Someone left or was removed from a workspace: all their views there go. */
  clearUser(workspaceId: string, userId: string): PresenceChange[] {
    const out: PresenceChange[] = [];
    for (const [conn, v] of [...this.views]) if (v.workspaceId === workspaceId && v.userId === userId) out.push(...this.set(conn, v, null));
    return out;
  }

  inCollection(workspaceId: string, collectionId: string): Viewer[] {
    return [...this.views.values()]
      .filter((v) => v.workspaceId === workspaceId && v.collectionId === collectionId)
      .map(({ userId, name, itemId }) => ({ userId, name, itemId }));
  }

  /** Everyone viewing something in a workspace, by collection (sent when subscribing). */
  inWorkspace(workspaceId: string): PresenceChange[] {
    const ids = new Set([...this.views.values()].filter((v) => v.workspaceId === workspaceId).map((v) => v.collectionId));
    return [...ids].map((collectionId) => ({ workspaceId, collectionId, viewers: this.inCollection(workspaceId, collectionId) }));
  }
}
