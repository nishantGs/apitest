import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  SyncError,
  applyItemsToFolder,
  changedPaths,
  collectionToItems,
  hashFiles,
  itemHashes,
  itemsToBundle,
  loadCollection,
  sharedFiles,
  readSyncLink,
  removeSyncLink,
  slugify,
  writeItemsToFolder,
  writeSyncLink,
  type SyncClient,
  type SyncLink,
  type SharedRun,
  type TeamRun,
} from '@apitest/core';
import type { InviteOutcome, PullResult, SharedWorkspace, SyncStatus, UploadResult, WorkspaceDetail, WorkspaceInfo, WorkspaceRoleName } from '../shared/ipc.js';
import { accountClient } from './account.js';
import { getSettings, updateSettings } from './store.js';

/*
 * Workspaces on the sync server (M11a), for the main process:
 * list/create/join workspaces, members and invitations, and moving a
 * collection between a local folder and a workspace.
 *
 *   upload   folder → workspace (the whole collection; refused when someone
 *            else uploaded since this folder last synced, unless forced)
 *   open     workspace → a new local folder (download), linked through
 *            .apitest/sync.json so later uploads go to the same place
 *
 * Secrets and local values never leave the machine (core sync/items.ts).
 */

const ROLES: WorkspaceRoleName[] = ['owner', 'editor', 'viewer'];

/** Server errors as sentences for the UI. */
function friendly(err: unknown): Error {
  if (err instanceof SyncError) {
    if (err.status === 401) return new Error('Your session has ended. Sign in again (Account).');
    return new Error(err.message);
  }
  const msg = String((err as Error)?.message ?? err);
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|connect/i.test(msg)) return new Error('Could not reach the sync server. Check your network.');
  return err instanceof Error ? err : new Error(msg);
}

async function withClient<T>(fn: (c: SyncClient, server: string) => Promise<T>): Promise<T> {
  const { client, server } = await accountClient();
  try {
    return await fn(client, server);
  } catch (err) {
    throw friendly(err);
  }
}

export const listWorkspaces = (): Promise<WorkspaceInfo[]> => withClient((c) => c.listWorkspaces());

export function createWorkspace(name: string): Promise<WorkspaceInfo> {
  return withClient((c) => c.createWorkspace(String(name ?? '').trim()));
}

export function getWorkspace(id: string): Promise<WorkspaceDetail> {
  return withClient(async (c) => {
    const { workspace, members, collections } = await c.getWorkspace(id);
    const invitations = workspace.role === 'owner' ? (await c.listInvitations(id)).filter((i) => !i.acceptedAt && new Date(i.expiresAt).getTime() > Date.now()) : [];
    return { workspace, members, collections, invitations };
  });
}

/** Invites someone: a proven account is added at once, else an invitation is made (emailed when the server can). */
export function invite(workspaceId: string, email: string, role: WorkspaceRoleName): Promise<InviteOutcome> {
  if (!ROLES.includes(role)) throw new Error('Pick a role: owner, editor or viewer');
  return withClient(async (c) => {
    const res = await c.invite(workspaceId, String(email ?? '').trim(), role);
    return res.added
      ? { email: res.member.email, added: true, emailed: res.emailed, emailError: res.emailError }
      : { email: res.invitation.email, added: false, emailed: res.emailed, emailError: res.emailError, url: res.url };
  });
}

export const withdrawInvitation = (workspaceId: string, invitationId: string) => withClient((c) => c.withdrawInvitation(workspaceId, invitationId));

export function setMemberRole(workspaceId: string, userId: string, role: WorkspaceRoleName) {
  if (!ROLES.includes(role)) throw new Error('Pick a role: owner, editor or viewer');
  return withClient(async (c) => void (await c.setMemberRole(workspaceId, userId, role)));
}

export const removeMember = (workspaceId: string, userId: string) => withClient((c) => c.removeMember(workspaceId, userId));

/** Accepts an invitation link (or its code) for the signed-in account. */
export const joinWorkspace = (link: string): Promise<WorkspaceInfo> => withClient((c) => c.acceptInvitation(String(link ?? '')));

