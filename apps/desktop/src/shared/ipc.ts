import type {
  Auth,
  CookieInfo,
  OAuth2Auth,
  ScriptSet,
  SnippetLanguage,
  Collection,
  Environment,
  EnvironmentInput,
  LocalState,
  LocalStatePatch,
  BundleSummary,
  Variable,
  RequestDef,
  RequestResult,
  ResolvedRequest,
  RetryPolicy,
  RunSummary,
  SavedExample,
  TeamRun,
  GitStatus,
  SharedCheck,
} from '@apitest/core';

/** Channel names. Request/response channels use ipcMain.handle; events use webContents.send. */
export const IPC = {
  collectionOpen: 'collection:open',
  collectionCreate: 'collection:create',
  collectionCreateSample: 'collection:create-sample',
  recentRemove: 'recent:remove',
  onboardingUpdate: 'onboarding:update',
  collectionLoad: 'collection:load',
  collectionChanged: 'collection:changed',
  collectionExport: 'collection:export',
  requestSave: 'request:save',
  requestCreate: 'request:create',
  requestDelete: 'request:delete',
  requestDuplicate: 'request:duplicate',
  itemRename: 'item:rename',
  itemMove: 'item:move',
  folderCreate: 'folder:create',
  requestSend: 'request:send',
  sessionVars: 'session:vars',
  sessionClear: 'session:clear',
  runStart: 'run:start',
  runStop: 'run:stop',
  runEvent: 'run:event',
  reportExport: 'report:export',
  dataPick: 'data:pick',
  envSave: 'env:save',
  envDelete: 'env:delete',
  collectionVariablesSave: 'collection:variables-save',
  globalsGet: 'globals:get',
  globalsSave: 'globals:save',
  localGet: 'local:get',
  localSet: 'local:set',
  curlImport: 'curl:import',
  importPick: 'import:pick',
  importChooseFolder: 'import:choose-folder',
  importCommit: 'import:commit',
  curlExport: 'curl:export',
  clipboardWrite: 'clipboard:write',
  historyList: 'history:list',
  historyGet: 'history:get',
  responseLast: 'response:last',
  responseSaveBody: 'response:save-body',
  exampleSave: 'example:save',
  exampleGet: 'example:get',
  exampleDelete: 'example:delete',
  historyClear: 'history:clear',
  settingsGet: 'settings:get',
  networkSave: 'settings:network-save',
  filePick: 'file:pick',
  oauthStatus: 'oauth:status',
  oauthGetToken: 'oauth:get-token',
  oauthClear: 'oauth:clear',
  cookiesList: 'cookies:list',
  cookiesPut: 'cookies:put',
  cookiesDelete: 'cookies:delete',
  cookiesClear: 'cookies:clear',
  snippetGenerate: 'snippet:generate',
  folderSettingsSave: 'folder:settings-save',
  collectionSettingsSave: 'collection:settings-save',
  accountGet: 'account:get',
  accountSetServer: 'account:set-server',
  accountSignIn: 'account:sign-in',
  accountRegister: 'account:register',
  accountProviderSignIn: 'account:provider-sign-in',
  accountCancelSignIn: 'account:cancel-sign-in',
  accountSignOut: 'account:sign-out',
  workspacesList: 'workspaces:list',
  workspaceGet: 'workspace:get',
  workspaceCreate: 'workspace:create',
  workspaceJoin: 'workspace:join',
  workspaceInvite: 'workspace:invite',
  workspaceInvitationWithdraw: 'workspace:invitation-withdraw',
  workspaceMemberRole: 'workspace:member-role',
  workspaceMemberRemove: 'workspace:member-remove',
  workspaceUpload: 'workspace:upload',
  workspaceOpenCollection: 'workspace:open-collection',
  syncStatus: 'sync:status',
  syncPull: 'sync:pull',
  syncEvent: 'sync:event',
  lockAcquire: 'lock:acquire',
  lockRelease: 'lock:release',
  workspaceMove: 'workspace:move',
  sharedList: 'shared:list',
  sharedOpen: 'shared:open',
  presenceView: 'presence:view',
  runsList: 'runs:list',
  runsGet: 'runs:get',
  workspaceUnlink: 'workspace:unlink',
  gitStatus: 'git:status',
  gitCheck: 'git:check',
  gitChanged: 'git:changed',
} as const;

export type WorkspaceRoleName = 'owner' | 'editor' | 'viewer';

