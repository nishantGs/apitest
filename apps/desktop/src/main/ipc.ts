import { existsSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import {
  addEnvironments,
  buildScope,
  countItems,
  bundleFileName,
  exportBundle,
  summarizeBundle,
  writeBundle,
  type BundleOptions,
  effectiveValues,
  maskSecrets,
  parseVariables,
  type Variable,
  createCollection,
  FileStore,
  findEnvironment,
  inheritedAuthFor,
  isId,
  responseFileName,
  uuidv7,
  type SavedExample,
  normalizeRequest,
  parseCurl,
  parseImport,
  loadDataFile,
  normalizeRetries,
  toHtmlReport,
  runCollection,
  runRequest,
  secretValues,
  slugify,
  toCurl,
  toSharedRun,
  gitStatus,
  checkShared,
  toJsonReport,
  toJUnit,
  writeImportedCollection,
  updateImportedCollection,
  writeSampleCollection,
  type ImportedItem,
  type Collection,
  type CollectionItem,
  type EnvironmentInput,
  type Environment,
  type ImportResult,
  type LocalStatePatch,
  type RequestDef,
  type ResolvedRequest,
  type RunSummary,
  clearCookies,
  cookieHeaderFor,
  prepareRequest,
  deleteCookie,
  getAccessToken,
  isFresh,
  listCookies,
  normalizeAuth,
  normalizeScripts,
  putCookie,
  resolveDeep,
  scriptChainFor,
  tokenKey,
  toSnippet,
  SNIPPET_LANGUAGES,
  type Auth,
  type CookieInfo,
  type FolderItem,
  type NetworkOptions,
  type OAuth2Auth,
  type OAuth2Options,
  type OAuth2Token,
  type RequestResult,
  type ScriptVariableTarget,
  type VariableScope,
} from '@apitest/core';
import {
  IPC,
  type AppNetworkSettings,
  type BodySource,
  type FileKind,
  type ImportPreview,
  type ImportTarget,
  type ImportOutcome,
  type OnboardingState,
  type ItemSettings,
  type OAuthArgs,
  type OpenResult,
  type DataFileInfo,
  type ReportFormat,
  type RunArgs,
  type RunEvent,
  type SendArgs,
  type SnippetArgs,
  type TokenStatus,
  type WorkspaceRoleName,
  type SyncEvent,
} from '../shared/ipc.js';
import { addHistory, clearHistory, getHistoryEntry, getSettings, listHistory, readHistoryBody, updateSettings } from './store.js';
import { cacheLastResponse, readCachedBody, readLastResponse, recall, remember } from './responses.js';
import { cookieJar, defaultNetworkSettings, networkOptions, resetCookieJar, saveCookieJar, tokenStore } from './net-settings.js';
import { signIn } from './oauth-window.js';
import { cancelSignIn, getAccount, register, setServer, signInWithPassword, signInWithProvider, signOut } from './account.js';
import * as ws from './workspaces.js';
import { LiveSync } from './live.js';
import { SyncEngine } from './sync-engine.js';
import { watchGit } from './git-watch.js';
import { accountClient } from './account.js';

/** Only folders the user picked (or reopened from settings) may be touched. */
const allowedRoots = new Set<string>();
/** One FileStore per open collection. Collection files are read and changed through it. */
const stores = new Map<string, FileStore>();
/** Values extracted by single sends (the runtime scope), per collection. Cleared on restart. */
const sessionVars = new Map<string, Record<string, unknown>>();
const runs = new Map<string, AbortController>();
/** Data files the user chose in the open dialog; a run accepts no other path. */
const pickedDataFiles = new Set<string>();
let watchedRoot: string | undefined;
/** Follows the watched collection's workspace on the sync server (M11). */
let live: LiveSync;
/** Keeps linked collection folders in step with their workspace (M11b auto-sync). */
let engine: SyncEngine | undefined;
/** Parsed import files waiting for the user to confirm, by preview id. */
const pendingImports = new Map<string, ImportResult[]>();
/** Folders the user may create an imported collection in: picked in a dialog, or the default. */
const importParents = new Set<string>();
const MAX_IMPORT_BYTES = 50 * 1024 * 1024;

export function allowRoot(root: string): string {
  const r = path.resolve(root);
  allowedRoots.add(r);
  return r;
}

function checkRoot(root: unknown): string {
  if (typeof root !== 'string') throw new Error('Missing collection path');
  const r = path.resolve(root);
  if (!allowedRoots.has(r)) throw new Error('This collection was not opened in the app');
  return r;
}

/** Deleting from the app moves files to the Recycle Bin instead of erasing them. */
const trash = (full: string) => shell.trashItem(full);

/**
 * The store for a collection. Passing the window makes it the watched one:
 * changes on disk are reported to that window (only one collection is watched).
 */
async function storeFor(root: string, watchWin?: BrowserWindow): Promise<FileStore> {
  const existing = stores.get(root);
  if (existing && (!watchWin || watchedRoot === root)) return existing;

  let store: FileStore;
  if (watchWin) {
    if (watchedRoot && watchedRoot !== root) await stores.get(watchedRoot)?.close();
    await existing?.close();
    watchedRoot = root;
    store = new FileStore({ watch: true, trash });
    await store.open(root);
    let timer: NodeJS.Timeout | undefined;
    store.on('*', () => {
      // Linked to a workspace: send the change (debounced in the engine; nothing happens when the folder isn't linked).
      void engine?.schedule(root, 'local');
      // Many events arrive together (save, rename, git checkout); tell the window once.
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!watchWin.isDestroyed()) watchWin.webContents.send(IPC.collectionChanged, root);
      }, 200);
    });
  } else {
    store = new FileStore({ trash });
    await store.open(root);
  }
  stores.set(root, store);
  return store;
}

const getCollection = async (root: string): Promise<Collection> => (await storeFor(root)).current();

function idForPath(items: CollectionItem[], rel: string): string | undefined {
  for (const it of items) {
    if (it.path === rel) return it.kind === 'folder' ? it.id : it.request.id;
    if (it.kind === 'folder') {
      const found = idForPath(it.items, rel);
      if (found) return found;
    }
  }
  return undefined;
}

/** The id of the request or folder at a path, read fresh from disk. */
async function idOf(store: FileStore, rel: string): Promise<string> {
  const id = idForPath((await store.reload()).items, rel);
  if (!id) throw new Error(`Not found: ${rel}`);
  return id;
}

