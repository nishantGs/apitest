import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CONFLICT_MESSAGE, type Collection, type CollectionItem, type FolderItem, type GitStatus, type RequestDef, type RequestItem, type RequestResult, type Variable } from '@apitest/core';
import type { AccountInfo, SyncEvent, SyncStatus, HistoryEntry, ImportOutcome, ImportPreview, ImportTarget, OnboardingState } from '@shared/ipc';
import { Sidebar, type TreeAction } from './components/Sidebar';
import { RequestEditor } from './components/RequestEditor';
import { ResponseViewer } from './components/ResponseViewer';
import { VariablesEditor } from './components/VariablesEditor';
import { RunnerPanel } from './components/RunnerPanel';
import { HistoryPanel } from './components/HistoryPanel';
import { CurlImport } from './components/CurlImport';
import { ImportDialog } from './components/ImportDialog';
import { TabBar } from './components/TabBar';
import { QuickOpen } from './components/QuickOpen';
import { MoveDialog } from './components/MoveDialog';
import { ExampleViewer } from './components/ExampleViewer';
import { ExportDialog } from './components/ExportDialog';
import { PromptDialog, type PromptState } from './components/Modal';
import { SnippetDialog } from './components/SnippetDialog';
import { CookiesDialog } from './components/CookiesDialog';
import { SettingsDialog } from './components/SettingsDialog';
import { AccountDialog } from './components/AccountDialog';
import { WorkspacesDialog } from './components/WorkspacesDialog';
import { ShareDialog } from './components/ShareDialog';
import { SharedPanel } from './components/SharedPanel';
import { GitDialog } from './components/GitDialog';
import { SyncBanner } from './components/SyncBanner';
import { GettingStarted } from './components/GettingStarted';
import { FolderPage } from './components/FolderPage';
import {
  api,
  draftKey,
  errorMessage,
  findRequest,
  findRequestById,
  fromDraft,
  newRequest,
  parentPath,
  sameRequest,
  storageGet,
  storageSet,
  toDraft,
} from './lib/util';
import {
  isDirty,
  isPage,
  newPageTab,
  newTab,
  nextInstance,
  pageDraft,
  pageDraftKey,
  pageKey,
  tabName,
  type AnyTab,
  type PageDraft,
  type PageTab,
  type Tab,
} from './lib/tabs';
import { localPatch, toVariables, usedRows } from './lib/var-rows';
import { useTheme, type ThemePref } from './lib/theme';
import { buildVarLookup, VariablesContext } from './lib/vars';

type View = 'request' | 'runner' | 'history';
type MoveState = { path: string; name: string; isFolder: boolean };
type SnippetState = { def: RequestDef; path?: string; requestId?: string };

/** A folder by path or by id. */
function findFolder(items: CollectionItem[], match: (f: FolderItem) => boolean): FolderItem | undefined {
  for (const it of items) {
    if (it.kind !== 'folder') continue;
    if (match(it)) return it;
    const inner = findFolder(it.items, match);
    if (inner) return inner;
  }
  return undefined;
}
const folderAt = (items: CollectionItem[], path: string) => findFolder(items, (f) => f.path === path);
const folderById = (items: CollectionItem[], id: string) => findFolder(items, (f) => f.id === id);

const THEME_NEXT: Record<ThemePref, ThemePref> = { system: 'light', light: 'dark', dark: 'system' };
const THEME_LABEL: Record<ThemePref, string> = { system: '◐ System', light: '☀ Light', dark: '☾ Dark' };

