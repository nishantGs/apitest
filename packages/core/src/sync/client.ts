import { request } from 'undici';
import type { Collection } from '../types.js';
import { collectionToItems, writeItemsToFolder, type SyncItem } from './items.js';

/*
 * Client for the self-hosted sync server (apps/server). Used by tests now
 * and by the desktop app's RemoteStore later (M11). Node-only, like the rest
 * of core: in the app it runs in the main process.
 */

export type WorkspaceRole = 'owner' | 'editor' | 'viewer';

export interface SyncUser {
  id: string;
  email: string;
  name: string;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  role: WorkspaceRole;
  createdAt: string;
}

export interface WorkspaceMember {
  userId: string;
  email: string;
  name: string;
  role: WorkspaceRole;
}

export interface Invitation {
  id: string;
  email: string;
  role: WorkspaceRole;
  expiresAt: string;
  acceptedAt?: string | null;
}

export interface RemoteCollectionSummary {
  id: string;
  name: string;
  /** Goes up by one with every change to the collection. */
  version: number;
  items: number;
  updatedAt: string;
  updatedBy?: string;
}

/** A stored item, with its server-side bookkeeping. */
export type RemoteItem = SyncItem & { version: number; updatedAt: string; updatedBy?: string };

export class SyncError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export class SyncClient {
  readonly baseUrl: string;

  constructor(
    baseUrl: string,
    public token?: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async call<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', p: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const res = await request(`${this.baseUrl}/api${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      headersTimeout: 60_000,
      bodyTimeout: 300_000,
    });
    const text = await res.body.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (res.statusCode >= 400) {
      const err = (data ?? {}) as { message?: string; code?: string };
      throw new SyncError(res.statusCode, err.message ?? (text || `HTTP ${res.statusCode}`), err.code);
    }
    return data as T;
  }

  // ----- sign-in -----

  async register(input: { email: string; password: string; name?: string; inviteToken?: string }): Promise<SyncUser> {
    const res = await this.call<{ user: SyncUser; token: string }>('POST', '/auth/register', input);
    this.token = res.token;
    return res.user;
  }

  async login(email: string, password: string): Promise<SyncUser> {
    const res = await this.call<{ user: SyncUser; token: string }>('POST', '/auth/login', { email, password });
    this.token = res.token;
    return res.user;
  }

  /** Finishes an OIDC sign-in: the one-time code the server put on the return URL. */
  async exchangeOidcCode(code: string): Promise<SyncUser> {
    const res = await this.call<{ user: SyncUser; token: string }>('POST', '/auth/oidc/exchange', { code });
    this.token = res.token;
    return res.user;
  }

  async logout(): Promise<void> {
    await this.call('POST', '/auth/logout');
    this.token = undefined;
  }

  me(): Promise<{ user: SyncUser; workspaces: WorkspaceSummary[] }> {
    return this.call('GET', '/me');
  }

  // ----- workspaces and members -----

  createWorkspace(name: string): Promise<WorkspaceSummary> {
    return this.call('POST', '/workspaces', { name });
  }

  listWorkspaces(): Promise<WorkspaceSummary[]> {
    return this.call('GET', '/workspaces');
  }

  getWorkspace(id: string): Promise<{ workspace: WorkspaceSummary; members: WorkspaceMember[]; collections: RemoteCollectionSummary[] }> {
    return this.call('GET', `/workspaces/${enc(id)}`);
  }

  /** Invites an email address. The token is shown once: send it (or the link) to the person. */
  invite(workspaceId: string, email: string, role: WorkspaceRole = 'editor'): Promise<{ invitation: Invitation; token: string; url: string }> {
    return this.call('POST', `/workspaces/${enc(workspaceId)}/invitations`, { email, role });
  }

  acceptInvitation(token: string): Promise<WorkspaceSummary> {
    return this.call('POST', `/invitations/${enc(token)}/accept`);
  }

  // ----- collections -----

  listCollections(workspaceId: string): Promise<RemoteCollectionSummary[]> {
    return this.call('GET', `/workspaces/${enc(workspaceId)}/collections`);
  }

  /** Replaces a collection on the server with these items (creates it if new). */
  putItems(workspaceId: string, collectionId: string, items: SyncItem[]): Promise<RemoteCollectionSummary> {
    return this.call('PUT', `/workspaces/${enc(workspaceId)}/collections/${enc(collectionId)}`, { items });
  }

  getItems(workspaceId: string, collectionId: string): Promise<{ collection: RemoteCollectionSummary; items: RemoteItem[] }> {
    return this.call('GET', `/workspaces/${enc(workspaceId)}/collections/${enc(collectionId)}`);
  }

  /** Uploads a collection from disk. Local values and secrets stay on this machine. */
  async uploadCollection(workspaceId: string, collection: Collection): Promise<RemoteCollectionSummary> {
    return this.putItems(workspaceId, collection.id, await collectionToItems(collection));
  }

  /** Downloads a collection into a new (or empty) folder, with the same ids. */
  async downloadCollection(workspaceId: string, collectionId: string, dir: string): Promise<{ root: string; collection: Collection; warnings: string[] }> {
    const { items } = await this.getItems(workspaceId, collectionId);
    return writeItemsToFolder(dir, items);
  }

  deleteCollection(workspaceId: string, collectionId: string): Promise<void> {
    return this.call('DELETE', `/workspaces/${enc(workspaceId)}/collections/${enc(collectionId)}`);
  }
}

const enc = encodeURIComponent;