/** Globals: per machine, in the app settings, never in a collection. */
async function getGlobals(): Promise<Variable[]> {
  return (await getSettings()).globals ?? [];
}

/** Values to mask: secret collection, environment (local values included) and global variables. */
function allSecrets(col: Collection, env: Environment | undefined, globals: Variable[]): string[] {
  const g = effectiveValues(globals);
  const fromGlobals = globals.filter((v) => v.secret && g[v.key]).map((v) => g[v.key]);
  return [...new Set([...secretValues(env, col), ...fromGlobals])];
}

/** Replaces secret values anywhere in a JSON-able value (URLs, headers, bodies, nested results). */
function maskDeep<T>(value: T, secrets: string[]): T {
  if (!secrets.length) return value;
  const escaped = secrets.map((s) => JSON.stringify(s).slice(1, -1));
  return JSON.parse(maskSecrets(JSON.stringify(value), escaped)) as T;
}

function environmentFor(col: Collection, nameOrId?: string): Environment | undefined {
  return nameOrId ? findEnvironment(col, nameOrId) : undefined;
}

/** Proxy, TLS and client certificates from Settings → Network, plus the environment's cookie jar. */
async function networkFor(root: string, env: Environment | undefined): Promise<NetworkOptions> {
  const settings = (await getSettings()).network ?? defaultNetworkSettings();
  return { ...networkOptions(settings), cookieJar: await cookieJar(root, env?.id) };
}

/** One sign-in window at a time per OAuth setup, even if several sends need it. */
const signingIn = new Map<string, Promise<OAuth2Token>>();

function oauthFor(root: string, network: NetworkOptions, getWindow: () => BrowserWindow | undefined): OAuth2Options {
  // Token requests don't take part in the cookie jar.
  const net: NetworkOptions = { ...network, cookieJar: undefined };
  return {
    store: tokenStore(root),
    network: net,
    interactive: (auth) => {
      const key = tokenKey(auth);
      let p = signingIn.get(key);
      if (!p) {
        p = signIn(auth, getWindow(), net).finally(() => signingIn.delete(key));
        signingIn.set(key, p);
      }
      return p;
    },
  };
}

/**
 * Values scripts set with at.environment.set / at.collection.set are saved as
 * local values (this machine only), like a user typing them. Without an
 * environment, environment values stay in the session. Values of secret
 * variables are added to `secrets` so they are masked in what the UI sees.
 */
function scriptVariables(
  store: FileStore,
  col: Collection,
  env: Environment | undefined,
  globals: Variable[],
  secrets: string[],
  runtime?: Record<string, unknown>,
) {
  const pending = { environment: {} as Record<string, string>, collection: {} as Record<string, string>, globals: {} as Record<string, string> };
  const secretKeys = {
    environment: new Set((env?.variables ?? []).filter((v) => v.secret).map((v) => v.key)),
    collection: new Set(col.variables.filter((v) => v.secret).map((v) => v.key)),
    globals: new Set(globals.filter((v) => v.secret).map((v) => v.key)),
  };
  return {
    onVariableSet(target: ScriptVariableTarget, key: string, value: string) {
      if (secretKeys[target].has(key) && value) secrets.push(value);
      if (target === 'environment' && !env) {
        if (runtime) runtime[key] = value;
        return;
      }
      pending[target][key] = value;
    },
    async save() {
      const { environment: e, collection: c, globals: g } = pending;
      pending.environment = {};
      pending.collection = {};
      pending.globals = {};
      if (Object.keys(e).length || Object.keys(c).length) {
        await store.setLocalState({
          ...(env && Object.keys(e).length ? { environments: { [env.id]: e } } : {}),
          ...(Object.keys(c).length ? { collection: c } : {}),
        });
      }
      if (Object.keys(g).length) {
        // Globals live in the app settings: update a global's value, or add it.
        const current = await getGlobals();
        const next = current.map((v) => (v.key in g ? { ...v, value: g[v.key] } : v));
        for (const [key, value] of Object.entries(g)) if (!current.some((v) => v.key === key)) next.push({ key, value });
        await updateSettings({ globals: next });
      }
    },
  };
}

/** The auth an OAuth button refers to, with {{variables}} resolved like a send would. */
async function resolvedOAuth(args: OAuthArgs): Promise<{ root: string; auth: OAuth2Auth; env?: Environment }> {
  const r = checkRoot(args.root);
  const auth = normalizeAuth(args.auth);
  if (auth?.type !== 'oauth2') throw new Error('Not an OAuth 2.0 auth setup');
  const col = await getCollection(r);
  const env = environmentFor(col, args.environment);
  const scope = buildScope({
    collection: col,
    environment: env,
    path: typeof args.path === 'string' ? args.path : undefined,
    runtime: sessionVars.get(r),
    globals: effectiveValues(await getGlobals()),
  });
  return { root: r, auth: resolveDeep(auth, { scope }), env };
}

async function tokenStatus(root: string, auth: OAuth2Auth): Promise<TokenStatus> {
  const t = await tokenStore(root).get(tokenKey(auth));
  if (!t) return { hasToken: false, fresh: false, refreshable: false };
  return { hasToken: true, fresh: isFresh(t), expiresAt: t.expiresAt, obtainedAt: t.obtainedAt, scope: t.scope, refreshable: !!t.refreshToken };
}

/**
 * For code snippets, OAuth 2.0 becomes the cached token (or a placeholder):
 * generating code never fetches a token or opens a sign-in window.
 */
async function snippetAuth(root: string, auth: Auth | undefined, scope: VariableScope): Promise<{ auth?: Auth; token?: string }> {
  if (auth?.type !== 'oauth2') return { auth };
  const t = await tokenStore(root).get(tokenKey(resolveDeep(auth, { scope })));
  const token = t && isFresh(t) ? t.accessToken : undefined;
  return { auth: { type: 'bearer', token: token ?? '<access token: click "Get new token">' }, token };
}

function handle<A extends unknown[], R>(channel: string, fn: (e: IpcMainInvokeEvent, ...args: A) => Promise<R> | R) {
  ipcMain.handle(channel, (e, ...args) => fn(e, ...(args as A)));
}