export interface WorkspaceInfo {
  id: string;
  name: string;
  /** Your role in it. */
  role: WorkspaceRoleName;
  createdAt: string;
  /** "My Workspace": only you, never shared (M11c). */
  personal?: boolean;
}

/** What inviting someone did (M11c). */
export interface InviteOutcome {
  email: string;
  /** They have an account with a proven email: a member now, no link needed. */
  added: boolean;
  /** The server emailed them (the invitation, or a notice that they were added). */
  emailed: boolean;
  /** Why the email could not be sent. */
  emailError?: string;
  /** The invitation link, to send by hand when it wasn't emailed. */
  url?: string;
}

/** A collection in the Shared list (M11c). */
export interface SharedCollection {
  id: string;
  name: string;
  updatedAt: string;
  updatedBy?: string;
  /** The folder it was opened into on this computer, if any (still there and still linked). */
  localRoot?: string;
}

/** Your workspaces and their collections, for the Shared list (M11c). */
export interface SharedWorkspace extends WorkspaceInfo {
  collections: SharedCollection[];
  /** Number of members. */
  members: number;
}

export interface WorkspaceDetail {
  workspace: WorkspaceInfo;
  members: { userId: string; email: string; name: string; role: WorkspaceRoleName }[];
  collections: { id: string; name: string; version: number; items: number; updatedAt: string; updatedBy?: string }[];
  /** Open invitations (owners only). */
  invitations: { id: string; email: string; role: WorkspaceRoleName; expiresAt: string }[];
}

/** How a local collection relates to a workspace (from .apitest/sync.json and the server). */
export interface SyncStatus {
  linked: boolean;
  server?: string;
  workspaceId?: string;
  workspaceName?: string;
  role?: WorkspaceRoleName;
  /** The version the local files match. */
  version?: number;
  /** The server's version now (newer than `version` = someone uploaded since). */
  remoteVersion?: number;
  remoteUpdatedBy?: string;
  syncedAt?: string;
  /** Why the status could not be checked (not signed in, offline, removed…). */
  problem?: string;
}

export type PullResult =
  | { ok: true; written: string[]; removed: string[]; status: SyncStatus }
  /** Files were changed here since the last sync: pull again with force to replace them. */
  | { ok: false; reason: 'local_changes'; files: string[]; message: string };

/** Live news about the open collection's workspace (main → window). */
export type SyncEvent =
  | { root: string; kind: 'changed'; version: number; by?: string; name?: string }
  | { root: string; kind: 'deleted'; by?: string }
  | { root: string; kind: 'removed'; reason: string }
  /** Auto-sync wrote the workspace's changes into the folder (M11b). */
  | { root: string; kind: 'applied'; by?: string; files: number }
  /** Auto-sync state: changes here not sent yet, and why. */
  | { root: string; kind: 'state'; pending: number; message?: string; offline?: boolean; viewOnly?: boolean }
  /** Edit locks in the open collection, by item id (M11b): who holds each, and whether it is you. */
  | { root: string; kind: 'locks'; locks: Record<string, { name: string; mine: boolean }> }
  /** Who else has the open shared collection open, and which request (itemId null: none) (M12). */
  | { root: string; kind: 'presence'; viewers: { name: string; itemId: string | null }[] }
  /** Members of the open collection's workspace changed (someone joined, left, or got another role). */
  | { root: string; kind: 'members' }
  /** Someone shared a run of the open collection (M12); without its results. */
  | { root: string; kind: 'run'; run: TeamRun };

export type UploadResult =
  | { ok: true; status: SyncStatus }
  /** Someone uploaded since this folder last synced: upload again with force to replace their version. */
  | { ok: false; reason: 'remote_newer'; message: string };

/** What a sync server offers for sign-in (GET /api/auth/providers). */
export interface ServerSignInOptions {
  password: boolean;
  /** invite: only invited people (and the very first account) can sign up. */
  signup: 'invite' | 'open';
  /** Google, Microsoft, company SSO… */
  oidc: { id: string; name: string }[];
  /** The server emails invitations (M11c). */
  email?: boolean;
}

export interface AccountUser {
  id: string;
  email: string;
  name: string;
}