/** Where a local collection stands with its workspace: linked or not, and whether the server has newer changes. */
export async function syncStatus(root: string): Promise<SyncStatus> {
  const link = await readSyncLink(root);
  if (!link) return { linked: false };
  const base: SyncStatus = { linked: true, server: link.server, workspaceId: link.workspaceId, workspaceName: link.workspaceName, version: link.version, syncedAt: link.syncedAt };
  let account: Awaited<ReturnType<typeof accountClient>>;
  try {
    account = await accountClient();
  } catch {
    return { ...base, problem: 'Sign in to sync this collection.' };
  }
  if (account.server !== link.server) return { ...base, problem: `Linked to ${link.server}; you are signed in to ${account.server}.` };
  try {
    const { workspace, collections } = await account.client.getWorkspace(link.workspaceId);
    const remote = collections.find((c) => c.id === link.collectionId);
    return {
      ...base,
      workspaceName: workspace.name,
      role: workspace.role,
      remoteVersion: remote?.version,
      remoteUpdatedBy: remote?.updatedBy,
      ...(remote ? {} : { problem: 'This collection is no longer in the workspace.' }),
    };
  } catch (err) {
    return { ...base, problem: friendly(err).message };
  }
}

/**
 * Uploads the saved collection at `root` to a workspace (replacing what is
 * there). Refused when the server has a newer version than this folder last
 * synced (someone else uploaded), unless `force`.
 */
export async function uploadCollection(root: string, workspaceId: string, opts: { force?: boolean } = {}): Promise<UploadResult> {
  const link = await readSyncLink(root);
  return withClient(async (c, server) => {
    if (link && (link.server !== server || link.workspaceId !== workspaceId)) {
      throw new Error(`This folder is linked to ${link.workspaceName ?? 'another workspace'}${link.server !== server ? ` on ${link.server}` : ''}. Open the shared copy from that workspace instead.`);
    }
    const collection = await loadCollection(root);
    const { workspace, collections } = await c.getWorkspace(workspaceId);
    if (workspace.role === 'viewer') throw new Error(`You are a viewer in ${workspace.name}: viewers can't upload.`);
    const remote = collections.find((x) => x.id === collection.id);
    if (remote && !opts.force && remote.version > (link?.version ?? 0)) {
      const who = remote.updatedBy ? `${remote.updatedBy} uploaded` : 'Someone uploaded';
      return {
        ok: false,
        reason: 'remote_newer',
        message: `${who} a newer version of "${remote.name}" (version ${remote.version}). Uploading now replaces their changes with yours.`,
      };
    }
    const items = await collectionToItems(collection);
    const summary = await c.putItems(workspaceId, collection.id, items);
    const next: SyncLink = {
      server,
      workspaceId,
      workspaceName: workspace.name,
      collectionId: collection.id,
      version: summary.version,
      syncedAt: new Date().toISOString(),
      files: hashFiles(itemsToBundle(items).files),
      items: itemHashes(items),
    };
    await writeSyncLink(root, next);
    return {
      ok: true,
      status: { linked: true, server, workspaceId, workspaceName: workspace.name, role: workspace.role, version: summary.version, remoteVersion: summary.version, syncedAt: next.syncedAt },
    };
  });
}

/** Downloads a workspace collection into a new folder inside `parentDir` and links it. Returns the folder. */
export async function openCollection(workspaceId: string, collectionId: string, parentDir: string): Promise<string> {
  return withClient(async (c, server) => {
    const { workspace } = await c.getWorkspace(workspaceId);
    const { collection, items } = await c.getItems(workspaceId, collectionId);
    const base = slugify(collection.name) || 'collection';
    let dir = path.join(parentDir, base);
    for (let i = 2; existsSync(dir); i++) dir = path.join(parentDir, `${base}-${i}`);
    const { root } = await writeItemsToFolder(dir, items);
    await writeSyncLink(root, {
      server,
      workspaceId,
      workspaceName: workspace.name,
      collectionId,
      version: collection.version,
      syncedAt: new Date().toISOString(),
      files: hashFiles(itemsToBundle(items).files),
      items: itemHashes(items),
    });
    return root;
  });
}

/**
 * Reload: brings the workspace's current version into the linked folder.
 * Refused (as data) when files were changed here since the last sync, unless
 * `force`; the list says which. Removed files go through `remove` (the
 * Recycle Bin in the app). .apitest/ is never touched.
 */