export function registerIpc(getWindow: () => BrowserWindow | undefined): void {
  // Live news about the open collection's workspace goes to the window.
  const sendSync = (e: SyncEvent) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.syncEvent, e);
  };
  engine = new SyncEngine({
    account: async () => {
      try {
        const a = await accountClient();
        return { client: a.client, server: a.server, user: { id: a.user.id, name: a.user.name } };
      } catch {
        return undefined;
      }
    },
    remove: trash,
    emit: sendSync,
  });
  const eng = engine;
  live = new LiveSync({
    emit: sendSync,
    onRemoteChange: (root, by) => void eng.schedule(root, 'remote', by),
    onLockReleased: (root) => {
      if (eng.state(root).pending) void eng.schedule(root, 'remote');
    },
  });
  /** Signing in or out changes who follows what: start again for the watched collection. */
  const refollow = <T>(info: T): T => {
    void live.follow(watchedRoot, { restart: true });
    return info;
  };

  // ----- sync server account (M11) -----
  handle(IPC.accountGet, () => getAccount());
  handle(IPC.accountSetServer, async (_e, server: string) => refollow(await setServer(server)));
  handle(IPC.accountSignIn, async (_e, email: string, password: string) => refollow(await signInWithPassword(email, password)));
  handle(IPC.accountRegister, async (_e, input: { email: string; password: string; name?: string; invitation?: string }) =>
    refollow(await register(input ?? { email: '', password: '' })),
  );
  handle(IPC.accountProviderSignIn, async (_e, provider: string) => {
    const info = refollow(await signInWithProvider(provider));
    // The browser had the focus; bring the app back.
    const win = getWindow();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    return info;
  });
  handle(IPC.accountCancelSignIn, () => cancelSignIn());
  handle(IPC.accountSignOut, async () => refollow(await signOut()));

  // ----- workspaces (M11) -----
  handle(IPC.workspacesList, () => ws.listWorkspaces());
  handle(IPC.workspaceGet, (_e, id: string) => ws.getWorkspace(id));
  handle(IPC.workspaceCreate, (_e, name: string) => ws.createWorkspace(name));
  handle(IPC.workspaceJoin, (_e, link: string) => ws.joinWorkspace(link));
  handle(IPC.workspaceInvite, (_e, wid: string, email: string, role: WorkspaceRoleName) => ws.invite(wid, email, role));
  handle(IPC.workspaceInvitationWithdraw, (_e, wid: string, iid: string) => ws.withdrawInvitation(wid, iid));
  handle(IPC.workspaceMemberRole, (_e, wid: string, uid: string, role: WorkspaceRoleName) => ws.setMemberRole(wid, uid, role));
  handle(IPC.workspaceMemberRemove, (_e, wid: string, uid: string) => ws.removeMember(wid, uid));
  handle(IPC.workspaceUpload, async (_e, root: string, wid: string, force?: boolean) => {
    const r = checkRoot(root);
    const res = await ws.uploadCollection(r, wid, { force: force === true });
    // A first upload links the folder: start following its workspace.
    if (res.ok && watchedRoot === r) void live.follow(r, { restart: true });
    if (res.ok) await ws.rememberShared(r).catch(() => undefined);
    return res;
  });
  handle(IPC.syncStatus, (_e, root: string) => ws.syncStatus(checkRoot(root)));
  handle(IPC.lockAcquire, (_e, root: string, itemId: string) => live.lock(checkRoot(root), String(itemId)));
  handle(IPC.lockRelease, (_e, root: string, itemId: string) => live.unlock(checkRoot(root), String(itemId)));
  handle(IPC.syncPull, async (_e, root: string, force?: boolean) => {
    const r = checkRoot(root);
    const res = await ws.pullCollection(r, { force: force === true, remove: trash });
    // The watcher picks the files up too; reloading now makes the window update at once.
    if (res.ok) await stores.get(r)?.reload();
    return res;
  });
  handle(IPC.workspaceOpenCollection, async (_e, wid: string, cid: string) => {
    const opts: Electron.OpenDialogOptions = {
      title: 'Put the shared collection inside this folder',
      defaultPath: app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory'],
    };
    const win = getWindow();
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths[0]) return null;
    // Always a new folder inside the chosen one, never an existing collection.
    const root = allowRoot(await ws.openCollection(wid, cid, res.filePaths[0]));
    await ws.rememberShared(root).catch(() => undefined);
    return root;
  });

  // ----- M9: git (read-only) -----
  handle(IPC.gitStatus, (_e, root: string) => gitStatus(checkRoot(root)));
  handle(IPC.gitCheck, (_e, root: string) => checkShared(checkRoot(root)));

  // ----- M12: presence, team runs, stop sharing -----
  handle(IPC.presenceView, async (_e, root: string, itemId: string | null) => {
    live.view(checkRoot(root), typeof itemId === 'string' ? itemId : null);
  });
  handle(IPC.runsList, (_e, root: string) => ws.listTeamRuns(checkRoot(root)));
  handle(IPC.runsGet, (_e, root: string, runId: string) => ws.getTeamRun(checkRoot(root), String(runId)));
  handle(IPC.workspaceUnlink, async (_e, root: string, remove: boolean) => {
    const r = checkRoot(root);
    await eng.exclusive(r, () => ws.unlinkCollection(r, remove === true));
    // No longer linked: stop following (presence, locks and live changes end).
    if (watchedRoot === r) void live.follow(r, { restart: true });
  });

  // ----- M11c: Share, the Shared list -----
  handle(IPC.sharedList, async () => {
    const list = await ws.listShared();
    // Folders shared collections were opened into may be opened from the list.
    for (const w of list) for (const c of w.collections) if (c.localRoot) allowRoot(c.localRoot);
    return list;
  });
  handle(IPC.sharedOpen, async (_e, wid: string, cid: string) => allowRoot(await ws.openShared(String(wid), String(cid), app.getPath('documents'))));
  handle(IPC.workspaceMove, async (_e, root: string, wid: string) => {
    const r = checkRoot(root);
    // Send what is pending to the old workspace first, then move while no pass runs.
    await eng.schedule(r, 'remote').catch(() => undefined);
    const status = await eng.exclusive(r, () => ws.moveCollection(r, String(wid)));
    if (watchedRoot === r) void live.follow(r, { restart: true });
    return status;
  });

  handle(IPC.settingsGet, async () => {
    const s = await getSettings();
    if (s.lastCollection && existsSync(s.lastCollection)) allowRoot(s.lastCollection);
    else delete s.lastCollection;
    // Folders the user opened before, still there: the welcome screen may open them.
    s.recentCollections = (s.recentCollections ?? []).filter((r) => existsSync(path.join(r, 'collection.yaml')));
    for (const r of s.recentCollections) allowRoot(r);
    return s;
  });

  handle(IPC.collectionCreateSample, async () => {
    const opts: Electron.OpenDialogOptions = {
      title: 'Create the sample collection inside this folder',
      defaultPath: app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory'],
    };
    const win = getWindow();
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths[0]) return null;
    // A new folder inside the chosen one, never an existing folder.
    let dir = path.join(res.filePaths[0], 'apitest-sample');
    for (let i = 2; existsSync(dir); i++) dir = path.join(res.filePaths[0], `apitest-sample-${i}`);
    await writeSampleCollection(dir);
    return allowRoot(dir);
  });

  handle(IPC.recentRemove, async (_e, root: string) => {
    const s = await getSettings();
    await updateSettings({ recentCollections: (s.recentCollections ?? []).filter((r) => r !== root) });
  });

  handle(IPC.onboardingUpdate, async (_e, patch: OnboardingState) => {
    const s = await getSettings();
    const clean = Object.fromEntries(
      (['environment', 'sent', 'saved', 'ran', 'dismissed'] as const).filter((k) => typeof patch?.[k] === 'boolean').map((k) => [k, patch[k]]),
    );
    await updateSettings({ onboarding: { ...s.onboarding, ...clean } });
  });

  handle(IPC.collectionOpen, async (): Promise<OpenResult | null> => {
    const win = getWindow();
    const opts: Electron.OpenDialogOptions = {
      title: 'Open collection folder',
      properties: ['openDirectory', 'createDirectory'],
    };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths[0]) return null;
    const root = allowRoot(res.filePaths[0]);
    return { root, isCollection: existsSync(path.join(root, 'collection.yaml')) };
  });

  handle(IPC.collectionCreate, async (_e, root: string) => {
    const r = checkRoot(root);
    return createCollection(r, path.basename(r));
  });

  handle(IPC.collectionLoad, async (e, root: string) => {
    const r = checkRoot(root);
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const col = await (await storeFor(r, win)).reload();
    void live.follow(r);
    // M9: commits, checkouts and pulls made in another git tool refresh the window's git status.
    if (win) {
      void watchGit(r, () => {
        if (!win.isDestroyed()) win.webContents.send(IPC.gitChanged, r);
      }).catch(() => undefined);
    }
    // Sends what changed here since the last pass (offline edits, a git pull); a no-op when nothing did.
    void engine?.schedule(r, 'local');
    // A linked folder: the Shared list opens this one rather than downloading again.
    void ws.rememberShared(r).catch(() => undefined);
    const recent = (await getSettings()).recentCollections ?? [];
    await updateSettings({ lastCollection: r, recentCollections: [r, ...recent.filter((x) => x !== r)].slice(0, 8) });
    return col;
  });

  handle(IPC.requestSave, async (_e, root: string, rel: string, def: RequestDef) => {
    const store = await storeFor(checkRoot(root));
    await store.saveRequest({ kind: 'request', path: rel, request: normalizeRequest(def) });
  });

  handle(IPC.requestCreate, async (_e, root: string, folder: string, def: RequestDef) => {
    // A new file always gets a new id, even when the definition came from elsewhere (history, cURL).
    const { id: _ignored, ...rest } = normalizeRequest(def);
    const store = await storeFor(checkRoot(root));
    return (await store.createRequest(folder, rest)).path;
  });

  handle(IPC.requestDelete, async (_e, root: string, rel: string) => {
    const r = checkRoot(root);
    const store = await storeFor(r);
    const id = await idOf(store, rel);
    await store.deleteItem(id); // also removes the request's saved examples
  });

  handle(IPC.requestDuplicate, async (_e, root: string, rel: string) => {
    const store = await storeFor(checkRoot(root));
    return (await store.duplicateRequest(await idOf(store, rel))).path;
  });
  handle(IPC.itemRename, async (_e, root: string, rel: string, name: string) => {
    const store = await storeFor(checkRoot(root));
    return store.renameItem(await idOf(store, rel), name);
  });
  handle(IPC.itemMove, async (_e, root: string, rel: string, newParent: string) => {
    const store = await storeFor(checkRoot(root));
    await store.moveItem(await idOf(store, rel), newParent);
  });
  handle(IPC.folderCreate, async (_e, root: string, parent: string, name: string) => {
    const store = await storeFor(checkRoot(root));
    return (await store.createFolder(parent, name)).path;
  });

  handle(IPC.requestSend, async (_e, args: SendArgs) => {
    const r = checkRoot(args.root);
    const store = await storeFor(r);
    const col = await store.current();
    const env = environmentFor(col, args.environment);
    const runtime = sessionVars.get(r) ?? {};
    sessionVars.set(r, runtime);
    const def = normalizeRequest(args.def);
    const globals = await getGlobals();
    const scope = buildScope({ collection: col, environment: env, path: args.path, runtime, globals: effectiveValues(globals) });
    const inheritedAuth = args.path ? inheritedAuthFor(col, args.path) : col.auth;
    const secrets = allSecrets(col, env, globals);
    const network = await networkFor(r, env);
    const vars = scriptVariables(store, col, env, globals, secrets, runtime);
    const result = await runRequest(def, {
      scope,
      root: r,
      inheritedAuth,
      path: args.path,
      network,
      oauth2: oauthFor(r, network, getWindow),
      // An unsaved request runs with its scripts as edited; folders' and the collection's come from disk.
      scripts: await scriptChainFor(col, args.path, def),
      onVariableSet: vars.onVariableSet,
    });
    await vars.save();
    await saveCookieJar(r, env?.id).catch(() => undefined);
    // OAuth tokens are masked like secrets.
    secrets.push(...(result.extraSecrets ?? []));
    // One id for the response, its history entry and its bytes kept in memory.
    const responseId = randomUUID();
    result.responseId = responseId;
    result.receivedAt = new Date().toISOString();
    const raw = result.response?.raw;
    // The UI only ever sees masked values (resolved URL, headers, bodies, cURL export).
    // The JSON round trip also drops the raw bytes (they are non-enumerable).
    const masked = maskDeep(result, secrets);
    remember(responseId, { result: masked, raw });
    const requestId = isId(args.requestId) ? args.requestId : undefined;
    await addHistory(
      { id: responseId, at: result.receivedAt, root: r, path: args.path, requestId, environment: env?.name, def, result },
      secrets,
      raw,
    ).catch(() => undefined);
    if (requestId) await cacheLastResponse(r, requestId, masked, raw).catch(() => undefined);
    return masked;
  });

  handle(IPC.responseLast, async (_e, root: string, requestId: string) => readLastResponse(checkRoot(root), requestId));

  handle(IPC.responseSaveBody, async (_e, src: BodySource) => {
    let bytes: Uint8Array | undefined;
    let headers: Record<string, string> = {};
    let binary = false;
    const kept = src.responseId ? recall(src.responseId) : undefined;
    if (kept?.result.response) {
      // The body exactly as received (not the masked copy the UI shows).
      bytes = kept.raw ?? Buffer.from(kept.result.response.body, 'utf8');
      ({ headers } = kept.result.response);
      binary = !!kept.result.response.binary;
    } else if (src.historyId) {
      const entry = await getHistoryEntry(src.historyId);
      bytes = entry ? await readHistoryBody(src.historyId) : undefined;
      headers = entry?.result.response?.headers ?? {};
      binary = !!entry?.result.response?.binary;
    } else if (src.root && src.requestId) {
      const r = checkRoot(src.root);
      if (src.exampleId) {
        const store = await storeFor(r);
        const ex = await store.getExample(src.requestId, src.exampleId);
        bytes = await store.readExampleBody(src.requestId, src.exampleId);
        headers = ex.response.headers;
        binary = !!ex.response.binary;
      } else {
        const cached = await readCachedBody(r, src.requestId);
        bytes = cached?.bytes;
        headers = cached?.result.response?.headers ?? {};
        binary = !!cached?.result.response?.binary;
      }
    }
    if (!bytes) throw new Error('This response is no longer available. Send the request again.');

    const opts: Electron.SaveDialogOptions = {
      title: 'Save response body',
      defaultPath: path.join(app.getPath('downloads'), responseFileName(src.name || 'response', headers, binary)),
    };
    const win = getWindow();
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (res.canceled || !res.filePath) return null;
    await writeFile(res.filePath, bytes);
    return res.filePath;
  });

  handle(IPC.exampleSave, async (_e, root: string, requestId: string, responseId: string, name: string) => {
    const r = checkRoot(root);
    const store = await storeFor(r);
    let kept = recall(responseId);
    if (!kept) {
      // After a restart the tab shows the cached last response; its bytes are in the cache.
      const cached = await readCachedBody(r, requestId).catch(() => null);
      if (cached && cached.result.responseId === responseId) {
        kept = { result: cached.result, raw: cached.result.response?.binary ? cached.bytes : undefined };
      }
    }
    const res = kept?.result.response;
    if (!kept || !res) throw new Error('This response is no longer available. Send the request again.');
    const req = kept.result.request;
    const ex: SavedExample = {
      id: uuidv7(),
      name: String(name).trim() || `${res.status} ${res.statusText}`,
      savedAt: kept.result.receivedAt ?? new Date().toISOString(),
      request: { method: req.method, url: req.url, headers: req.headers, ...(req.bodyPreview ? { body: req.bodyPreview } : {}) },
      response: {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
        timeMs: res.timeMs,
        ...(res.binary ? { binary: true } : { body: res.body }),
      },
    };
    return store.saveExample(requestId, ex, { raw: kept.raw });
  });

  handle(IPC.exampleGet, async (_e, root: string, requestId: string, exampleId: string) =>
    (await storeFor(checkRoot(root))).getExample(requestId, exampleId),
  );
  handle(IPC.exampleDelete, async (_e, root: string, requestId: string, exampleId: string) =>
    (await storeFor(checkRoot(root))).deleteExample(requestId, exampleId),
  );

  handle(IPC.sessionVars, async (_e, root: string) => sessionVars.get(checkRoot(root)) ?? {});
  handle(IPC.sessionClear, async (_e, root: string) => {
    sessionVars.delete(checkRoot(root));
  });

  handle(IPC.runStart, async (e, args: RunArgs) => {
    const r = checkRoot(args.root);
    // Runs always use the files on disk, like the CLI.
    const store = await storeFor(r);
    const col = await store.reload();
    const runId = String(args.runId);
    if (runs.has(runId)) throw new Error('A run with this id is already active');
    const globals = await getGlobals();
    const env = environmentFor(col, args.environment || undefined);
    const secrets = allSecrets(col, env, globals);
    // Settings errors (a missing certificate file) are reported before the run starts.
    const network = await networkFor(r, env);
    const vars = scriptVariables(store, col, env, globals, secrets);
    let dataRows: Record<string, string>[] | undefined;
    if (args.dataFile) {
      const file = String(args.dataFile);
      if (!pickedDataFiles.has(file)) throw new Error('Choose the data file again (Data file… in the runner)');
      // Read again at every run, so edits to the file count.
      dataRows = (await loadDataFile(file)).rows;
    }
    const retries = args.retries ? normalizeRetries(args.retries) : undefined;
    const ctrl = new AbortController();
    runs.set(runId, ctrl);
    const send = (ev: RunEvent) => {
      if (!e.sender.isDestroyed()) e.sender.send(IPC.runEvent, maskDeep(ev, secrets));
    };
    runCollection(col, {
      environment: env,
      globals: effectiveValues(globals),
      folder: args.folder || undefined,
      bail: args.bail,
      delayMs: args.delayMs,
      dataRows,
      dataFile: args.dataFile ? path.basename(String(args.dataFile)) : undefined,
      iterations: args.iterations,
      retries,
      only: Array.isArray(args.only) ? args.only.map(String) : undefined,
      signal: ctrl.signal,
      // The app's runner shares the environment's cookie jar with single sends.
      network,
      oauth2: oauthFor(r, network, getWindow),
      onVariableSet: vars.onVariableSet,
      onRequestStart: (i) => send({ runId, type: 'requestStart', ...i }),
      onResult: (result, index, total) => {
        secrets.push(...(result.extraSecrets ?? []));
        send({ runId, type: 'result', result, index, total });
      },
    })
      .then(async (summary) => {
        await vars.save().catch(() => undefined);
        await saveCookieJar(r, env?.id).catch(() => undefined);
        const stopped = ctrl.signal.aborted;
        send({ runId, type: 'done', summary, stopped });
        // Team runs (M12): the masked summary, without bodies or headers, goes to the workspace.
        if (args.share) {
          try {
            const run = toSharedRun(maskDeep(summary, secrets), { source: 'app', folder: args.folder || undefined, stopped });
            const res = await ws.shareRun(r, run);
            if (res) send({ runId, type: 'shared', workspaceName: res.workspaceName });
          } catch (err) {
            send({ runId, type: 'shared', error: (err as Error).message });
          }
        }
      })
      .catch((err: Error) => send({ runId, type: 'error', message: err.message }))
      .finally(() => runs.delete(runId));
  });

  handle(IPC.runStop, async (_e, runId: string) => {
    runs.get(runId)?.abort();
  });

  handle(IPC.reportExport, async (_e, root: string, summary: RunSummary, format: ReportFormat) => {
    const r = checkRoot(root);
    const col = await getCollection(r);
    const env = summary.environment ? col.environments.find((x) => x.name === summary.environment) : undefined;
    const secrets = allSecrets(col, env, await getGlobals());
    const kinds: Record<ReportFormat, { ext: string; name: string; write: () => string }> = {
      junit: { ext: 'xml', name: 'JUnit XML', write: () => toJUnit(summary, secrets) },
      json: { ext: 'json', name: 'JSON', write: () => toJsonReport(summary, secrets) },
      html: { ext: 'html', name: 'HTML report', write: () => toHtmlReport(summary, secrets) },
    };
    const kind = kinds[format];
    if (!kind) throw new Error(`Unknown report format "${String(format)}"`);
    const opts: Electron.SaveDialogOptions = {
      title: 'Export run report',
      defaultPath: path.join(r, 'reports', `report.${kind.ext}`),
      filters: [{ name: kind.name, extensions: [kind.ext] }],
    };
    const win = getWindow();
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (res.canceled || !res.filePath) return null;
    await writeFile(res.filePath, kind.write(), 'utf8');
    return res.filePath;
  });

  handle(IPC.dataPick, async (_e, root: string): Promise<DataFileInfo | null> => {
    const r = checkRoot(root);
    const opts: Electron.OpenDialogOptions = {
      title: 'Choose a data file',
      defaultPath: r,
      properties: ['openFile'],
      filters: [
        { name: 'Data files (CSV, JSON)', extensions: ['csv', 'json'] },
        { name: 'All files', extensions: ['*'] },
      ],
    };
    const win = getWindow();
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    const file = res.canceled ? undefined : res.filePaths[0];
    if (!file) return null;
    const set = await loadDataFile(file);
    pickedDataFiles.add(file);
    const secrets = allSecrets(await getCollection(r), undefined, await getGlobals());
    // The path goes back unchanged (startRun matches it); the values are masked like everything else.
    return { path: file, name: path.basename(file), rows: set.rows.length, columns: set.columns, preview: maskDeep(set.rows.slice(0, 5), secrets) };
  });

  handle(IPC.envSave, async (_e, root: string, env: EnvironmentInput) => {
    const store = await storeFor(checkRoot(root));
    const col = await store.reload();
    const name = String(env.name ?? '').trim();
    if (!name) throw new Error('Name is required');
    if (col.environments.some((x) => x.name.toLowerCase() === name.toLowerCase() && x.id !== env.id)) {
      throw new Error(`An environment named "${name}" already exists`);
    }
    return store.saveEnvironment({ ...env, name });
  });

  handle(IPC.envDelete, async (_e, root: string, id: string) => {
    await (await storeFor(checkRoot(root))).deleteEnvironment(id);
  });

  handle(IPC.collectionVariablesSave, async (_e, root: string, variables: Variable[]) => {
    const store = await storeFor(checkRoot(root));
    const col = await store.reload();
    await store.saveCollectionMeta({ id: col.id, name: col.name, auth: col.auth, scripts: col.scripts, variables });
  });

  /** Validates what a folder or collection page sends (the renderer is not trusted with the file format). */
  const itemSettings = (settings: ItemSettings) => {
    const auth = normalizeAuth(settings?.auth);
    const description = typeof settings?.description === 'string' && settings.description.trim() ? settings.description : undefined;
    return {
      description,
      variables: parseVariables(Array.isArray(settings?.variables) ? settings.variables : [], 'variables'),
      auth: auth?.type === 'inherit' ? undefined : auth,
      scripts: normalizeScripts(settings?.scripts),
    };
  };

  handle(IPC.collectionSettingsSave, async (_e, root: string, settings: ItemSettings) => {
    const store = await storeFor(checkRoot(root));
    const col = await store.reload();
    const s = itemSettings(settings);
    // The collection has nothing to inherit from: "none" and no auth mean the same.
    await store.saveCollectionMeta({ id: col.id, name: col.name, ...s, auth: s.auth?.type === 'none' ? undefined : s.auth });
  });

  handle(IPC.folderSettingsSave, async (_e, root: string, rel: string, settings: ItemSettings) => {
    const store = await storeFor(checkRoot(root));
    const folder = await store.find(await idOf(store, String(rel)));
    if (folder.kind !== 'folder') throw new Error('Not a folder: ' + rel);
    const next: FolderItem = { ...folder, ...itemSettings(settings) };
    for (const k of ['description', 'auth', 'scripts'] as const) if (next[k] === undefined) delete next[k];
    await store.saveFolder(next);
  });

  // ----- Settings → Network -----
  handle(IPC.networkSave, async (_e, n: AppNetworkSettings) => {
    const clean: AppNetworkSettings = {
      proxyMode: n?.proxyMode === 'none' || n?.proxyMode === 'custom' ? n.proxyMode : 'system',
      proxyUrl: String(n?.proxyUrl ?? '').trim(),
      noProxy: String(n?.noProxy ?? ''),
      verifyTls: n?.verifyTls !== false,
      caFiles: (Array.isArray(n?.caFiles) ? n.caFiles : []).map(String).filter(Boolean),
      clientCerts: (Array.isArray(n?.clientCerts) ? n.clientCerts : []).map((c) => ({
        host: String(c?.host ?? '').trim(),
        certFile: String(c?.certFile ?? ''),
        ...(c?.keyFile ? { keyFile: String(c.keyFile) } : {}),
        ...(c?.passphrase ? { passphrase: String(c.passphrase) } : {}),
      })),
    };
    if (clean.proxyMode === 'custom') {
      try {
        const u = new URL(clean.proxyUrl);
        if (!/^https?:$/.test(u.protocol)) throw new Error();
      } catch {
        throw new Error('Enter the proxy as a URL, for example http://proxy.local:8080');
      }
    }
    networkOptions(clean); // throws if a certificate file can't be read
    await updateSettings({ network: clean });
  });

  handle(IPC.filePick, async (_e, kind: FileKind) => {
    const filters: Record<FileKind, Electron.FileFilter[]> = {
      certificate: [
        { name: 'Certificates (PFX, P12, PEM, CRT)', extensions: ['pfx', 'p12', 'pem', 'crt', 'cer'] },
        { name: 'All files', extensions: ['*'] },
      ],
      key: [
        { name: 'Private keys (PEM, KEY)', extensions: ['pem', 'key'] },
        { name: 'All files', extensions: ['*'] },
      ],
      ca: [
        { name: 'CA certificates (PEM, CRT)', extensions: ['pem', 'crt', 'cer'] },
        { name: 'All files', extensions: ['*'] },
      ],
    };
    const opts: Electron.OpenDialogOptions = {
      title: kind === 'key' ? 'Choose the private key' : kind === 'ca' ? 'Choose a CA certificate' : 'Choose the client certificate',
      properties: ['openFile'],
      filters: filters[kind] ?? filters.certificate,
    };
    const win = getWindow();
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return res.canceled || !res.filePaths[0] ? null : res.filePaths[0];
  });

  // ----- OAuth 2.0 tokens (.apitest/tokens.json; the UI only ever sees their status) -----
  handle(IPC.oauthStatus, async (_e, args: OAuthArgs) => {
    const { root, auth } = await resolvedOAuth(args);
    return tokenStatus(root, auth);
  });

  handle(IPC.oauthGetToken, async (_e, args: OAuthArgs) => {
    const { root, auth, env } = await resolvedOAuth(args);
    const store = tokenStore(root);
    await store.set(tokenKey(auth), undefined); // "Get new token" means a new one, not the cached one
    await getAccessToken(auth, oauthFor(root, await networkFor(root, env), getWindow));
    return tokenStatus(root, auth);
  });

  handle(IPC.oauthClear, async (_e, args: OAuthArgs) => {
    const { root, auth } = await resolvedOAuth(args);
    await tokenStore(root).set(tokenKey(auth), undefined);
  });

  // ----- cookies (one jar per environment, .apitest/cookies.json) -----
  const envIdOf = async (r: string, environment?: string) => environmentFor(await getCollection(r), environment)?.id;

  handle(IPC.cookiesList, async (_e, root: string, environment?: string) => {
    const r = checkRoot(root);
    return listCookies(await cookieJar(r, await envIdOf(r, environment)));
  });
  handle(IPC.cookiesPut, async (_e, root: string, environment: string | undefined, cookie: CookieInfo) => {
    const r = checkRoot(root);
    const envId = await envIdOf(r, environment);
    if (!cookie?.name || !cookie.domain) throw new Error('A cookie needs a name and a domain');
    await putCookie(await cookieJar(r, envId), cookie);
    await saveCookieJar(r, envId);
  });
  handle(IPC.cookiesDelete, async (_e, root: string, environment: string | undefined, c: Pick<CookieInfo, 'domain' | 'path' | 'name'>) => {
    const r = checkRoot(root);
    const envId = await envIdOf(r, environment);
    await deleteCookie(await cookieJar(r, envId), String(c.domain), String(c.path), String(c.name));
    await saveCookieJar(r, envId);
  });
  handle(IPC.cookiesClear, async (_e, root: string, environment?: string) => {
    const r = checkRoot(root);
    const envId = await envIdOf(r, environment);
    await clearCookies(await cookieJar(r, envId));
    await resetCookieJar(r, envId);
  });

  // ----- code snippets -----
  handle(IPC.snippetGenerate, async (_e, args: SnippetArgs) => {
    const r = checkRoot(args.root);
    if (!SNIPPET_LANGUAGES.some((l) => l.id === args.language)) throw new Error(`Unknown language: ${args.language}`);
    const col = await getCollection(r);
    const env = environmentFor(col, args.environment);
    const globals = await getGlobals();
    const scope = buildScope({ collection: col, environment: env, path: args.path, runtime: { ...sessionVars.get(r) }, globals: effectiveValues(globals) });
    const def = normalizeRequest(args.def);
    const own = !def.auth || def.auth.type === 'inherit' ? (args.path ? inheritedAuthFor(col, args.path) : col.auth) : def.auth;
    const { auth, token } = await snippetAuth(r, own, scope);
    const prepared = await prepareRequest({ ...def, auth }, { scope, root: r });
    // Cookies the jar would send are part of the request.
    const cookie = def.options?.cookies === false ? '' : await cookieHeaderFor(await cookieJar(r, env?.id), String(prepared.url)).catch(() => '');
    const req = prepared.resolved;
    if (cookie && !Object.keys(req.headers).some((k) => k.toLowerCase() === 'cookie')) {
      req.headers = { ...req.headers, Cookie: cookie };
    }
    const code = toSnippet(req, args.language);
    return args.reveal ? code : maskDeep(code, [...allSecrets(col, env, globals), ...(token ? [token] : [])]);
  });

  handle(IPC.globalsGet, () => getGlobals());
  handle(IPC.globalsSave, async (_e, globals: Variable[]) => {
    await updateSettings({ globals: parseVariables(globals, 'globals') });
  });

  handle(IPC.localGet, async (_e, root: string) => (await storeFor(checkRoot(root))).getLocalState());
  handle(IPC.localSet, async (_e, root: string, patch: LocalStatePatch) => (await storeFor(checkRoot(root))).setLocalState(patch));

  handle(IPC.curlImport, async (_e, command: string) => parseCurl(command));

  handle(IPC.importPick, async (_e, openRoot?: string): Promise<ImportPreview | null> => {
    const opts: Electron.OpenDialogOptions = {
      title: 'Import Postman, OpenAPI or Swagger files',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Postman, OpenAPI or Swagger', extensions: ['json', 'yaml', 'yml'] },
        { name: 'All files', extensions: ['*'] },
      ],
    };
    const win = getWindow();
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths.length) return null;

    const results: ImportResult[] = [];
    for (const file of res.filePaths) {
      const name = path.basename(file);
      if ((await stat(file)).size > MAX_IMPORT_BYTES) throw new Error(`${name} is larger than 50 MB`);
      try {
        results.push(parseImport(await readFile(file, 'utf8')));
      } catch (err) {
        throw new Error(`${name}: ${(err as Error).message}`);
      }
    }
    const collections = results.filter((r) => r.collection || r.bundle);
    if (collections.length > 1) throw new Error('Pick one collection at a time. Environment files can be picked together with it.');

    const settings = await getSettings();
    const parentDir = settings.lastCollection ? path.dirname(settings.lastCollection) : app.getPath('documents');
    importParents.add(path.resolve(parentDir));

    const id = randomUUID();
    pendingImports.set(id, results);
    const col = collections[0]?.collection;
    const bundle = collections[0]?.bundle ? summarizeBundle(collections[0].bundle) : undefined;

    // Was this file imported into the open collection before? Then it can update it in place.
    let matchesOpen = 0;
    if (col && openRoot) {
      const open = await getCollection(checkRoot(openRoot));
      const known = new Set<string>();
      const walkOpen = (items: CollectionItem[]) => {
        for (const it of items) {
          const source = it.kind === 'folder' ? it.importedFrom : it.request.importedFrom;
          if (source) known.add(source);
          if (it.kind === 'folder') walkOpen(it.items);
        }
      };
      walkOpen(open.items);
      const walkImported = (items: ImportedItem[]) => {
        for (const it of items) {
          const source = it.kind === 'folder' ? it.importedFrom : it.request.importedFrom;
          if (source && known.has(source)) matchesOpen++;
          if (it.kind === 'folder') walkImported(it.items);
        }
      };
      walkImported(col.items);
    }
    return {
      matchesOpen,
      id,
      files: res.filePaths.map((f, i) => ({ name: path.basename(f), format: results[i].formatLabel })),
      collection: bundle
        ? { name: bundle.name, requests: bundle.requests, folders: bundle.folders }
        : col
          ? { name: col.name, ...countItems(col.items) }
          : undefined,
      environments: [...(bundle?.environments ?? []), ...results.flatMap((r) => r.environments.map((e) => e.name))],
      warnings: results.flatMap((r, i) => r.warnings.map((w) => (results.length > 1 ? `${path.basename(res.filePaths[i])}: ${w}` : w))),
      parentDir,
    };
  });

  handle(IPC.importChooseFolder, async (_e, defaultPath: string) => {
    const opts: Electron.OpenDialogOptions = {
      title: 'Create the collection inside this folder',
      defaultPath: typeof defaultPath === 'string' ? defaultPath : undefined,
      properties: ['openDirectory', 'createDirectory'],
    };
    const win = getWindow();
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths[0]) return null;
    const dir = path.resolve(res.filePaths[0]);
    importParents.add(dir);
    return dir;
  });

  handle(IPC.importCommit, async (_e, id: string, target: ImportTarget): Promise<ImportOutcome> => {
    const results = pendingImports.get(id);
    if (!results) throw new Error('This import has expired. Pick the files again.');
    const environments = results.flatMap((r) => r.environments);
    const imported = results.find((r) => r.collection)?.collection;
    const bundle = results.find((r) => r.bundle)?.bundle;

    if (target.kind === 'update') {
      if (!imported) throw new Error('Only a Postman collection or an OpenAPI/Swagger file can update a collection.');
      const root = checkRoot(target.root);
      const res = await updateImportedCollection(root, imported, environments);
      pendingImports.delete(id);
      await stores.get(root)?.reload();
      const n = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
      const parts = [`${n(res.updated.requests, 'request')} updated`, `${n(res.requests, 'request')} added`];
      if (res.folders) parts.push(`${n(res.folders, 'folder')} added`);
      if (res.examples) parts.push(`${n(res.examples, 'example')} added`);
      if (res.environments.length) parts.push(`environments added: ${res.environments.join(', ')}`);
      return { root, skipped: res.warnings, message: `Updated: ${parts.join(', ')}`, notInSource: res.notInSource };
    }

    if (target.kind === 'environments') {
      if (imported || bundle) throw new Error('These files contain a collection; import it as a new collection.');
      const root = checkRoot(target.root);
      await addEnvironments(root, environments);
      pendingImports.delete(id);
      await stores.get(root)?.reload();
      return { root, skipped: [] };
    }

    if (!imported && !bundle) throw new Error('These files only contain environments. Open a collection first, then import them into it.');
    const parent = path.resolve(String(target.parentDir));
    if (!importParents.has(parent)) throw new Error('Choose the destination folder with the Change… button.');
    // Never touch an existing folder: pick "name", "name-2", ... whichever is free.
    const base = slugify(bundle ? bundle.name : imported!.name);
    let dir = path.join(parent, base);
    for (let i = 2; existsSync(dir); i++) dir = path.join(parent, `${base}-${i}`);
    let skipped: string[];
    if (bundle) {
      // Our own format: the files are written back as they were exported.
      skipped = (await writeBundle(dir, bundle)).warnings;
      if (environments.length) await addEnvironments(dir, environments);
    } else {
      skipped = (await writeImportedCollection(dir, imported!, environments)).warnings;
    }
    pendingImports.delete(id);
    return { root: allowRoot(dir), skipped };
  });
  handle(IPC.collectionExport, async (_e, root: string, opts: BundleOptions) => {
    const r = checkRoot(root);
    const col = await (await storeFor(r)).reload();
    const { bundle, summary } = await exportBundle(col, {
      folder: typeof opts?.folder === 'string' && opts.folder ? opts.folder : undefined,
      environments: Array.isArray(opts?.environments) ? opts.environments.map(String) : [],
      includeExamples: opts?.includeExamples !== false,
    });
    const dialogOpts: Electron.SaveDialogOptions = {
      title: 'Export collection',
      defaultPath: path.join(app.getPath('documents'), bundleFileName(bundle.name)),
      filters: [{ name: 'apitest bundle', extensions: ['json'] }],
    };
    const win = getWindow();
    const res = win ? await dialog.showSaveDialog(win, dialogOpts) : await dialog.showSaveDialog(dialogOpts);
    if (res.canceled || !res.filePath) return null;
    await writeFile(res.filePath, JSON.stringify(bundle, null, 2) + '\n', 'utf8');
    return { file: res.filePath, summary };
  });

  handle(IPC.curlExport, async (_e, req: ResolvedRequest) => toCurl(req));
  handle(IPC.clipboardWrite, async (_e, text: string) => clipboard.writeText(String(text)));

  handle(IPC.historyList, () => listHistory());
  handle(IPC.historyGet, async (_e, id: string) => (await getHistoryEntry(String(id))) ?? null);
  handle(IPC.historyClear, () => clearHistory());
}

export function stopAll(): void {
  live?.stop();
  for (const c of runs.values()) c.abort();
  for (const s of stores.values()) void s.close();
}
