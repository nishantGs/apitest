import { request } from 'undici';
import type { Collection, SharedRun, TeamRun } from '../types.js';
import { collectionToItems, writeItemsToFolder, type SyncItem } from './items.js';

/*
 * Client for the self-hosted sync server (apps/server). Used by the desktop
 * app's main process (M11) and by tests. Node-only, like the rest of core.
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
  /** The account's own "My Workspace": only its owner, never shared. */
  personal?: boolean;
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

/** An invitation as seen before accepting it. */
export interface InvitationInfo {
  workspace: { id: string; name: string };
  email: string;
  role: WorkspaceRole;
  invitedBy: string | null;
  expiresAt: string;
}

export interface SignInOptions {
  password: boolean;
  signup: 'invite' | 'open';
  oidc: { id: string; name: string }[];
  /** The server emails invitations (else the owner sends the link). */
  email?: boolean;
}

/**
 * What inviting someone did. `added`: they have an account with a proven email
 * and are a member now. Otherwise an invitation was made (`url`/`token` to send
 * by hand when it wasn't emailed).
 */
export type InviteResult = { emailed: boolean; emailError?: string } & (
  | { added: true; member: WorkspaceMember }
  | { added: false; invitation: Invitation; token: string; url: string }
);

export interface RemoteCollectionSummary {
  id: string;
  name: string;
  /** Goes up by one with every change to the collection. */
  version: number;
  items: number;
  updatedAt: string;
  updatedBy?: string;
}

/** What an item change did: the collection afterwards and the items written or deleted (empty: nothing changed). */
export interface ItemChangeResult {
  collection: RemoteCollectionSummary;
  changed: { id: string; kind: SyncItem['kind']; deleted?: true }[];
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

  /** What the server offers for sign-in: passwords, signup mode, OIDC providers (Google, Microsoft, ...). */
  providers(): Promise<SignInOptions> {
    return this.call('GET', '/auth/providers');
  }

  health(): Promise<{ ok: boolean; version: string; database: string }> {
    return this.call('GET', '/health');
  }

  /**
   * Starts a browser sign-in with a provider for an app: `url` is opened in
   * the browser; `pollToken` stays in the app and is passed to
   * pollProviderSignIn. No listener on this machine is needed.
   */
  startProviderSignIn(provider: string): Promise<{ url: string; pollToken: string; expiresAt: string }> {
    return this.call('POST', `/auth/oidc/${enc(provider)}/app-start`);
  }

  /** Undefined while the person is still in the browser; their user (and a session) once they are done. */
  async pollProviderSignIn(pollToken: string): Promise<SyncUser | undefined> {
    const res = await this.call<{ status: 'pending' } | { status: 'done'; user: SyncUser; token: string }>('POST', '/auth/oidc/poll', { pollToken });
    if (res.status !== 'done') return undefined;
    this.token = res.token;
    return res.user;
  }

