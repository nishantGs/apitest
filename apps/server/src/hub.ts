import type { WebSocket } from 'ws';

/*
 * Live updates over WebSocket. A client connects to /api/ws with its token,
 * subscribes to workspaces it is a member of, and receives an event whenever
 * something in them changes. One server process; for several processes this
 * would go through Postgres LISTEN/NOTIFY (not needed for a team server yet).
 */

export type HubEvent =
  | {
      type: 'collection.changed';
      workspaceId: string;
      collectionId: string;
      name: string;
      version: number;
      by: { id: string; name: string };
      /** The items this change wrote or deleted. */
      items: { id: string; kind: string; deleted?: true }[];
    }
  | { type: 'collection.deleted'; workspaceId: string; collectionId: string; by: { id: string; name: string } }
  | { type: 'members.changed'; workspaceId: string }
  /** An edit lock was taken (holder) or released / expired (holder null). */
  | { type: 'lock.changed'; workspaceId: string; collectionId: string; itemId: string; holder: { userId: string; name: string } | null }
  /** Who views what in a collection changed (M12): everyone viewing it now. */
  | { type: 'presence.changed'; workspaceId: string; collectionId: string; viewers: { userId: string; name: string; itemId: string | null }[] }
  /** Someone shared a run (M12); the run without its results. */
  | { type: 'run.added'; workspaceId: string; collectionId: string; run: { id: string; by: { id: string; name: string }; createdAt: string; run: unknown } }
  | { type: 'workspace.changed'; workspaceId: string; name: string }
  | { type: 'workspace.removed'; workspaceId: string; reason: string };

interface Client {
  socket: WebSocket;
  userId: string;
  workspaces: Set<string>;
}

export class Hub {
  private clients = new Set<Client>();

  add(socket: WebSocket, userId: string): Client {
    const c: Client = { socket, userId, workspaces: new Set() };
    this.clients.add(c);
    socket.on('close', () => this.clients.delete(c));
    return c;
  }

  subscribe(c: Client, workspaceId: string): void {
    c.workspaces.add(workspaceId);
  }

  unsubscribe(c: Client, workspaceId: string): void {
    c.workspaces.delete(workspaceId);
  }

  publish(event: HubEvent): void {
    const text = JSON.stringify(event);
    for (const c of this.clients) {
      if (c.workspaces.has(event.workspaceId) && c.socket.readyState === c.socket.OPEN) c.socket.send(text);
    }
  }

  /** Someone left or was removed (or the workspace was deleted): stop their updates and tell them. */
  drop(workspaceId: string, reason: string, userId?: string): void {
    const text = JSON.stringify({ type: 'workspace.removed', workspaceId, reason } satisfies HubEvent);
    for (const c of this.clients) {
      if (!c.workspaces.has(workspaceId) || (userId && c.userId !== userId)) continue;
      c.workspaces.delete(workspaceId);
      if (c.socket.readyState === c.socket.OPEN) c.socket.send(text);
    }
  }

  /** Signed out everywhere / account deleted. */
  closeUser(userId: string): void {
    for (const c of this.clients) if (c.userId === userId) c.socket.close(4001, 'Signed out');
  }

  get size(): number {
    return this.clients.size;
  }
}