/** The sync-server account as the UI sees it. The session token stays in the main process. */
export interface AccountInfo {
  server?: string;
  /** The company server built into this app (M11c), if any. */
  defaultServer?: string;
  user?: AccountUser;
  options?: ServerSignInOptions;
  /** A browser sign-in is waiting for the person to finish it. */
  signingIn: boolean;
  /** Signed in, but the server can't be reached right now. */
  offline?: boolean;
  error?: string;
}

export interface OpenResult {
  root: string;
  /** False when the folder has no collection.yaml yet. */
  isCollection: boolean;
}

export interface SendArgs {
  root: string;
  /** Id of the saved request, so its last response can be cached. */
  requestId?: string;
  /** The request as currently edited (may be unsaved). */
  def: RequestDef;
  path?: string;
  environment?: string;
}

export interface RunArgs {
  /** Chosen by the renderer so it can match events that arrive before startRun resolves. */
  runId: string;
  root: string;
  environment?: string;
  folder?: string;
  bail?: boolean;
  delayMs?: number;
  /** A data file chosen with pickDataFile (the main process refuses any other path). */
  dataFile?: string;
  /** Default: the number of data rows, else 1. */
  iterations?: number;
  /** For requests without their own retries setting. */
  retries?: RetryPolicy;
  /** Only these request paths (re-run failed). */
  only?: string[];
  /** Share the result with the collection's workspace (M12 team runs), when it is shared. */
  share?: boolean;
}

/** A data file picked for a data-driven run. */
export interface DataFileInfo {
  path: string;
  name: string;
  rows: number;
  columns: string[];
  /** The first few rows, for a preview. */
  preview: Record<string, string>[];
}

export type ReportFormat = 'junit' | 'json' | 'html';

export type RunEvent =
  | { runId: string; type: 'requestStart'; name: string; path: string; index: number; total: number; iteration?: number }
  | { runId: string; type: 'result'; result: RequestResult; index: number; total: number }
  | { runId: string; type: 'done'; summary: RunSummary; stopped: boolean }
  /** The run was shared with the workspace (M12), or why it could not be. */
  | { runId: string; type: 'shared'; workspaceName?: string; error?: string }
  | { runId: string; type: 'error'; message: string };

export interface HistoryEntry {
  id: string;
  at: string;
  root: string;
  path?: string;
  environment?: string;
  /** The request as sent from the editor, so it can be reopened. Secrets masked. */
  def: RequestDef;
  /** Secrets masked. In the history list the body is left out (see bodyStored). */
  result: RequestResult;
  /** Id of the saved request that was sent, if any. */
  requestId?: string;
  /** The response body is stored separately (history/<id>.body). */
  bodyStored?: boolean;
  /** The body was over 5 MB and was cut. */
  truncated?: boolean;
}

/** Where a response body to save to a file comes from. The first one available is used. */
export interface BodySource {
  /** A response received in this session. */
  responseId?: string;
  historyId?: string;
  /** With requestId: a saved example, or (without exampleId) the request's cached last response. */
  root?: string;
  requestId?: string;
  exampleId?: string;
  /** Request name, for the default file name. */
  name: string;
}

/** What was found in the files picked for import, before anything is written. */
export interface ImportPreview {
  /** Refers to the parsed files kept in the main process until commit. */
  id: string;
  files: { name: string; format: string }[];
  collection?: { name: string; requests: number; folders: number; examples?: number };
  environments: string[];
  warnings: string[];
  /** Where a new collection folder would be created by default. */
  parentDir: string;
  /**
   * How many of the file's requests and folders were imported into the open
   * collection before (same source id). More than 0: it can be updated in place.
   */
  matchesOpen?: number;
}

export type ImportTarget =
  /** Create a new collection folder named after the collection inside `parentDir`. */
  | { kind: 'new'; parentDir: string }
  /** Only environments: add them to an open collection. */
  | { kind: 'environments'; root: string }
  /** Import again into the open collection: update what matches, add the rest, delete nothing. */
  | { kind: 'update'; root: string };

export interface ImportOutcome {
  root: string;
  skipped: string[];
  /** For updates: what changed, in a sentence. */
  message?: string;
  /** For updates: items imported before that are no longer in the file. */
  notInSource?: string[];
}

/** A client certificate sent to one host: a .pfx/.p12 file, or PEM certificate and key files. */
export interface ClientCertSetting {
  /** api.example.com, api.example.com:8443, *.example.com, or * for every host. */
  host: string;
  certFile: string;
  /** PEM only. */
  keyFile?: string;
  passphrase?: string;
}

