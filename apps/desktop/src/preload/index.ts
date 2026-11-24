import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type DesktopApi, type RunEvent, type SyncEvent } from '../shared/ipc.js';

const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, payload: T) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// Only these typed calls are exposed; the renderer never gets ipcRenderer itself.
const api: DesktopApi = {
  openCollectionDialog: () => invoke(IPC.collectionOpen),
  createCollection: (root) => invoke(IPC.collectionCreate, root),
  createSampleCollection: () => invoke(IPC.collectionCreateSample),
  removeRecent: (root) => invoke(IPC.recentRemove, root),
  updateOnboarding: (patch) => invoke(IPC.onboardingUpdate, patch),
  loadCollection: (root) => invoke(IPC.collectionLoad, root),
  onCollectionChanged: (cb) => subscribe<string>(IPC.collectionChanged, cb),
  exportCollection: (root, opts) => invoke(IPC.collectionExport, root, opts),

  saveRequest: (root, path, def) => invoke(IPC.requestSave, root, path, def),
  createRequest: (root, folder, def) => invoke(IPC.requestCreate, root, folder, def),
  deleteItem: (root, path) => invoke(IPC.requestDelete, root, path),
  duplicateRequest: (root, path) => invoke(IPC.requestDuplicate, root, path),
  renameItem: (root, path, name) => invoke(IPC.itemRename, root, path, name),
  createFolder: (root, parent, name) => invoke(IPC.folderCreate, root, parent, name),
  moveItem: (root, path, newParent) => invoke(IPC.itemMove, root, path, newParent),

  sendRequest: (args) => invoke(IPC.requestSend, args),
  getSessionVars: (root) => invoke(IPC.sessionVars, root),
  clearSessionVars: (root) => invoke(IPC.sessionClear, root),

  startRun: (args) => invoke(IPC.runStart, args),
  stopRun: (runId) => invoke(IPC.runStop, runId),
  onRunEvent: (cb) => subscribe<RunEvent>(IPC.runEvent, cb),
  exportReport: (root, summary, format) => invoke(IPC.reportExport, root, summary, format),
  pickDataFile: (root) => invoke(IPC.dataPick, root),

  saveEnvironment: (root, env) => invoke(IPC.envSave, root, env),
  deleteEnvironment: (root, id) => invoke(IPC.envDelete, root, id),
  getLocalState: (root) => invoke(IPC.localGet, root),
  saveCollectionVariables: (root, variables) => invoke(IPC.collectionVariablesSave, root, variables),
  getGlobals: () => invoke(IPC.globalsGet),
  saveGlobals: (globals) => invoke(IPC.globalsSave, globals),
  setLocalState: (root, patch) => invoke(IPC.localSet, root, patch),

  importCurl: (command) => invoke(IPC.curlImport, command),
  pickImportFiles: (openRoot) => invoke(IPC.importPick, openRoot),
  chooseImportFolder: (defaultPath) => invoke(IPC.importChooseFolder, defaultPath),
  commitImport: (id, target) => invoke(IPC.importCommit, id, target),
  toCurl: (request) => invoke(IPC.curlExport, request),
  copyText: (text) => invoke(IPC.clipboardWrite, text),

  listHistory: () => invoke(IPC.historyList),
  getHistoryEntry: (id) => invoke(IPC.historyGet, id),
  getLastResponse: (root, requestId) => invoke(IPC.responseLast, root, requestId),
  saveResponseBody: (source) => invoke(IPC.responseSaveBody, source),
  saveExample: (root, requestId, responseId, name) => invoke(IPC.exampleSave, root, requestId, responseId, name),
  getExample: (root, requestId, exampleId) => invoke(IPC.exampleGet, root, requestId, exampleId),
  deleteExample: (root, requestId, exampleId) => invoke(IPC.exampleDelete, root, requestId, exampleId),
  clearHistory: () => invoke(IPC.historyClear),

  getSettings: () => invoke(IPC.settingsGet),
  saveNetworkSettings: (network) => invoke(IPC.networkSave, network),
  pickFile: (kind) => invoke(IPC.filePick, kind),

  getTokenStatus: (args) => invoke(IPC.oauthStatus, args),
  getNewToken: (args) => invoke(IPC.oauthGetToken, args),
  clearToken: (args) => invoke(IPC.oauthClear, args),

  listCookies: (root, environment) => invoke(IPC.cookiesList, root, environment),
  putCookie: (root, environment, cookie) => invoke(IPC.cookiesPut, root, environment, cookie),
  deleteCookie: (root, environment, cookie) => invoke(IPC.cookiesDelete, root, environment, cookie),
  clearCookies: (root, environment) => invoke(IPC.cookiesClear, root, environment),

  generateSnippet: (args) => invoke(IPC.snippetGenerate, args),

  saveFolderSettings: (root, path, settings) => invoke(IPC.folderSettingsSave, root, path, settings),
  saveCollectionSettings: (root, settings) => invoke(IPC.collectionSettingsSave, root, settings),

  getAccount: () => invoke(IPC.accountGet),
  setAccountServer: (server) => invoke(IPC.accountSetServer, server),
  signIn: (email, password) => invoke(IPC.accountSignIn, email, password),
  register: (input) => invoke(IPC.accountRegister, input),
  signInWithProvider: (provider) => invoke(IPC.accountProviderSignIn, provider),
  cancelSignIn: () => invoke(IPC.accountCancelSignIn),
  signOut: () => invoke(IPC.accountSignOut),

  listWorkspaces: () => invoke(IPC.workspacesList),
  getWorkspace: (id) => invoke(IPC.workspaceGet, id),
  createWorkspace: (name) => invoke(IPC.workspaceCreate, name),
  joinWorkspace: (link) => invoke(IPC.workspaceJoin, link),
  inviteToWorkspace: (workspaceId, email, role) => invoke(IPC.workspaceInvite, workspaceId, email, role),
  withdrawInvitation: (workspaceId, invitationId) => invoke(IPC.workspaceInvitationWithdraw, workspaceId, invitationId),
  setMemberRole: (workspaceId, userId, role) => invoke(IPC.workspaceMemberRole, workspaceId, userId, role),
  removeMember: (workspaceId, userId) => invoke(IPC.workspaceMemberRemove, workspaceId, userId),
  uploadToWorkspace: (root, workspaceId, force) => invoke(IPC.workspaceUpload, root, workspaceId, force),
  openWorkspaceCollection: (workspaceId, collectionId) => invoke(IPC.workspaceOpenCollection, workspaceId, collectionId),
  syncStatus: (root) => invoke(IPC.syncStatus, root),
  pullFromWorkspace: (root, force) => invoke(IPC.syncPull, root, force),
  moveToWorkspace: (root, workspaceId) => invoke(IPC.workspaceMove, root, workspaceId),
  listShared: () => invoke(IPC.sharedList),
  openShared: (workspaceId, collectionId) => invoke(IPC.sharedOpen, workspaceId, collectionId),
  setViewing: (root, itemId) => invoke(IPC.presenceView, root, itemId),
  listTeamRuns: (root) => invoke(IPC.runsList, root),
  getTeamRun: (root, runId) => invoke(IPC.runsGet, root, runId),
  unlinkCollection: (root, remove) => invoke(IPC.workspaceUnlink, root, remove),
  gitStatus: (root) => invoke(IPC.gitStatus, root),
  checkBeforeCommit: (root) => invoke(IPC.gitCheck, root),
  onGitChanged: (cb) => subscribe<string>(IPC.gitChanged, cb),
  onSyncEvent: (cb) => subscribe<SyncEvent>(IPC.syncEvent, cb),
  acquireLock: (root, itemId) => invoke(IPC.lockAcquire, root, itemId),
  releaseLock: (root, itemId) => invoke(IPC.lockRelease, root, itemId),
};

contextBridge.exposeInMainWorld('api', api);