export function App() {
  const [collection, setCollection] = useState<Collection | null>(null);
  /** Id of the selected environment (stored in the collection's local state). */
  const [envId, setEnvId] = useState<string | undefined>();
  /** Open tabs: requests, and folder or collection pages. */
  const [tabs, setTabs] = useState<AnyTab[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [view, setView] = useState<View>('request');
  const [runFolder, setRunFolder] = useState<{ folder: string; nonce: number } | null>(null);
  const [historyKey, setHistoryKey] = useState(0);
  // First run: recent collections on the welcome screen, and the Getting started checklist.
  const [recent, setRecent] = useState<string[]>([]);
  const [onboarding, setOnboarding] = useState<OnboardingState | null>(null);
  const onboardingRef = useRef<OnboardingState>({});
  /** Ticks off a Getting started step (once; saved in settings.json). */
  const markStep = useCallback((step: Exclude<keyof OnboardingState, 'dismissed'>) => {
    if (onboardingRef.current[step]) return;
    onboardingRef.current = { ...onboardingRef.current, [step]: true };
    setOnboarding(onboardingRef.current);
    void api.updateOnboarding({ [step]: true }).catch(() => undefined);
  }, []);
  const dismissOnboarding = () => {
    onboardingRef.current = { ...onboardingRef.current, dismissed: true };
    setOnboarding(onboardingRef.current);
    void api.updateOnboarding({ dismissed: true }).catch(() => undefined);
  };
  const [modal, setModal] = useState<'env' | 'curl' | 'quick' | 'cookies' | 'settings' | 'account' | 'workspaces' | 'share' | 'git' | null>(null);
  /** The open collection's git state (M9; read-only). */
  const [git, setGit] = useState<GitStatus | null>(null);
  /** Goes up when something was shared, moved or joined: the Shared list loads again (M11c). */
  const [sharedKey, setSharedKey] = useState(0);
  /** The sync-server account (who is signed in where); the token stays in the main process. */
  const [account, setAccount] = useState<AccountInfo | null>(null);
  /** Whether the open collection is shared in a workspace (.apitest/sync.json + the server). */
  const [sync, setSync] = useState<SyncStatus | null>(null);
  /** Someone else changed the open collection's workspace (shown until reloaded or dismissed). */
  const [syncNews, setSyncNews] = useState<SyncEvent | null>(null);
  /** Auto-sync: changes here not shared yet, and why (M11b). */
  const [syncPending, setSyncPending] = useState<Extract<SyncEvent, { kind: 'state' }> | null>(null);
  /** Edit locks in the open shared collection: request id → holder (M11b). */
  const [locks, setLocks] = useState<Record<string, { name: string; mine: boolean }>>({});
  /** Who else has the open shared collection open, and which request (M12 presence). */
  const [viewers, setViewers] = useState<{ name: string; itemId: string | null }[]>([]);
  /** Goes up when someone shares a run of the open collection: the runner's Team runs reload (M12). */
  const [teamRunsKey, setTeamRunsKey] = useState(0);
  /** Requests we asked to lock (held, or refused: then retried once the holder lets go). */
  const lockAsked = useRef(new Map<string, 'held' | 'denied'>());
  const [snippetFor, setSnippetFor] = useState<SnippetState | null>(null);
  const [moving, setMoving] = useState<MoveState | null>(null);
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const [importMenu, setImportMenu] = useState(false);
  const [prompt, setPrompt] = useState<PromptState | null>(null);
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(null);
  const [startupDone, setStartupDone] = useState(false);
  const { pref: themePref, setPref: setThemePref } = useTheme();
  /** Global variables (this machine, from the app settings). */
  const [globals, setGlobals] = useState<Variable[]>([]);
  /** Values extracted by sends in this session, for highlighting and hover. */
  const [sessionVars, setSessionVars] = useState<Record<string, unknown>>({});

  // What {{variables}} resolve to right now, for the open request or folder (its folders' variables count).
  const activePath = tabs.find((t) => t.key === activeKey)?.path;
  const varLookup = useMemo(
    () => buildVarLookup({ collection, envId, globals, session: sessionVars, path: activePath }),
    [collection, envId, globals, sessionVars, activePath],
  );

  const refreshSession = useCallback(async (root?: string) => {
    if (!root) return;
    setSessionVars(await api.getSessionVars(root).catch(() => ({})));
  }, []);

  useEffect(() => {
    void api.getGlobals().then(setGlobals).catch(() => undefined);
    void api.getAccount().then(setAccount).catch(() => undefined);
  }, []);

  // Is the open collection shared in a workspace? Checked when it opens and when the account changes.
  const openRoot = collection?.root;
  const accountUserId = account?.user?.id;
  useEffect(() => {
    setSync(null);
    setSyncNews(null);
    setSyncPending(null);
    setLocks({});
    setViewers([]);
    lockAsked.current.clear();
    if (!openRoot) return;
    let live = true;
    void api
      .syncStatus(openRoot)
      .then((s) => live && setSync(s))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [openRoot, accountUserId]);

  // Refs for async code that must see the latest state.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(activeKey);
  activeRef.current = activeKey;

  /**
   * Every change to the tab list goes through here. The ref is updated at once,
   * so code that runs before the next render (a reload from the file watcher,
   * a send finishing) never rebuilds the tabs from a stale list and drops a tab.
   */
  const changeTabs = useCallback((fn: (ts: AnyTab[]) => AnyTab[]) => {
    const next = fn(tabsRef.current);
    tabsRef.current = next;
    setTabs(next);
  }, []);
  const setActive = useCallback((key: string | null) => {
    activeRef.current = key;
    setActiveKey(key);
  }, []);
  const rootRef = useRef<string | null>(null);

  const active = tabs.find((t) => t.key === activeKey) ?? null;
  /** The active tab when it is a request. */
  const activeReq = active && !isPage(active) ? active : null;
  const anyDirty = tabs.some(isDirty);

  const notify = useCallback((text: string, error = false) => {
    setToast({ text, error });
    setTimeout(() => setToast((t) => (t?.text === text ? null : t)), error ? 6000 : 2500);
  }, []);

  const ask = (title: string, label: string, initial = '') =>
    new Promise<string | null>((resolve) => setPrompt({ title, label, initial, resolve }));

  /** Changes a request tab (page tabs are left alone). */
  const updateTab = useCallback((key: string, fn: (t: Tab) => Tab) => {
    changeTabs((ts) => ts.map((t) => (t.key === key && !isPage(t) ? fn(t) : t)));
  }, []);
  const updatePage = useCallback((key: string, fn: (t: PageTab) => PageTab) => {
    changeTabs((ts) => ts.map((t) => (t.key === key && isPage(t) ? fn(t) : t)));
  }, []);

  // ----- tabs -----

  const activate = (key: string) => {
    setActive(key);
    setView('request');
  };

  /** Shows a request's remembered last response in its tab, unless the tab already has one. */
  const loadLastResponse = useCallback(
    (root: string, requestId: string) => {
      api
        .getLastResponse(root, requestId)
        .then((result) => {
          if (result) updateTab(requestId, (t) => (t.result || t.sending ? t : { ...t, result, fromCache: true }));
        })
        .catch(() => undefined);
    },
    [updateTab],
  );

  /** Opens a saved request in its tab (or a new one). */
  const openItem = useCallback(
    (item: RequestItem) => {
      const id = item.request.id!;
      if (!tabsRef.current.some((t) => t.key === id)) {
        changeTabs((ts) => [...ts, newTab(toDraft(item.request), { requestId: id, path: item.path })]);
        if (rootRef.current) loadLastResponse(rootRef.current, id);
      }
      setActive(id);
      setView('request');
    },
    [loadLastResponse],
  );

  const openPath = (path: string, col = collection) => {
    const item = col && findRequest(col.items, path);
    if (item) openItem(item);
  };

  const closeTab = (key: string) => {
    const tab = tabsRef.current.find((t) => t.key === key);
    if (!tab) return;
    if (isDirty(tab) && !confirm(`"${tabName(tab)}" has unsaved changes. Close it anyway?`)) return;
    const ts = tabsRef.current;
    const i = ts.findIndex((t) => t.key === key);
    const rest = ts.filter((t) => t.key !== key);
    changeTabs(() => rest);
    if (activeRef.current === key) setActive(rest[Math.min(i, rest.length - 1)]?.key ?? null);
  };

  const cycleTab = (dir: 1 | -1) => {
    const ts = tabsRef.current;
    if (ts.length < 2) return;
    const i = ts.findIndex((t) => t.key === activeRef.current);
    activate(ts[(i + dir + ts.length) % ts.length].key);
  };

  /** True if it's fine to throw away every tab (switching collection). */
  const confirmDiscardAll = () =>
    !tabsRef.current.some(isDirty) || confirm('Some open requests have unsaved changes. Discard them?');

  // Remember open tabs per collection (a per-machine convenience).
  useEffect(() => {
    if (!collection) return;
    const ids = tabs.flatMap((t) => (!isPage(t) && t.requestId ? [t.requestId] : []));
    const pages = tabs.flatMap((t) => (isPage(t) ? [t.folderId ?? 'collection'] : []));
    const keep = active && (isPage(active) || active.requestId) ? active.key : null;
    storageSet(`tabs:${collection.root}`, JSON.stringify({ ids, pages, active: keep }));
  }, [tabs, active, collection]);

  /** Reconciles tabs with a freshly loaded collection: follow renames and moves by id, refresh untouched tabs. */
  const syncTabs = useCallback((col: Collection) => {
    const next = tabsRef.current.flatMap((t): AnyTab[] => {
      if (isPage(t)) {
        // Pages follow their folder by id; a deleted folder closes its page.
        const folder = t.folderId ? folderById(col.items, t.folderId) : undefined;
        if (t.folderId && !folder) return [];
        const moved = { ...t, name: folder?.name ?? col.name, path: folder?.path ?? '' };
        if (isDirty(t)) return [moved];
        const draft = pageDraft(col, folder);
        const key = pageDraftKey(draft);
        return [key === t.savedKey ? moved : { ...moved, draft, savedKey: key, instance: nextInstance() }];
      }
      if (!t.requestId) return [t];
      const item = findRequestById(col.items, t.requestId);
      const dirty = isDirty(t);
      if (!item) {
        // Deleted on disk: close the tab, unless it has edits, which stay as an unsaved tab.
        return dirty ? [{ ...t, requestId: undefined, path: undefined, savedKey: '' }] : [];
      }
      if (dirty || sameRequest(t.draft, item.request)) return [t.path === item.path ? t : { ...t, path: item.path }];
      const draft = toDraft(item.request);
      return [{ ...t, path: item.path, draft, savedKey: draftKey(draft), instance: nextInstance() }];
    });
    changeTabs(() => next);
    if (!next.some((t) => t.key === activeRef.current)) setActive(next[0]?.key ?? null);
  }, []);

  // ----- collection loading -----

  const loadCollection = useCallback(
    async (root: string) => {
      try {
        const col = await api.loadCollection(root);
        setCollection(col);
        setRecent((r) => [col.root, ...r.filter((x) => x !== col.root)].slice(0, 8));
        const activeEnv = col.local.activeEnvironment;
        setEnvId(col.environments.some((e) => e.id === activeEnv) ? activeEnv : col.environments[0]?.id);
        if (rootRef.current !== col.root) {
          // A different collection: restore the tabs it had last time.
          rootRef.current = col.root;
          void refreshSession(col.root);
          let saved: { ids?: string[]; pages?: string[]; active?: string | null } = {};
          try {
            saved = JSON.parse(storageGet(`tabs:${col.root}`) ?? '{}');
          } catch {
            // ignore a corrupt entry
          }
          const restored = (saved.ids ?? [])
            .map((id) => findRequestById(col.items, id))
            .filter((x): x is RequestItem => !!x)
            .map((it): AnyTab => newTab(toDraft(it.request), { requestId: it.request.id, path: it.path }));
          for (const p of saved.pages ?? []) {
            const folder = p === 'collection' ? undefined : folderById(col.items, p);
            if (p === 'collection' || folder) restored.push(newPageTab(col, folder));
          }
          changeTabs(() => restored);
          setActive(restored.find((t) => t.key === saved.active)?.key ?? restored[0]?.key ?? null);
          for (const t of restored) if (!isPage(t)) loadLastResponse(col.root, t.key);
        } else {
          syncTabs(col);
        }
        return col;
      } catch (err) {
        notify(errorMessage(err), true);
        return null;
      }
    },
    [notify, syncTabs, refreshSession, loadLastResponse],
  );

  useEffect(() => {
    void api.getSettings().then(async (s) => {
      setRecent(s.recentCollections ?? []);
      onboardingRef.current = s.onboarding ?? {};
      setOnboarding(onboardingRef.current);
      if (s.lastCollection) await loadCollection(s.lastCollection);
      setStartupDone(true);
    });
  }, [loadCollection]);

  // Files changed on disk (our own saves, an editor, git): reload the tree and reconcile tabs.
  useEffect(
    () =>
      api.onCollectionChanged(async (root) => {
        if (root !== rootRef.current) return;
        const col = await api.loadCollection(root).catch(() => null);
        if (!col || col.root !== rootRef.current) return;
        setCollection(col);
        syncTabs(col);
      }),
    [syncTabs],
  );

  // Live news from the sync server about the open collection (M11).
  useEffect(
    () =>
      api.onSyncEvent((e) => {
        if (e.root !== rootRef.current) return;
        if (e.kind === 'state') {
          setSyncPending(e.pending ? e : null);
          return;
        }
        if (e.kind === 'locks') {
          setLocks(e.locks);
          return;
        }
        if (e.kind === 'presence') {
          setViewers(e.viewers);
          return;
        }
        if (e.kind === 'run') {
          setTeamRunsKey((k) => k + 1);
          return;
        }
        if (e.kind === 'members') {
          setSharedKey((k) => k + 1);
          return;
        }
        if (e.kind === 'applied') {
          // Auto-sync wrote a teammate's changes into the folder; the file watcher reloads the tree.
          notify(`${e.by ? `${e.by}'s changes` : 'Changes from the workspace'} arrived: ${e.files} file${e.files === 1 ? '' : 's'} updated`);
          void api.syncStatus(e.root).then((s) => e.root === rootRef.current && setSync(s)).catch(() => undefined);
          setSyncNews((n) => (n?.kind === 'changed' ? null : n));
          return;
        }
        setSyncNews(e);
        if (e.kind === 'changed') setSync((s) => (s ? { ...s, remoteVersion: e.version, remoteUpdatedBy: e.by } : s));
      }),
    [notify],
  );

  // Edit locks (M11b): a request with unsaved edits in a shared collection is locked for us while it stays
  // unsaved, and released once it is saved or the edits are dropped. (The main process waits a moment before
  // letting go, so the save is sent first; renderer timers are throttled in a background window.)
  useEffect(() => {
    const root = collection?.root;
    if (!root || !sync?.linked) return;
    const editing = new Set(tabs.flatMap((t) => (!isPage(t) && t.requestId && isDirty(t) ? [t.requestId] : [])));
    for (const id of editing) {
      const asked = lockAsked.current.get(id);
      // Refused before: ask again once the other person let go.
      if (asked === 'held' || (asked === 'denied' && locks[id] && !locks[id].mine)) continue;
      lockAsked.current.set(id, 'held');
      void api.acquireLock(root, id).then((res) => {
        if (res.ok) return;
        lockAsked.current.set(id, 'denied');
        notify(`${res.holder} is editing this request. Your edits stay on this computer until they are done.`, true);
      });
    }
    for (const [id, state] of [...lockAsked.current]) {
      if (editing.has(id)) continue;
      lockAsked.current.delete(id);
      if (state === 'held') void api.releaseLock(root, id).catch(() => undefined);
    }
  }, [tabs, sync?.linked, collection?.root, locks, notify]);

  /** Requests someone else is editing: id → their name. */
  // Git (M9): refreshed when the collection opens or reloads (files changed on disk), when git work is done
  // outside the app (main watches .git), and when the window gets the focus. Debounced: a pull changes a lot at once.
  const gitTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const refreshGit = useCallback((root: string | undefined) => {
    clearTimeout(gitTimer.current);
    if (!root) return;
    gitTimer.current = setTimeout(() => {
      void api
        .gitStatus(root)
        .then((st) => root === rootRef.current && setGit(st))
        .catch(() => undefined);
    }, 250);
  }, []);
  useEffect(() => {
    setGit(null);
    refreshGit(openRoot);
  }, [openRoot, refreshGit]);
  useEffect(() => refreshGit(rootRef.current ?? undefined), [collection, refreshGit]);
  useEffect(() => api.onGitChanged((root) => root === rootRef.current && refreshGit(root)), [refreshGit]);
  useEffect(() => {
    const onFocus = () => refreshGit(rootRef.current ?? undefined);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshGit]);
  const gitFiles = useMemo(() => (git?.repo ? Object.fromEntries(git.files.map((f) => [f.path, f.state])) : {}), [git]);
  const conflicts = collection?.errors.filter((e) => e.message === CONFLICT_MESSAGE) ?? [];

  // Presence (M12): tell the server which request this window shows (none while on a page, the runner or history).
  const viewingId = view === 'request' && activeReq?.requestId ? activeReq.requestId : null;
  useEffect(() => {
    if (openRoot) void api.setViewing(openRoot, viewingId).catch(() => undefined);
  }, [openRoot, viewingId, sync?.linked]);
  /** Request id → names of the others viewing it. */
  const viewedBy = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const v of viewers) {
      if (!v.itemId) continue;
      const names = (out[v.itemId] ??= []);
      if (!names.includes(v.name)) names.push(v.name);
    }
    return out;
  }, [viewers]);
  const lockedByOthers = useMemo(() => Object.fromEntries(Object.entries(locks).filter(([, l]) => !l.mine).map(([id, l]) => [id, l.name])), [locks]);

  // An upload or reload that got this folder to (or past) the announced version makes the notice stale.
  useEffect(() => {
    if (syncNews?.kind === 'changed' && sync?.version !== undefined && sync.version >= syncNews.version) setSyncNews(null);
  }, [sync, syncNews]);

  /** Reload from the workspace; the open tabs follow (unsaved edits are kept). */
  const reloadFromWorkspace = async (force: boolean) => {
    const root = rootRef.current!;
    const res = await api.pullFromWorkspace(root, force);
    if (res.ok) {
      setSync(res.status);
      setSyncNews(null);
      const col = await api.loadCollection(root).catch(() => null);
      if (col && col.root === rootRef.current) {
        setCollection(col);
        syncTabs(col);
      }
      const n = res.written.length + res.removed.length;
      notify(n ? `Reloaded from ${res.status.workspaceName}: ${n} file${n === 1 ? '' : 's'} updated` : 'Already up to date');
    }
    return res;
  };

  const openFolder = async () => {
    if (!confirmDiscardAll()) return;
    const res = await api.openCollectionDialog();
    if (!res) return;
    if (!res.isCollection) {
      if (!confirm(`"${res.root}" has no collection.yaml.\n\nCreate a new collection in this folder?`)) return;
      try {
        await api.createCollection(res.root);
      } catch (err) {
        return notify(errorMessage(err), true);
      }
    }
    setView('request');
    await loadCollection(res.root);
  };

  const openRecent = async (root: string) => {
    if (!confirmDiscardAll()) return;
    setView('request');
    if (!(await loadCollection(root))) {
      // Gone or broken: forget it.
      setRecent((r) => r.filter((x) => x !== root));
      void api.removeRecent(root).catch(() => undefined);
    }
  };

  const forgetRecent = (root: string) => {
    setRecent((r) => r.filter((x) => x !== root));
    void api.removeRecent(root).catch(() => undefined);
  };

  const createSample = async () => {
    if (!confirmDiscardAll()) return;
    try {
      const root = await api.createSampleCollection();
      if (!root) return;
      setView('request');
      if (await loadCollection(root)) notify('Sample collection created. Pick the httpbin environment and send a request.');
    } catch (err) {
      notify(errorMessage(err), true);
    }
  };

  const changeEnv = (id?: string) => {
    setEnvId(id);
    if (id) markStep('environment');
    if (collection) api.setLocalState(collection.root, { activeEnvironment: id ?? null }).catch((err) => notify(errorMessage(err), true));
  };

  // ----- saving and sending -----

  const save = useCallback(
    async (key = activeRef.current) => {
      const tab = tabsRef.current.find((t) => t.key === key);
      if (!tab || !collection) return;
      if (isPage(tab)) return savePage(tab);
      let def;
      try {
        def = fromDraft(tab.draft);
      } catch (err) {
        return notify(errorMessage(err), true);
      }
      try {
        if (tab.requestId && tab.path) {
          await api.saveRequest(collection.root, tab.path, { ...def, id: tab.requestId });
          updateTab(tab.key, (t) => ({ ...t, savedKey: draftKey(tab.draft) }));
        } else {
          // First save of an unsaved tab: it becomes a file, and the tab takes its id.
          const path = await api.createRequest(collection.root, '', def);
          const col = await api.loadCollection(collection.root);
          setCollection(col);
          const item = findRequest(col.items, path);
          if (item) {
            const draft = toDraft(item.request);
            const saved: Tab = { ...tab, key: item.request.id!, requestId: item.request.id, path, draft, savedKey: draftKey(draft) };
            changeTabs((ts) => ts.map((t) => (t.key === tab.key ? saved : t)));
            if (activeRef.current === tab.key) setActive(saved.key);
          }
        }
        notify('Saved');
        markStep('saved');
      } catch (err) {
        notify(errorMessage(err), true);
      }
    },
    [collection, notify, updateTab, markStep],
  );

  /** Saves a folder or collection page: the shared file, then this machine's local values. */
  const savePage = async (tab: PageTab) => {
    if (!collection) return;
    const root = collection.root;
    const { rows, error } = usedRows(tab.draft.rows);
    if (error) return notify(error, true);
    const settings = { description: tab.draft.description, variables: toVariables(rows, 'shared'), auth: tab.draft.auth, scripts: tab.draft.scripts };
    try {
      if (tab.folderId) {
        await api.saveFolderSettings(root, tab.path, settings);
        await api.setLocalState(root, { folders: { [tab.folderId]: localPatch(rows, collection.local.folders?.[tab.folderId] ?? {}) } });
      } else {
        await api.saveCollectionSettings(root, settings);
        await api.setLocalState(root, { collection: localPatch(rows, collection.local.collection) });
      }
      const col = await loadCollection(root);
      if (col) {
        // Show what was written (empty rows dropped, names trimmed) as the saved state.
        const folder = tab.folderId ? folderById(col.items, tab.folderId) : undefined;
        const draft = pageDraft(col, folder);
        updatePage(tab.key, (t) => ({ ...t, draft, savedKey: pageDraftKey(draft) }));
      }
      notify('Saved');
    } catch (err) {
      notify(errorMessage(err), true);
    }
  };

  const send = useCallback(
    async (key = activeRef.current) => {
      const tab = tabsRef.current.find((t) => t.key === key);
      if (!tab || isPage(tab) || !collection || tab.sending) return;
      let def;
      try {
        def = fromDraft(tab.draft);
      } catch (err) {
        updateTab(tab.key, (t) => ({ ...t, sendError: errorMessage(err) }));
        return;
      }
      updateTab(tab.key, (t) => ({ ...t, sending: true, sendError: null }));
      // The response lands in the tab that sent it, even if another tab is active by then.
      try {
        const result = await api.sendRequest({ root: collection.root, def, path: tab.path, requestId: tab.requestId, environment: envId });
        updateTab(tab.key, (t) => ({ ...t, result, sending: false, fromCache: false }));
        markStep('sent');
      } catch (err) {
        updateTab(tab.key, (t) => ({ ...t, result: null, sendError: errorMessage(err), sending: false }));
      } finally {
        setHistoryKey((k) => k + 1);
        void refreshSession(collection.root);
        // Scripts may have set globals (at.globals.set).
        void api.getGlobals().then(setGlobals).catch(() => undefined);
      }
    },
    [collection, envId, updateTab, refreshSession, markStep],
  );

  const newRequestIn = async (folder: string) => {
    if (!collection) return;
    const name = await ask('New request', 'Name', 'New request');
    if (!name) return;
    try {
      const path = await api.createRequest(collection.root, folder, newRequest(collection, name));
      const col = await loadCollection(collection.root);
      if (col) openPath(path, col);
    } catch (err) {
      notify(errorMessage(err), true);
    }
  };

  // ----- keyboard shortcuts -----

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || modal || prompt || moving || importPreview || snippetFor) return;
      const k = e.key.toLowerCase();
      if (k === 's') {
        e.preventDefault();
        void save();
      } else if (e.key === 'Enter' && view === 'request') {
        e.preventDefault();
        void send();
      } else if (k === 'w') {
        e.preventDefault();
        if (activeRef.current) closeTab(activeRef.current);
      } else if (e.key === 'Tab') {
        e.preventDefault();
        cycleTab(e.shiftKey ? -1 : 1);
      } else if (k === 'n' && collection) {
        e.preventDefault();
        void newRequestIn(folderForNew());
      } else if (k === 'k' && collection) {
        e.preventDefault();
        setModal('quick');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Warn before closing the window with unsaved changes.
  useEffect(() => {
    if (!anyDirty) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [anyDirty]);

  /** Opens a copy of a history entry in a new, unsaved tab (the original request is not touched). */
  const openHistory = async (id: string, sendNow = false) => {
    const entry: HistoryEntry | null = await api.getHistoryEntry(id).catch(() => null);
    if (!entry) return notify('That entry is no longer in history.', true);
    const tab = newTab(toDraft({ ...entry.def, id: undefined }), { result: sendNow ? null : entry.result });
    changeTabs((ts) => [...ts, tab]);
    activate(tab.key);
    if (sendNow) void send(tab.key);
  };

  // ----- saved responses -----

  const [exporting, setExporting] = useState<{ folder: string } | null>(null);
  const [exampleOpen, setExampleOpen] = useState<{ requestId: string; requestName: string; exampleId: string; last: RequestResult | null } | null>(null);

  const saveAsExample = async (tab: Tab) => {
    const res = tab.result?.response;
    if (!collection || !tab.requestId || !tab.result?.responseId || !res) return;
    const name = await ask('Save as example', 'Name', `${res.status} ${res.statusText}`.trim());
    if (!name) return;
    try {
      await api.saveExample(collection.root, tab.requestId, tab.result.responseId, name);
      await loadCollection(collection.root);
      notify(`Saved example "${name}"`);
    } catch (err) {
      notify(errorMessage(err), true);
    }
  };

  const saveBody = async (tab: Tab) => {
    if (!tab.result?.response) return;
    try {
      const file = await api.saveResponseBody({
        responseId: tab.result.responseId,
        historyId: tab.result.responseId,
        root: collection?.root,
        requestId: tab.requestId,
        name: tab.draft.def.name,
      });
      if (file) notify(`Saved ${file}`);
    } catch (err) {
      notify(errorMessage(err), true);
    }
  };

  const openExample = async (requestId: string, requestName: string, exampleId: string) => {
    // Compare with the response in the open tab, else the remembered last response.
    const tab = tabsRef.current.find((t): t is Tab => !isPage(t) && t.requestId === requestId);
    const tabResult = tab?.result ?? null;
    const last = tabResult ?? (collection ? await api.getLastResponse(collection.root, requestId).catch(() => null) : null);
    setExampleOpen({ requestId, requestName, exampleId, last });
  };

  // ----- folder and collection pages -----

  /** Opens a folder's page ('' = the collection's page), or switches to it if open. */
  const openPage = (folderPath: string, col = collection) => {
    if (!col) return;
    const folder = folderPath ? folderAt(col.items, folderPath) : undefined;
    if (folderPath && !folder) return;
    const key = pageKey(folder?.id);
    if (!tabsRef.current.some((t) => t.key === key)) changeTabs((ts) => [...ts, newPageTab(col, folder)]);
    activate(key);
  };

  /** Where Ctrl+N and the tab bar's + put a new request: the open folder, or next to the open request. */
  const folderForNew = () => {
    const a = tabsRef.current.find((t) => t.key === activeRef.current);
    if (!a) return '';
    if (isPage(a)) return a.path;
    return a.path ? parentPath(a.path) : '';
  };

  // Runs change globals and local values too (scripts).
  useEffect(
    () =>
      api.onRunEvent((e) => {
        if (e.type !== 'done') return;
        void api.getGlobals().then(setGlobals).catch(() => undefined);
        markStep('ran');
      }),
    [markStep],
  );

  // ----- tree actions -----

  const onAction = async (a: TreeAction) => {
    if (!collection) return;
    const root = collection.root;
    try {
      switch (a.type) {
        case 'newRequest':
          return newRequestIn(a.folder);
        case 'newFolder': {
          const name = await ask('New folder', 'Name');
          if (name) {
            await api.createFolder(root, a.parent, name);
            await loadCollection(root);
          }
          return;
        }
        case 'rename': {
          const name = await ask('Rename', 'New name', a.name);
          if (!name || name === a.name) return;
          const renamedId = findRequest(collection.items, a.path)?.request.id;
          await api.renameItem(root, a.path, name);
          // A tab with unsaved edits keeps them, but takes the new name so saving doesn't undo the rename.
          if (renamedId) {
            updateTab(renamedId, (t) => {
              if (!isDirty(t)) return t;
              return { ...t, draft: { ...t.draft, def: { ...t.draft.def, name } } };
            });
          }
          await loadCollection(root); // tabs follow the new path by id
          return;
        }
        case 'duplicate': {
          const path = await api.duplicateRequest(root, a.path);
          const col = await loadCollection(root);
          if (col) openPath(path, col);
          return;
        }
        case 'move':
          setMoving({ path: a.path, name: a.name, isFolder: a.isFolder });
          return;
        case 'moveTo':
          await api.moveItem(root, a.path, a.target);
          await loadCollection(root);
          return;
        case 'delete': {
          const what = a.isFolder ? `folder "${a.name}" and everything in it` : `"${a.name}"`;
          if (!confirm(`Move ${what} to the recycle bin?`)) return;
          await api.deleteItem(root, a.path);
          await loadCollection(root); // tabs of deleted requests close (or keep unsaved edits)
          return;
        }
        case 'export':
          setExporting({ folder: a.folder });
          return;
        case 'openExample':
          return openExample(a.requestId, a.requestName, a.exampleId);
        case 'settings':
          return openPage(a.folder);
        case 'run':
          setRunFolder({ folder: a.folder, nonce: Date.now() });
          setView('runner');
          return;
      }
    } catch (err) {
      notify(errorMessage(err), true);
    }
  };

  // ----- import from Postman / OpenAPI / Swagger -----

  const startImport = async () => {
    setImportMenu(false);
    try {
      const preview = await api.pickImportFiles(collection?.root);
      if (preview) setImportPreview(preview);
    } catch (err) {
      notify(errorMessage(err), true);
    }
  };

  const finishImport = async (kind: ImportTarget['kind'], { root, skipped, message, notInSource }: ImportOutcome) => {
    setImportPreview(null);
    if (skipped.length) notify(`Imported, but skipped: ${skipped.join('; ')}`, true);
    if (kind === 'environments' || kind === 'update') {
      await loadCollection(root);
      if (kind === 'update' && notInSource?.length) {
        notify(`${message}. No longer in the file (kept): ${notInSource.join(', ')}`);
      } else if (!skipped.length) notify(kind === 'update' ? message! : 'Environments added');
      return;
    }
    if (anyDirty && !confirm(`Imported into ${root}.\n\nOpen it now? Unsaved changes in open requests will be lost.`)) return;
    setView('request');
    if ((await loadCollection(root)) && !skipped.length) notify('Collection imported');
  };

  const importDialog = importPreview && (
    <ImportDialog preview={importPreview} current={collection} onClose={() => setImportPreview(null)} onDone={finishImport} />
  );

  // Close the Import menu on any outside click.
  useEffect(() => {
    if (!importMenu) return;
    const close = () => setImportMenu(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [importMenu]);

  const themeButton = (
    <button className="theme-btn" onClick={() => setThemePref(THEME_NEXT[themePref])} title="Theme: click to change">
      {THEME_LABEL[themePref]}
    </button>
  );

  const signedIn = !!account?.user;
  const accountButton = (
    <button
      className="account-btn"
      onClick={() => setModal('account')}
      title={signedIn ? `Signed in as ${account!.user!.email} on ${account!.server}` : 'Sign in to your team’s sync server'}
      aria-label="Account"
    >
      <span className={`dot ${signedIn && !account?.offline ? 'on' : ''}`} aria-hidden />
      {signedIn ? account!.user!.name || account!.user!.email : 'Sign in'}
    </button>
  );
  const accountDialog = modal === 'account' && <AccountDialog onClose={() => setModal(null)} onChange={setAccount} />;
  const workspacesButton = (
    <button
      className={`workspaces-btn ${sync?.linked ? 'linked' : ''}`}
      onClick={() => setModal('workspaces')}
      title={sync?.linked ? `Shared in ${sync.workspaceName ?? 'a workspace'}${sync.problem ? ` (${sync.problem})` : ''}` : 'Workspaces: share collections with your team'}
    >
      {sync?.linked ? `☁ ${sync.workspaceName ?? 'Shared'}` : 'Workspaces'}
      {sync?.linked && ((sync.remoteVersion !== undefined && sync.version !== undefined && sync.remoteVersion > sync.version) || !!syncPending) && (
        <span className="update-dot" title={syncPending ? `${syncPending.pending} change(s) here not shared yet` : 'Newer version in the workspace'} />
      )}
    </button>
  );
  const workspacesDialog = modal === 'workspaces' && (
    <WorkspacesDialog
      account={account}
      open={collection ? { root: collection.root, id: collection.id, name: collection.name, dirty: anyDirty } : undefined}
      onClose={() => setModal(null)}
      onSignIn={() => setModal('account')}
      onOpenRoot={(root) => void openRecent(root)}
      onStatus={(st) => {
        setSync(st);
        setSharedKey((k) => k + 1);
      }}
      notify={notify}
    />
  );
  const shareDialog = modal === 'share' && collection && (
    <ShareDialog
      account={account}
      open={{ root: collection.root, id: collection.id, name: collection.name, dirty: anyDirty }}
      onClose={() => {
        setModal(null);
        setSharedKey((k) => k + 1);
      }}
      onSignIn={() => setModal('account')}
      onManage={() => setModal('workspaces')}
      onStatus={(st) => {
        setSync(st);
        setSharedKey((k) => k + 1);
      }}
      notify={notify}
    />
  );
  const sharedPanel = (variant: 'sidebar' | 'welcome') => (
    <SharedPanel
      variant={variant}
      account={account}
      openRoot={collection?.root}
      refreshKey={sharedKey}
      onOpen={(root) => void openRecent(root)}
      onSignIn={() => setModal('account')}
      notify={notify}
    />
  );

  // ----- render -----

  if (!collection) {
    return (
      <div className="welcome">
        <div className="welcome-theme">
          {workspacesButton}
          {accountButton}
          {themeButton}
        </div>
        <h1>apitest</h1>
        <p className="muted">API tests as plain YAML files you keep in git.</p>
        {startupDone && (
          <>
            <div className="welcome-cards">
              <button className="welcome-card" onClick={openFolder}>
                <b>Open or create</b>
                <span className="muted">A folder with a collection.yaml, or an empty folder for a new collection.</span>
              </button>
              <button className="welcome-card" onClick={startImport}>
                <b>Import</b>
                <span className="muted">Postman collection or environment, OpenAPI 3 / Swagger 2, or an apitest bundle.</span>
              </button>
              <button className="welcome-card accent" onClick={createSample}>
                <b>Try the sample collection</b>
                <span className="muted">A short tour: send, check, save and run requests against httpbin.org.</span>
              </button>
            </div>
            <div className="welcome-shared">{sharedPanel('welcome')}</div>
            {recent.length > 0 && (
              <div className="welcome-recent">
                <h3>Recent</h3>
                <ul>
                  {recent.map((r) => (
                    <li key={r}>
                      <button className="recent-open" onClick={() => void openRecent(r)} title={r}>
                        <b>{r.split(/[\\/]/).pop()}</b> <span className="muted mono">{r}</span>
                      </button>
                      <button className="icon-btn" aria-label={`Remove ${r} from recent`} title="Remove from this list" onClick={() => forgetRecent(r)}>
                        ×
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
        {importDialog}
        {accountDialog}
        {workspacesDialog}
        {toast && <div className={`toast ${toast.error ? 'error' : ''}`}>{toast.text}</div>}
      </div>
    );
  }

  const dirtyPaths = new Set(tabs.filter((t) => (isPage(t) || t.path) && isDirty(t)).map((t) => t.path!));

  return (
    <VariablesContext.Provider value={varLookup}>
    <div className="app">
      <header className="topbar">
        <span className="logo">apitest</span>
        <button onClick={openFolder} title={collection.root}>
          Open…
        </button>
        <button className="quick-open-btn" onClick={() => setModal('quick')} title="Go to request (Ctrl+K)">
          Go to request… <kbd>Ctrl+K</kbd>
        </button>
        <span className="spacer" />
        <nav className="view-switch">
          <button className={view === 'request' ? 'active' : ''} onClick={() => setView('request')}>
            Request
          </button>
          <button className={view === 'runner' ? 'active' : ''} onClick={() => setView('runner')}>
            Runner
          </button>
          <button
            className={view === 'history' ? 'active' : ''}
            onClick={() => {
              setHistoryKey((k) => k + 1);
              setView('history');
            }}
          >
            History
          </button>
        </nav>
        <span className="spacer" />
        <div className="menu-anchor">
          <button
            onClick={(e) => {
              e.stopPropagation();
              setImportMenu((v) => !v);
            }}
            aria-haspopup="menu"
            aria-expanded={importMenu}
          >
            Import / Export ▾
          </button>
          {importMenu && (
            <div className="context-menu dropdown" role="menu" onClick={(e) => e.stopPropagation()}>
              <button role="menuitem" onClick={startImport}>
                Postman, OpenAPI or Swagger file…
              </button>
              <button
                role="menuitem"
                onClick={() => {
                  setImportMenu(false);
                  setModal('curl');
                }}
              >
                cURL command…
              </button>
              <div className="menu-sep" role="separator" />
              <button
                role="menuitem"
                onClick={() => {
                  setImportMenu(false);
                  setExporting({ folder: '' });
                }}
              >
                Export collection…
              </button>
            </div>
          )}
        </div>
        <select className="env-select" value={envId ?? ''} onChange={(e) => changeEnv(e.target.value || undefined)} aria-label="Environment">
          <option value="">No environment</option>
          {collection.environments.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
        <button onClick={() => setModal('env')} title="Variables: environments, collection and globals">
          ⚙
        </button>
        <button onClick={() => setModal('cookies')} title="Cookies of the selected environment">
          Cookies
        </button>
        <button onClick={() => setModal('settings')} title="Settings: proxy, TLS, certificates">
          Settings
        </button>
        {workspacesButton}
        {accountButton}
        {themeButton}
      </header>

      {syncNews && (
        <SyncBanner event={syncNews} workspaceName={sync?.workspaceName} onReload={reloadFromWorkspace} onDismiss={() => setSyncNews(null)} />
      )}
      {conflicts.length > 0 && (
        <div className="sync-banner warn" role="alert" aria-label="Merge conflict">
          <span className="grow">
            <b>Merge conflict</b> in {conflicts.map((c) => c.path).join(', ')}. Open {conflicts.length === 1 ? 'it' : 'them'} in your editor, keep the right lines, delete the
            &lt;&lt;&lt;&lt;&lt;&lt;&lt; ======= &gt;&gt;&gt;&gt;&gt;&gt;&gt; lines and save. Until then {conflicts.length === 1 ? 'that file is' : 'those files are'} left out.
          </span>
          <button onClick={() => setModal('git')}>Git…</button>
        </div>
      )}
      {!syncNews && syncPending?.message && (
        <div className={`sync-banner ${syncPending.viewOnly ? '' : 'warn'}`} role="status" aria-label="Changes not shared yet">
          <span className="grow">
            <b>
              {syncPending.pending} change{syncPending.pending === 1 ? '' : 's'} not shared yet.
            </b>{' '}
            {syncPending.message}
          </span>
        </div>
      )}
      <div className="main">
        <Sidebar
          collection={collection}
          selectedPath={view === 'request' ? (active?.path ?? null) : null}
          dirtyPaths={dirtyPaths}
          onSelect={(p) => openPath(p)}
          onAction={onAction}
          onOpenPage={(p) => openPage(p)}
          lockedBy={lockedByOthers}
          viewedBy={viewedBy}
          git={git?.repo ? { branch: git.branch, ahead: git.ahead, behind: git.behind, changed: git.files.length, files: gitFiles } : undefined}
          onGit={() => setModal('git')}
          here={[...new Set(viewers.map((v) => v.name))]}
          onShare={() => setModal('share')}
          sharedIn={sync?.linked ? sync.workspaceName : undefined}
          footer={sharedPanel('sidebar')}
        />

        <div className="content">
          <div className={`pane ${view === 'request' ? '' : 'hidden'}`}>
            {tabs.length > 0 && (
              <TabBar
                tabs={tabs}
                activeKey={activeKey}
                onSelect={activate}
                onClose={closeTab}
                onNew={() => void newRequestIn(folderForNew())}
              />
            )}
            {isPage(active) ? (
              <FolderPage
                key={active.key}
                tab={active}
                collection={collection}
                environment={envId}
                dirty={isDirty(active)}
                onChange={(draft: PageDraft) => updatePage(active.key, (t) => ({ ...t, draft }))}
                onSave={() => void save(active.key)}
                onRun={() => {
                  setRunFolder({ folder: active.path, nonce: Date.now() });
                  setView('runner');
                }}
                onNewRequest={() => void newRequestIn(active.path)}
              />
            ) : activeReq ? (
              <div className="request-pane">
                <RequestEditor
                  key={`${activeReq.key}:${activeReq.instance}`}
                  draft={activeReq.draft}
                  path={activeReq.path}
                  dirty={isDirty(activeReq)}
                  lockedBy={activeReq.requestId ? lockedByOthers[activeReq.requestId] : undefined}
                  alsoHere={activeReq.requestId ? viewedBy[activeReq.requestId] : undefined}
                  sending={activeReq.sending}
                  onChange={(draft) => updateTab(activeReq.key, (t) => ({ ...t, draft }))}
                  onSend={() => void send(activeReq.key)}
                  onSave={() => void save(activeReq.key)}
                  onShowCode={() => {
                    try {
                      setSnippetFor({ def: fromDraft(activeReq.draft), path: activeReq.path, requestId: activeReq.requestId });
                    } catch (err) {
                      notify(errorMessage(err), true);
                    }
                  }}
                  root={collection.root}
                  environment={envId}
                />
                <ResponseViewer
                  key={activeReq.key}
                  result={activeReq.result}
                  sending={activeReq.sending}
                  error={activeReq.sendError}
                  fromCache={activeReq.fromCache}
                  onSaveExample={activeReq.requestId && activeReq.result?.responseId ? () => void saveAsExample(activeReq) : undefined}
                  onSaveBody={() => void saveBody(activeReq)}
                />
              </div>
            ) : (
              <div className="empty-state muted">
                {onboarding && !onboarding.dismissed && (
                  <GettingStarted
                    state={{ ...onboarding, environment: onboarding.environment || !!envId }}
                    onDismiss={dismissOnboarding}
                    onRunner={() => setView('runner')}
                  />
                )}
                <p>Select a request in the sidebar, or create one with +.</p>
                <p className="hint">Ctrl+K go to request · Ctrl+N new · Ctrl+Enter send · Ctrl+S save · Ctrl+W close tab</p>
              </div>
            )}
          </div>
          <div className={`pane ${view === 'runner' ? '' : 'hidden'}`}>
            <RunnerPanel
              key={collection.root}
              collection={collection}
              environment={envId}
              folderRequest={runFolder}
              sharedIn={sync?.linked ? sync.workspaceName : undefined}
              teamRunsKey={teamRunsKey}
            />
          </div>
          <div className={`pane ${view === 'history' ? '' : 'hidden'}`}>
            <HistoryPanel refreshKey={historyKey} onOpen={(id) => void openHistory(id)} onResend={(id) => void openHistory(id, true)} />
          </div>
        </div>
      </div>

      {modal === 'env' && (
        <VariablesEditor
          collection={collection}
          globals={globals}
          initialEnv={envId}
          onClose={() => {
            setModal(null);
            void refreshSession(collection.root); // session values may have been cleared
          }}
          onEnvSaved={async (selected) => {
            await loadCollection(collection.root);
            changeEnv(selected);
          }}
          onCollectionSaved={() => void loadCollection(collection.root)}
          onGlobalsSaved={setGlobals}
        />
      )}
      {modal === 'curl' && (
        <CurlImport
          collection={collection}
          onClose={() => setModal(null)}
          onImported={async (path) => {
            setModal(null);
            const col = await loadCollection(collection.root);
            if (col) openPath(path, col);
          }}
        />
      )}
      {modal === 'quick' && (
        <QuickOpen
          collection={collection}
          onClose={() => setModal(null)}
          onOpen={(item) => {
            setModal(null);
            openItem(item);
          }}
        />
      )}
      {moving && (
        <MoveDialog
          collection={collection}
          {...moving}
          onClose={() => setMoving(null)}
          onMove={async (target) => {
            const m = moving;
            setMoving(null);
            await onAction({ type: 'moveTo', path: m.path, target });
          }}
        />
      )}
      {exporting && <ExportDialog collection={collection} initialFolder={exporting.folder} onClose={() => setExporting(null)} />}
      {exampleOpen && (
        <ExampleViewer
          root={collection.root}
          {...exampleOpen}
          lastResponse={exampleOpen.last}
          onClose={() => setExampleOpen(null)}
          onDeleted={() => {
            setExampleOpen(null);
            void loadCollection(collection.root);
          }}
        />
      )}
      {snippetFor && <SnippetDialog root={collection.root} environment={envId} {...snippetFor} onClose={() => setSnippetFor(null)} />}
      {modal === 'cookies' && (
        <CookiesDialog
          root={collection.root}
          environment={envId}
          environmentName={collection.environments.find((e) => e.id === envId)?.name}
          onClose={() => setModal(null)}
        />
      )}
      {modal === 'settings' && <SettingsDialog onClose={() => setModal(null)} onSaved={() => notify('Settings saved')} />}
      {accountDialog}
      {workspacesDialog}
      {shareDialog}
      {modal === 'git' && <GitDialog root={collection.root} status={git} onClose={() => setModal(null)} onRefresh={() => refreshGit(collection.root)} />}
      {importDialog}
      {prompt && <PromptDialog state={prompt} onDone={() => setPrompt(null)} />}
      {toast && <div className={`toast ${toast.error ? 'error' : ''}`}>{toast.text}</div>}
    </div>
    </VariablesContext.Provider>
  );
}
