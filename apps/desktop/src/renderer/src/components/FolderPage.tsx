import { useMemo, useState } from 'react';
import type { Collection, CollectionItem } from '@apitest/core';
import { AuthEditor } from './AuthEditor';
import { ScriptsEditor } from './ScriptsEditor';
import { VariableTable } from './VariableTable';
import { foldersOf } from '../lib/vars';
import type { PageDraft, PageTab } from '../lib/tabs';

interface Props {
  tab: PageTab;
  collection: Collection;
  environment?: string;
  dirty: boolean;
  onChange: (draft: PageDraft) => void;
  onSave: () => void;
  onRun: () => void;
  onNewRequest: () => void;
}

type View = 'overview' | 'variables' | 'auth' | 'scripts';

function count(items: CollectionItem[]): { requests: number; folders: number } {
  let requests = 0;
  let folders = 0;
  for (const it of items) {
    if (it.kind === 'request') requests++;
    else {
      folders++;
      const inner = count(it.items);
      requests += inner.requests;
      folders += inner.folders;
    }
  }
  return { requests, folders };
}

/** A folder's page, or the collection's: what applies to every request inside. */
export function FolderPage({ tab, collection, environment, dirty, onChange, onSave, onRun, onNewRequest }: Props) {
  const [view, setView] = useState<View>('overview');
  const isCollection = tab.folderId === undefined;
  const d = tab.draft;
  const set = (patch: Partial<PageDraft>) => onChange({ ...d, ...patch });

  const chain = useMemo(() => (isCollection ? [] : foldersOf(collection.items, tab.path)), [collection, tab.path, isCollection]);
  const folder = chain[chain.length - 1];
  const stats = count(isCollection ? collection.items : (folder?.items ?? []));
  const varCount = d.rows.filter((r) => r.key.trim()).length;
  const scriptCount = (d.scripts?.pre !== undefined ? 1 : 0) + (d.scripts?.post !== undefined ? 1 : 0);
  const file = isCollection ? 'collection.yaml' : `${tab.path}/folder.yaml`;

  // Where auth comes from if this folder inherits.
  const parentAuth = [...chain.slice(0, -1)].reverse().find((f) => f.auth && f.auth.type !== 'inherit');
  const inheritLabel = isCollection
    ? null
    : parentAuth
      ? `Uses the auth of folder "${parentAuth.name}" (${parentAuth.auth!.type}).`
      : collection.auth
        ? `Uses the collection's auth (${collection.auth.type}).`
        : 'Nothing to inherit: neither the parent folders nor the collection set auth.';

  const views: [View, string, number?][] = [
    ['overview', 'Overview'],
    ['variables', 'Variables', varCount],
    ['auth', 'Auth'],
    ['scripts', 'Scripts', scriptCount],
  ];

  return (
    <section className="request-editor folder-page" data-testid="folder-page">
      <div className="request-title">
        <span className="page-icon" aria-hidden>
          {isCollection ? '▣' : '📁'}
        </span>
        <h2 className="page-name">{tab.name}</h2>
        <span className="muted path-label">{isCollection ? collection.root : tab.path}</span>
        <span className="spacer" />
        <button onClick={onNewRequest}>+ New request</button>
        <button onClick={onRun} title={isCollection ? 'Run every request in the collection' : 'Run every request in this folder'}>
          ▶ Run
        </button>
        <button className="primary" onClick={onSave} disabled={!dirty} title="Save (Ctrl+S)">
          Save
        </button>
      </div>

      <div className="tabs">
        {views.map(([id, label, n]) => (
          <button key={id} className={view === id ? 'active' : ''} onClick={() => setView(id)}>
            {label}
            {n ? <span className="badge">{n}</span> : null}
          </button>
        ))}
      </div>

      <div className="tab-body">
        {view === 'overview' && (
          <div className="page-overview">
            <label className="field">
              <span>Description</span>
              <textarea
                rows={6}
                value={d.description}
                placeholder={isCollection ? 'What this collection tests, how to run it, who to ask…' : 'What the requests in this folder do…'}
                onChange={(e) => set({ description: e.target.value })}
                aria-label="Description"
              />
            </label>
            <ul className="page-facts">
              <li>
                {stats.requests} request{stats.requests === 1 ? '' : 's'}
                {stats.folders ? ` in ${stats.folders} folder${stats.folders === 1 ? '' : 's'}` : ''}
              </li>
              <li>
                {varCount} variable{varCount === 1 ? '' : 's'}, auth: {d.auth ? d.auth.type : isCollection ? 'none' : 'inherit'}, {scriptCount} script
                {scriptCount === 1 ? '' : 's'}
              </li>
              <li className="muted">Saved in {file}</li>
            </ul>
            <p className="hint">
              {isCollection
                ? 'Variables, auth and scripts set here apply to every request in the collection. Folders can add their own.'
                : 'Variables, auth and scripts set here apply to every request in this folder and its subfolders.'}
            </p>
          </div>
        )}
        {view === 'variables' && (
          <>
            <p className="hint">
              {isCollection ? (
                <>
                  Variables for every request in the collection. A folder or environment value with the same name wins; globals lose.
                </>
              ) : (
                <>
                  Variables for every request in this folder and its subfolders. An inner folder's value wins over this one, and the
                  environment's value wins over both; this folder's value wins over outer folders, the collection and globals.
                </>
              )}{' '}
              Shared values are saved in <code>{file}</code>; local values and secrets stay in <code>.apitest/local.yaml</code> on this computer.
            </p>
            <VariableTable rows={d.rows} onChange={(rows) => set({ rows })} />
          </>
        )}
        {view === 'auth' && (
          <AuthEditor auth={d.auth} onChange={(auth) => set({ auth })} inheritLabel={inheritLabel} oauth={{ root: collection.root, environment, path: tab.path || undefined }} />
        )}
        {view === 'scripts' && <ScriptsEditor scripts={d.scripts} onChange={(scripts) => set({ scripts })} level={isCollection ? 'collection' : 'folder'} />}
      </div>
    </section>
  );
}