  /**
   * The whole browser sign-in: starts it, hands the URL to `openUrl` (the
   * system browser), then polls until it finishes, fails, times out or is
   * aborted.
   */
  async signInWithProvider(
    provider: string,
    openUrl: (url: string) => void | Promise<void>,
    opts: { intervalMs?: number; signal?: AbortSignal } = {},
  ): Promise<SyncUser> {
    const { url, pollToken, expiresAt } = await this.startProviderSignIn(provider);
    await openUrl(url);
    const interval = opts.intervalMs ?? 1500;
    const deadline = new Date(expiresAt).getTime();
    while (Date.now() < deadline) {
      await sleep(interval, opts.signal);
      const user = await this.pollProviderSignIn(pollToken);
      if (user) return user;
    }
    throw new SyncError(410, 'The sign-in took too long. Start again.', 'sign_in_expired');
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

  /** Owners: deletes the workspace with its collections (not "My Workspace"). */
  deleteWorkspace(id: string): Promise<void> {
    return this.call('DELETE', `/workspaces/${enc(id)}`);
  }

  /** Invites an email address: adds a known account at once, else makes an invitation (emailed when the server can). */
  invite(workspaceId: string, email: string, role: WorkspaceRole = 'editor'): Promise<InviteResult> {
    return this.call('POST', `/workspaces/${enc(workspaceId)}/invitations`, { email, role });
  }

  /** Accepts an invitation: its token, or the whole link (https://…/invite/<token>). */
  acceptInvitation(tokenOrLink: string): Promise<WorkspaceSummary> {
    return this.call('POST', `/invitations/${enc(invitationToken(tokenOrLink))}/accept`);
  }

  /** What an invitation is for (no sign-in needed). Takes the token or the link. */
  getInvitation(tokenOrLink: string): Promise<InvitationInfo> {
    return this.call('GET', `/invitations/${enc(invitationToken(tokenOrLink))}`);
  }

  listInvitations(workspaceId: string): Promise<Invitation[]> {
    return this.call('GET', `/workspaces/${enc(workspaceId)}/invitations`);
  }

  withdrawInvitation(workspaceId: string, invitationId: string): Promise<void> {
    return this.call('DELETE', `/workspaces/${enc(workspaceId)}/invitations/${enc(invitationId)}`);
  }

  setMemberRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<WorkspaceMember[]> {
    return this.call('PATCH', `/workspaces/${enc(workspaceId)}/members/${enc(userId)}`, { role });
  }

  /** Removes a member (owners), or leaves the workspace (your own id). */
  removeMember(workspaceId: string, userId: string): Promise<void> {
    return this.call('DELETE', `/workspaces/${enc(workspaceId)}/members/${enc(userId)}`);
  }

  // ----- collections -----

  listCollections(workspaceId: string): Promise<RemoteCollectionSummary[]> {
    return this.call('GET', `/workspaces/${enc(workspaceId)}/collections`);
  }

  /** Replaces a collection on the server with these items (creates it if new). */
  putItems(workspaceId: string, collectionId: string, items: SyncItem[]): Promise<RemoteCollectionSummary> {
    return this.call('PUT', `/workspaces/${enc(workspaceId)}/collections/${enc(collectionId)}`, { items });
  }

  /**
   * Item-level change (M11b): `put` replaces or adds items by id, `delete`
   * removes items with everything inside them. Last writer wins per item; the
   * server checks the whole collection stays valid.
   */
  changeItems(workspaceId: string, collectionId: string, change: { put?: SyncItem[]; delete?: string[] }): Promise<ItemChangeResult> {
    return this.call('PATCH', `/workspaces/${enc(workspaceId)}/collections/${enc(collectionId)}/items`, change);
  }

  putItem(workspaceId: string, collectionId: string, item: SyncItem): Promise<ItemChangeResult> {
    return this.call('PUT', `/workspaces/${enc(workspaceId)}/collections/${enc(collectionId)}/items/${enc(item.id)}`, { item });
  }

  deleteItem(workspaceId: string, collectionId: string, itemId: string): Promise<ItemChangeResult> {
    return this.call('DELETE', `/workspaces/${enc(workspaceId)}/collections/${enc(collectionId)}/items/${enc(itemId)}`);
  }

  /** Items changed after `since` (a collection version), deletions included (`deleted: true`). */
  changesSince(workspaceId: string, collectionId: string, since: number): Promise<{ collection: RemoteCollectionSummary; items: (RemoteItem & { deleted?: boolean })[] }> {
    return this.call('GET', `/workspaces/${enc(workspaceId)}/collections/${enc(collectionId)}/changes?since=${since}`);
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

  // ----- team runs (M12) -----

  /** Shares a run summary (see toSharedRun) with the workspace. Any member may. */
  addRun(workspaceId: string, collectionId: string, run: SharedRun): Promise<TeamRun> {
    return this.call('POST', `/workspaces/${enc(workspaceId)}/collections/${enc(collectionId)}/runs`, { run });
  }

  /** The collection's shared runs, newest first. The list leaves out each run's results; getRun has them. */
  listRuns(workspaceId: string, collectionId: string, limit = 50): Promise<TeamRun[]> {
    return this.call('GET', `/workspaces/${enc(workspaceId)}/collections/${enc(collectionId)}/runs?limit=${limit}`);
  }

  getRun(workspaceId: string, collectionId: string, runId: string): Promise<TeamRun> {
    return this.call('GET', `/workspaces/${enc(workspaceId)}/collections/${enc(collectionId)}/runs/${enc(runId)}`);
  }
}

const enc = encodeURIComponent;

const NETWORK_CODES = /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_(CONNECT_TIMEOUT|SOCKET|CLOSED|HEADERS_TIMEOUT|BODY_TIMEOUT))$/;

/**
 * True when the server could not be reached (as opposed to answering with an
 * error). Looks at error codes too: a refused connection to a host with several
 * addresses (localhost: ::1 and 127.0.0.1) is an AggregateError with an empty
 * message, its code on the error and on each of `errors`.
 */
export function isNetworkError(err: unknown): boolean {
  if (err instanceof SyncError) return false;
  const e = err as { code?: unknown; message?: unknown; errors?: unknown; cause?: unknown };
  if (typeof e?.code === 'string' && NETWORK_CODES.test(e.code)) return true;
  if (Array.isArray(e?.errors) && e.errors.some(isNetworkError)) return true;
  if (e?.cause && e.cause !== err && isNetworkError(e.cause)) return true;
  return /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|fetch failed|socket hang up/i.test(String(e?.message ?? ''));
}

/** The token in an invitation link (…/invite/<token>), or the text itself if it is a bare token. */
export function invitationToken(tokenOrLink: string): string {
  const s = tokenOrLink.trim();
  const m = /\/invite\/([A-Za-z0-9_-]+)\/?(?:[?#].*)?$/.exec(s);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]+$/.test(s)) return s;
  throw new SyncError(400, 'That is not an invitation link. It looks like https://<server>/invite/<code>.', 'bad_invitation_link');
}

/** The server a link points at (https://host[:port][/prefix]), for an invitation link pasted before signing in. */
export function serverFromInvitationLink(link: string): string | undefined {
  const m = /^(https?:\/\/.+?)\/invite\/[A-Za-z0-9_-]+\/?(?:[?#].*)?$/.exec(link.trim());
  return m?.[1];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new SyncError(499, 'Sign-in cancelled', 'cancelled'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new SyncError(499, 'Sign-in cancelled', 'cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
