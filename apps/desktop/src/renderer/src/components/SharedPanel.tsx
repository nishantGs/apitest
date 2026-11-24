import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { AccountInfo, SharedWorkspace } from '@shared/ipc';
import { api, errorMessage, storageGet, storageSet } from '../lib/util';

interface Props {
  account: AccountInfo | null;
  /** The collection open in the window, to mark it. */
  openRoot?: string;
  /** Changes when something was shared, moved or joined: load the list again. */
  refreshKey: number;
  onOpen: (root: string) => void;
  onSignIn: () => void;
  notify: (text: string, error?: boolean) => void;
  /** Sidebar (collapsible section) or the welcome screen (always open). */
  variant: 'sidebar' | 'welcome';
}

/** Refresh at most this often when the window gets the focus back. */
const FOCUS_REFRESH_MS = 30_000;

/**
 * "Shared" (M11c): your workspaces and their collections, like Postman's
 * sidebar. One click opens a collection: the folder it is in on this
 * computer, or (the first time) a download into Documents/apitest/.
 */
export function SharedPanel({ account, openRoot, refreshKey, onOpen, onSignIn, notify, variant }: Props) {
  const [list, setList] = useState<SharedWorkspace[] | null>(null);
  const [error, setError] = useState('');
  const [opening, setOpening] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);
  const [link, setLink] = useState('');
  const [collapsed, setCollapsed] = useState(() => variant === 'sidebar' && storageGet('shared:collapsed') === '1');
  const lastLoad = useRef(0);
  const signedIn = !!account?.user;

  const load = useCallback(async () => {
    lastLoad.current = Date.now();
    try {
      setList(await api.listShared());
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    if (!signedIn) {
      setList(null);
      return;
    }
    void load();
  }, [signedIn, account?.user?.id, refreshKey, load]);

  useEffect(() => {
    if (!signedIn) return;
    const onFocus = () => Date.now() - lastLoad.current > FOCUS_REFRESH_MS && void load();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [signedIn, load]);

  const toggle = () => {
    setCollapsed((c) => {
      storageSet('shared:collapsed', c ? '0' : '1');
      return !c;
    });
  };

  const open = async (workspaceId: string, collectionId: string, name: string, localRoot?: string) => {
    if (localRoot && localRoot === openRoot) return;
    setOpening(collectionId);
    try {
      const root = await api.openShared(workspaceId, collectionId);
      if (!localRoot) notify(`Opened “${name}” (saved in ${root})`);
      onOpen(root);
      void load();
    } catch (err) {
      notify(errorMessage(err), true);
    } finally {
      setOpening(null);
    }
  };

  const join = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const w = await api.joinWorkspace(link);
      setLink('');
      setJoining(false);
      notify(`You joined “${w.name}”`);
      await load();
    } catch (err) {
      notify(errorMessage(err), true);
    }
  };

  const header =
    variant === 'sidebar' ? (
      <button className="shared-header" onClick={toggle} aria-expanded={!collapsed}>
        <span className="chevron">{collapsed ? '▸' : '▾'}</span> Shared
        {signedIn && (
          <span
            className="icon-btn shared-refresh"
            role="button"
            title="Refresh"
            onClick={(e) => {
              e.stopPropagation();
              void load();
            }}
          >
            ⟳
          </span>
        )}
      </button>
    ) : (
      <h3>Shared with you</h3>
    );

  return (
    <section className={`shared-panel shared-in-${variant}`} aria-label="Shared" onContextMenu={(e) => e.stopPropagation()}>
      {header}
      {!collapsed && (
        <div className="shared-body">
          {!signedIn ? (
            <p className="muted small">
              <button className="link-btn" onClick={onSignIn}>
                Sign in
              </button>{' '}
              to see collections your team shares.
            </p>
          ) : (
            <>
              {error && <p className="warn-text small">{error}</p>}
              {list === null && !error && <p className="muted small">Loading…</p>}
              {list?.map((w) => (
                <div key={w.id} className="shared-ws">
                  <div className="shared-ws-name" title={w.personal ? 'Only you' : `${w.members} ${w.members === 1 ? 'person' : 'people'} · you are ${w.role}`}>
                    {w.personal ? '👤' : '👥'} {w.name}
                    {!w.personal && <span className="muted small"> · {w.members}</span>}
                  </div>
                  {w.collections.length === 0 && <div className="muted small shared-empty">{w.personal ? 'Nothing here yet.' : 'No collections yet.'}</div>}
                  <ul>
                    {w.collections.map((c) => {
                      const isOpen = !!c.localRoot && c.localRoot === openRoot;
                      return (
                        <li key={c.id}>
                          <button
                            className={`shared-col ${isOpen ? 'selected' : ''}`}
                            onClick={() => void open(w.id, c.id, c.name, c.localRoot)}
                            disabled={!!opening}
                            title={c.localRoot ? `${c.localRoot}${c.updatedBy ? ` · last change by ${c.updatedBy}` : ''}` : 'Not on this computer yet: click to download and open'}
                            aria-label={`Open shared ${c.name}`}
                          >
                            <span className="grow">{c.name}</span>
                            {opening === c.id ? <span className="muted small">Opening…</span> : !c.localRoot ? <span className="muted small">⤓</span> : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
              {joining ? (
                <form className="ws-inline-form shared-join" onSubmit={join}>
                  <input value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://…/invite/…" aria-label="Invitation link to join" autoFocus spellCheck={false} />
                  <button className="primary" type="submit" disabled={!link.trim()}>
                    Join
                  </button>
                  <button type="button" onClick={() => setJoining(false)}>
                    Cancel
                  </button>
                </form>
              ) : (
                <button className="link-btn small" onClick={() => setJoining(true)}>
                  Paste an invitation link
                </button>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