export async function pullCollection(root: string, opts: { force?: boolean; remove?: (fullPath: string) => Promise<void> } = {}): Promise<PullResult> {
  const link = await readSyncLink(root);
  if (!link) throw new Error('This collection is not shared in a workspace.');
  return withClient(async (c, server) => {
    if (server !== link.server) throw new Error(`This collection is shared on ${link.server}; you are signed in to ${server}.`);
    if (!opts.force && link.files) {
      const local = changedPaths(link.files, hashFiles(await sharedFiles(root)));
      if (local.length) {
        return {
          ok: false,
          reason: 'local_changes',
          files: local,
          message: `You changed ${local.length === 1 ? '1 file' : `${local.length} files`} here since the last sync. Reloading replaces ${local.length === 1 ? 'it' : 'them'} with the workspace's version.`,
        };
      }
    }
    const [{ workspace }, { collection, items }] = await Promise.all([c.getWorkspace(link.workspaceId), c.getItems(link.workspaceId, link.collectionId)]);
    const res = await applyItemsToFolder(root, items, { remove: opts.remove });
    const syncedAt = new Date().toISOString();
    await writeSyncLink(root, { ...link, workspaceName: workspace.name, version: collection.version, syncedAt, files: res.hashes, items: itemHashes(items) });
    return {
      ok: true,
      written: res.written,
      removed: res.removed,
      status: {
        linked: true,
        server,
        workspaceId: link.workspaceId,
        workspaceName: workspace.name,
        role: workspace.role,
        version: collection.version,
        remoteVersion: collection.version,
        remoteUpdatedBy: collection.updatedBy,
        syncedAt,
      },
    };
  });
}

// ---------- M11c: the Shared list, one-click open, moving between workspaces ----------

const sharedKey = (server: string, workspaceId: string, collectionId: string) => `${server} ${workspaceId} ${collectionId}`;

/** Remembers where a linked folder lives, so the Shared list opens it instead of downloading again. */
export async function rememberShared(root: string): Promise<void> {
  const link = await readSyncLink(root).catch(() => undefined);
  if (!link) return;
  const s = await getSettings();
  const key = sharedKey(link.server, link.workspaceId, link.collectionId);
  if (s.sharedFolders?.[key] === root) return;
  await updateSettings({ sharedFolders: { ...s.sharedFolders, [key]: root } });
}

/** The folder a shared collection was opened into here, if it is still there and still linked to it. */
async function localRootFor(server: string, workspaceId: string, collectionId: string): Promise<string | undefined> {
  const root = (await getSettings()).sharedFolders?.[sharedKey(server, workspaceId, collectionId)];
  if (!root || !existsSync(path.join(root, 'collection.yaml'))) return undefined;
  const link = await readSyncLink(root).catch(() => undefined);
  return link && link.server === server && link.workspaceId === workspaceId && link.collectionId === collectionId ? root : undefined;
}

/** Your workspaces (My Workspace first) with their collections, and where each one is on this computer. */
export function listShared(): Promise<SharedWorkspace[]> {
  return withClient(async (c, server) => {
    const list = await c.listWorkspaces();
    return Promise.all(
      list.map(async (w) => {
        const d = await c.getWorkspace(w.id);
        const collections = await Promise.all(
          d.collections.map(async (col) => ({
            id: col.id,
            name: col.name,
            updatedAt: col.updatedAt,
            ...(col.updatedBy ? { updatedBy: col.updatedBy } : {}),
            localRoot: await localRootFor(server, w.id, col.id),
          })),
        );
        return { ...w, members: d.members.length, collections };
      }),
    );
  });
}

/**
 * Opens a shared collection with one click: the folder it was opened into
 * before, or (the first time) a new folder in <documents>/apitest/<workspace>/.
 */
export async function openShared(workspaceId: string, collectionId: string, documentsDir: string): Promise<string> {
  const { server } = await accountClient();
  const known = await localRootFor(server, workspaceId, collectionId);
  if (known) return known;
  const { workspace } = await withClient((c) => c.getWorkspace(workspaceId));
  const parent = path.join(documentsDir, 'apitest', slugify(workspace.name) || 'workspace');
  await mkdir(parent, { recursive: true });
  const root = await openCollection(workspaceId, collectionId, parent);
  await rememberShared(root);
  return root;
}