/** Settings → Network: this machine only (settings.json), never in a collection. */
export interface AppNetworkSettings {
  /** system: the OS proxy (PAC scripts included); custom: proxyUrl; none: direct. */
  proxyMode: 'none' | 'system' | 'custom';
  proxyUrl: string;
  /** Comma-separated hosts that skip the proxy (*.example.com, .example.com, localhost). */
  noProxy: string;
  /** Requests can override it (request Settings tab). */
  verifyTls: boolean;
  /** Extra trusted CA certificates (PEM files), on top of the built-in ones. */
  caFiles: string[];
  clientCerts: ClientCertSetting[];
}

/** First-run "Getting started" checklist: which steps were done, or dismissed. */
export interface OnboardingState {
  environment?: boolean;
  sent?: boolean;
  saved?: boolean;
  ran?: boolean;
  dismissed?: boolean;
}

export interface Settings {
  lastCollection?: string;
  /** Collections opened before, most recent first (at most 8). Missing folders are left out when read. */
  recentCollections?: string[];
  onboarding?: OnboardingState;
  /** Global variables: this machine only, apply to every collection, lowest priority. */
  globals?: Variable[];
  network?: AppNetworkSettings;
  /** Where shared collections were opened on this computer: "<server> <workspace id> <collection id>" → folder (M11c). */
  sharedFolders?: Record<string, string>;
}

/** The OAuth 2.0 token cached for an auth setup (never the token itself). */
export interface TokenStatus {
  hasToken: boolean;
  /** Valid and not about to expire. */
  fresh: boolean;
  expiresAt?: number;
  obtainedAt?: number;
  scope?: string;
  /** It came with a refresh token. */
  refreshable: boolean;
}

/** Which OAuth 2.0 setup: the auth as edited ({{variables}} are resolved with the environment). */
export interface OAuthArgs {
  root: string;
  auth: OAuth2Auth;
  environment?: string;
  /** The request or folder the auth belongs to, so its folders' variables resolve too. */
  path?: string;
}

export interface SnippetArgs extends SendArgs {
  language: SnippetLanguage;
  /** Show secret values instead of masking them (the eye toggle). */
  reveal?: boolean;
}

export type FileKind = 'certificate' | 'key' | 'ca';

/** What a folder page or the collection page edits: description, variables, auth and scripts for everything inside. */
export interface ItemSettings {
  description?: string;
  /** Shared values; secret values go to local state, never the file. */
  variables: Variable[];
  auth?: Auth;
  scripts?: ScriptSet;
}

export interface DesktopApi {
  openCollectionDialog(): Promise<OpenResult | null>;
  createCollection(root: string): Promise<Collection>;
  /** Asks where to put it, then writes the sample collection there. Returns its root, or null if cancelled. */
  createSampleCollection(): Promise<string | null>;
  /** Forgets a collection in the welcome screen's recent list. */
  removeRecent(root: string): Promise<void>;
  /** Marks steps of the first-run checklist as done (or dismisses it). */
  updateOnboarding(patch: OnboardingState): Promise<void>;
  loadCollection(root: string): Promise<Collection>;
  onCollectionChanged(cb: (root: string) => void): () => void;
  /**
   * Exports the collection (or one folder) as an apitest bundle: asks where to save it.
   * Secrets and local values are never included. Returns null if cancelled.
   */
  exportCollection(root: string, opts: { folder?: string; environments: string[]; includeExamples: boolean }): Promise<{ file: string; summary: BundleSummary } | null>;

  saveRequest(root: string, path: string, def: RequestDef): Promise<void>;
  /** Creates a new request file in `folder` ('' for the root). Returns its path. */
  createRequest(root: string, folder: string, def: RequestDef): Promise<string>;
  /** Moves a request file or folder to the recycle bin. */
  deleteItem(root: string, path: string): Promise<void>;
  duplicateRequest(root: string, path: string): Promise<string>;
  /** Renames a request or folder (display name and file/dir). Returns the new path. */
  renameItem(root: string, path: string, newName: string): Promise<string>;
  createFolder(root: string, parent: string, name: string): Promise<string>;
  /** Moves a request or folder into another folder ('' for the root). Its id is kept. */
  moveItem(root: string, path: string, newParent: string): Promise<void>;

