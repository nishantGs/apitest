import type { Auth, Collection, FolderItem, RequestResult, ScriptSet } from '@apitest/core';
import { draftKey, type Draft } from './util';
import { rowsKey, toRows, type VarRow } from './var-rows';

/** One open request in the editor. */
export interface Tab {
  kind?: 'request';
  /** Stable key: the request id for saved requests, "new:<n>" for unsaved ones. */
  key: string;
  /** Id of the request on disk. Undefined for unsaved tabs (from history, or whose file was deleted). */
  requestId?: string;
  /** Current path on disk, kept up to date when the request is renamed or moved. */
  path?: string;
  draft: Draft;
  /** Snapshot of the last saved state, for the unsaved-changes check. */
  savedKey: string;
  /** Bumped when the draft is replaced from outside (disk change), to reset editor state. */
  instance: number;
  result: RequestResult | null;
  sendError: string | null;
  /** The result is the request's remembered last response (from .apitest/cache), not sent in this session. */
  fromCache?: boolean;
  sending: boolean;
}

/** What a folder or collection page edits. */
export interface PageDraft {
  description: string;
  rows: VarRow[];
  auth?: Auth;
  scripts?: ScriptSet;
}

/** A folder's page (or the collection's): Overview, Variables, Auth, Scripts. */
export interface PageTab {
  kind: 'page';
  /** "page:collection" or "page:<folder id>". */
  key: string;
  /** Undefined for the collection page. */
  folderId?: string;
  /** Folder path; '' for the collection. */
  path: string;
  name: string;
  draft: PageDraft;
  savedKey: string;
  instance: number;
}

export type AnyTab = Tab | PageTab;

let counter = 0;
export const nextInstance = () => ++counter;

export function newTab(draft: Draft, opts: { requestId?: string; path?: string; result?: RequestResult | null } = {}): Tab {
  return {
    key: opts.requestId ?? `new:${nextInstance()}`,
    requestId: opts.requestId,
    path: opts.path,
    draft,
    // Unsaved tabs have no saved state, so they always count as dirty.
    savedKey: opts.requestId ? draftKey(draft) : '',
    instance: nextInstance(),
    result: opts.result ?? null,
    sendError: null,
    sending: false,
  };
}

export const pageKey = (folderId?: string) => `page:${folderId ?? 'collection'}`;

export const pageDraftKey = (d: PageDraft) =>
  JSON.stringify({ d: d.description.trim(), v: rowsKey(d.rows), a: d.auth ?? null, s: d.scripts ?? null });

/** The page draft for a folder, or for the collection when `folder` is undefined. */
export function pageDraft(col: Collection, folder?: FolderItem): PageDraft {
  if (!folder) {
    return { description: col.description ?? '', rows: toRows(col.variables, col.local.collection), auth: col.auth, scripts: col.scripts };
  }
  return {
    description: folder.description ?? '',
    rows: toRows(folder.variables ?? [], col.local.folders?.[folder.id] ?? {}),
    auth: folder.auth,
    scripts: folder.scripts,
  };
}

export function newPageTab(col: Collection, folder?: FolderItem): PageTab {
  const draft = pageDraft(col, folder);
  return {
    kind: 'page',
    key: pageKey(folder?.id),
    folderId: folder?.id,
    path: folder?.path ?? '',
    name: folder?.name ?? col.name,
    draft,
    savedKey: pageDraftKey(draft),
    instance: nextInstance(),
  };
}

export const isPage = (t: AnyTab | null | undefined): t is PageTab => t?.kind === 'page';

export const isDirty = (t: AnyTab) =>
  isPage(t) ? pageDraftKey(t.draft) !== t.savedKey : !t.requestId || draftKey(t.draft) !== t.savedKey;

export const tabName = (t: AnyTab) => (isPage(t) ? t.name : t.draft.def.name || 'Untitled');