/**
 * Moves a linked collection to another workspace (out of My Workspace into a
 * team one): uploads the saved files there with the same ids, relinks the
 * folder, then removes it from the old workspace. Run it while no sync pass
 * is running (SyncEngine.exclusive).
 */
export async function moveCollection(root: string, toWorkspaceId: string): Promise<SyncStatus> {
  const link = await readSyncLink(root);
  if (!link) throw new Error('This collection is not shared yet. Use Share to put it in a workspace.');
  return withClient(async (c, server) => {
    if (link.server !== server) throw new Error(`This collection is shared on ${link.server}; you are signed in to ${server}.`);
    if (link.workspaceId === toWorkspaceId) throw new Error(`It is in ${link.workspaceName ?? 'that workspace'} already.`);
    const { workspace, collections } = await c.getWorkspace(toWorkspaceId);
    if (workspace.role === 'viewer') throw new Error(`You are a viewer in ${workspace.name}: viewers can't add collections.`);
    if (collections.some((x) => x.id === link.collectionId)) throw new Error(`${workspace.name} has this collection already. Open it from the Shared list.`);
    const collection = await loadCollection(root);
    const items = await collectionToItems(collection);
    const summary = await c.putItems(toWorkspaceId, collection.id, items);
    const syncedAt = new Date().toISOString();
    await writeSyncLink(root, {
      server,
      workspaceId: toWorkspaceId,
      workspaceName: workspace.name,
      collectionId: collection.id,
      version: summary.version,
      syncedAt,
      files: hashFiles(itemsToBundle(items).files),
      items: itemHashes(items),
    });
    await rememberShared(root);
    // The old copy goes; if that isn't allowed (a viewer there), it simply stays.
    await c.deleteCollection(link.workspaceId, link.collectionId).catch(() => undefined);
    return { linked: true, server, workspaceId: toWorkspaceId, workspaceName: workspace.name, role: workspace.role, version: summary.version, remoteVersion: summary.version, syncedAt };
  });
}

// ---------- M12: team runs and stop sharing ----------

/** The linked workspace collection of a folder, and a client signed in to its server. */
async function linked(root: string) {
  const link = await readSyncLink(root);
  if (!link) throw new Error('This collection is not shared in a workspace.');
  const account = await accountClient();
  if (account.server !== link.server) throw new Error(`This collection is shared on ${link.server}; you are signed in to ${account.server}.`);
  return { link, client: account.client };
}

export async function listTeamRuns(root: string): Promise<TeamRun[]> {
  const { link, client } = await linked(root);
  try {
    return await client.listRuns(link.workspaceId, link.collectionId, 30);
  } catch (err) {
    throw friendly(err);
  }
}

export async function getTeamRun(root: string, runId: string): Promise<TeamRun> {
  const { link, client } = await linked(root);
  try {
    return await client.getRun(link.workspaceId, link.collectionId, runId);
  } catch (err) {
    throw friendly(err);
  }
}

/** Shares a finished run (already masked) with the folder's workspace. Undefined when the folder isn't shared. */
export async function shareRun(root: string, run: SharedRun): Promise<{ workspaceName?: string } | undefined> {
  const link = await readSyncLink(root);
  if (!link) return undefined;
  const { client } = await linked(root);
  try {
    await client.addRun(link.workspaceId, link.collectionId, run);
  } catch (err) {
    throw friendly(err);
  }
  return { workspaceName: link.workspaceName };
}

/**
 * Stop sharing (M12): the folder becomes a plain collection again (its link
 * goes; the files and their ids stay). With `remove`, the collection is also
 * deleted from the workspace (editors and owners), for everyone.
 */
export async function unlinkCollection(root: string, remove: boolean): Promise<void> {
  const link = await readSyncLink(root);
  if (!link) return;
  if (remove) {
    const { client } = await linked(root);
    try {
      await client.deleteCollection(link.workspaceId, link.collectionId);
    } catch (err) {
      // Already gone is fine; anything else (a viewer) stops here, before unlinking.
      if (!(err instanceof SyncError && err.status === 404)) throw friendly(err);
    }
  }
  await removeSyncLink(root);
  const s = await getSettings();
  const key = sharedKey(link.server, link.workspaceId, link.collectionId);
  if (s.sharedFolders?.[key]) {
    const { [key]: _gone, ...rest } = s.sharedFolders;
    await updateSettings({ sharedFolders: rest });
  }
}