  sendRequest(args: SendArgs): Promise<RequestResult>;
  /** Values extracted by single sends in this session (the runtime scope). */
  getSessionVars(root: string): Promise<Record<string, unknown>>;
  clearSessionVars(root: string): Promise<void>;

  startRun(args: RunArgs): Promise<void>;
  stopRun(runId: string): Promise<void>;
  onRunEvent(cb: (e: RunEvent) => void): () => void;
  /** Shows a save dialog. Returns the written file, or null if cancelled. */
  exportReport(root: string, summary: RunSummary, format: ReportFormat): Promise<string | null>;
  /** Shows an open dialog for a CSV or JSON data file and reads it. Null if cancelled. */
  pickDataFile(root: string): Promise<DataFileInfo | null>;

  /** Saves an environment (new if it has no id). Secret values go to local state, never the file. */
  saveEnvironment(root: string, env: EnvironmentInput): Promise<Environment>;
  deleteEnvironment(root: string, id: string): Promise<void>;
  /** This machine's values for the collection (.apitest/local.yaml). */
  getLocalState(root: string): Promise<LocalState>;
  /** Writes the shared collection variables (collection.yaml). Secret values go to local state. */
  saveCollectionVariables(root: string, variables: Variable[]): Promise<void>;
  getGlobals(): Promise<Variable[]>;
  saveGlobals(globals: Variable[]): Promise<void>;
  setLocalState(root: string, patch: LocalStatePatch): Promise<LocalState>;

  importCurl(command: string): Promise<RequestDef>;
  /** Asks for Postman / OpenAPI / Swagger files and parses them. Null if cancelled. */
  /** `openRoot`: the open collection, to tell whether the file can update it. */
  pickImportFiles(openRoot?: string): Promise<ImportPreview | null>;
  chooseImportFolder(defaultPath: string): Promise<string | null>;
  /** Writes the import. Returns the collection root to open, and requests that could not be written. */
  commitImport(id: string, target: ImportTarget): Promise<ImportOutcome>;
  toCurl(request: ResolvedRequest): Promise<string>;
  copyText(text: string): Promise<void>;

  /** The last 500 sends, newest first, without response bodies. */
  listHistory(): Promise<HistoryEntry[]>;
  /** One history entry with its response body. */
  getHistoryEntry(id: string): Promise<HistoryEntry | null>;
  /** The last response received for a saved request (kept in .apitest/cache), or null. */
  getLastResponse(root: string, requestId: string): Promise<RequestResult | null>;
  /** Asks where to save, then writes the body exactly as received. Returns the file, or null if cancelled. */
  saveResponseBody(source: BodySource): Promise<string | null>;
  /** Saves a response received in this session as a named example of a request. Returns its id. */
  saveExample(root: string, requestId: string, responseId: string, name: string): Promise<string>;
  getExample(root: string, requestId: string, exampleId: string): Promise<SavedExample>;
  deleteExample(root: string, requestId: string, exampleId: string): Promise<void>;
  clearHistory(): Promise<void>;

  getSettings(): Promise<Settings>;
  saveNetworkSettings(network: AppNetworkSettings): Promise<void>;
  /** Asks for a certificate, key or CA file. Returns its path, or null if cancelled. */
  pickFile(kind: FileKind): Promise<string | null>;

  getTokenStatus(args: OAuthArgs): Promise<TokenStatus>;
  /** Fetches a new token now (authorization code: opens the sign-in window). */
  getNewToken(args: OAuthArgs): Promise<TokenStatus>;
  clearToken(args: OAuthArgs): Promise<void>;

  /** The environment's cookie jar (this machine only, .apitest/cookies.json). */
  listCookies(root: string, environment?: string): Promise<CookieInfo[]>;
  putCookie(root: string, environment: string | undefined, cookie: CookieInfo): Promise<void>;
  deleteCookie(root: string, environment: string | undefined, cookie: Pick<CookieInfo, 'domain' | 'path' | 'name'>): Promise<void>;
  clearCookies(root: string, environment?: string): Promise<void>;

  /** Code that sends the request as edited (scripts are not run). Secrets masked unless `reveal`. */
  generateSnippet(args: SnippetArgs): Promise<string>;

  /** Writes a folder's folder.yaml: description, variables, auth and scripts. */
  saveFolderSettings(root: string, path: string, settings: ItemSettings): Promise<void>;
  /** Writes the collection's description, variables, auth and scripts (collection.yaml). */
  saveCollectionSettings(root: string, settings: ItemSettings): Promise<void>;

  /** Sync server account (M11). The session token never leaves the main process. */
  getAccount(): Promise<AccountInfo>;
  /** Checks the server is reachable and remembers it. Changing it signs out. */
  setAccountServer(server: string): Promise<AccountInfo>;
  signIn(email: string, password: string): Promise<AccountInfo>;
  /** Creates an account (the first one on a server, an invited person, or anyone on an open server). */
  register(input: { email: string; password: string; name?: string; invitation?: string }): Promise<AccountInfo>;
  /** Opens the system browser at the provider (e.g. Google) and resolves when the sign-in is finished. */
  signInWithProvider(provider: string): Promise<AccountInfo>;
  cancelSignIn(): Promise<void>;
  signOut(): Promise<AccountInfo>;

  /** Workspaces of the signed-in account (M11). */
  listWorkspaces(): Promise<WorkspaceInfo[]>;
  getWorkspace(id: string): Promise<WorkspaceDetail>;
  createWorkspace(name: string): Promise<WorkspaceInfo>;
  /** Accepts an invitation link for the signed-in account. */
  joinWorkspace(link: string): Promise<WorkspaceInfo>;
  /** Owners: invites an email address. Proven accounts are added at once; others get an invitation (emailed when the server can). */
  inviteToWorkspace(workspaceId: string, email: string, role: WorkspaceRoleName): Promise<InviteOutcome>;
  withdrawInvitation(workspaceId: string, invitationId: string): Promise<void>;
  setMemberRole(workspaceId: string, userId: string, role: WorkspaceRoleName): Promise<void>;
  /** Removes a member (owners), or leaves (your own id). */
  removeMember(workspaceId: string, userId: string): Promise<void>;
  /** Uploads the saved collection to a workspace. `force` replaces a newer version someone else uploaded. */
  uploadToWorkspace(root: string, workspaceId: string, force?: boolean): Promise<UploadResult>;
  /** Asks for a parent folder, downloads the collection into a new folder there and links it. Returns its root, or null if cancelled. */
  openWorkspaceCollection(workspaceId: string, collectionId: string): Promise<string | null>;
  syncStatus(root: string): Promise<SyncStatus>;
  /** Reload: brings the workspace's version into the folder. `force` replaces files changed here since the last sync. */
  pullFromWorkspace(root: string, force?: boolean): Promise<PullResult>;
  /** Someone else uploaded, deleted the collection, or removed you (for the open collection). */
  onSyncEvent(cb: (e: SyncEvent) => void): () => void;
  /** Takes the edit lock on a request of the open shared collection. Not ok: someone else is editing it. */
  acquireLock(root: string, itemId: string): Promise<{ ok: true } | { ok: false; holder: string }>;
  releaseLock(root: string, itemId: string): Promise<void>;
  /** Moves the open collection from its workspace (e.g. My Workspace) to another one; same ids, the folder is relinked (M11c). */
  moveToWorkspace(root: string, workspaceId: string): Promise<SyncStatus>;
  /** Your workspaces with their collections, and where each was opened on this computer (M11c). */
  listShared(): Promise<SharedWorkspace[]>;
  /** Opens a shared collection: its folder here, or downloads it into Documents/apitest/<workspace>/ the first time. Returns the root. */
  openShared(workspaceId: string, collectionId: string): Promise<string>;
  /** What the window shows now: a request of the open collection, or none (M12 presence). */
  setViewing(root: string, itemId: string | null): Promise<void>;
  /** Team runs of the open shared collection, newest first, without results (M12). */
  listTeamRuns(root: string): Promise<TeamRun[]>;
  /** One team run with its results. */
  getTeamRun(root: string, runId: string): Promise<TeamRun>;
  /** Stop sharing (M12): unlinks the folder (files stay, same ids); `remove` also deletes it from the workspace. */
  unlinkCollection(root: string, remove: boolean): Promise<void>;
  /** M9: the collection's git state (read-only; the app never commits, pulls or pushes). */
  gitStatus(root: string): Promise<GitStatus>;
  /** M9: the commit check: nothing local (values, secrets, tokens, .apitest/) would be committed. */
  checkBeforeCommit(root: string): Promise<SharedCheck>;
  /** Git work done outside the app (commit, checkout, pull) for the collection in the window. */
  onGitChanged(cb: (root: string) => void): () => void;
}
