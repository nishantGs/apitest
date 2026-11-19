import { useCallback, useEffect, useState } from 'react';
import type { CookieInfo } from '@apitest/core';
import { Modal } from './Modal';
import { api, errorMessage } from '../lib/util';

interface Props {
  root: string;
  /** Environment id; each environment has its own cookie jar. */
  environment?: string;
  environmentName?: string;
  onClose: () => void;
}

const EMPTY: CookieInfo = { domain: '', path: '/', name: '', value: '' };

/** The cookie jar of the selected environment: view, add, edit, delete. */
export function CookiesDialog({ root, environment, environmentName, onClose }: Props) {
  const [cookies, setCookies] = useState<CookieInfo[]>([]);
  const [filter, setFilter] = useState('');
  const [editing, setEditing] = useState<{ original?: CookieInfo; cookie: CookieInfo } | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    api
      .listCookies(root, environment)
      .then((c) => {
        setCookies(c);
        setError('');
      })
      .catch((err) => setError(errorMessage(err)));
  }, [root, environment]);
  useEffect(load, [load]);

  const run = async (fn: () => Promise<void>) => {
    try {
      await fn();
      load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const save = () =>
    run(async () => {
      if (!editing) return;
      const { original, cookie } = editing;
      const c = { ...cookie, domain: cookie.domain.trim(), name: cookie.name.trim(), path: cookie.path.trim() || '/' };
      // A changed name, domain or path is a different cookie: remove the old one.
      if (original && (original.domain !== c.domain || original.path !== c.path || original.name !== c.name)) {
        await api.deleteCookie(root, environment, original);
      }
      await api.putCookie(root, environment, c);
      setEditing(null);
    });

  const shown = cookies.filter((c) => !filter || `${c.domain} ${c.name}`.toLowerCase().includes(filter.toLowerCase()));
  const byDomain = new Map<string, CookieInfo[]>();
  for (const c of shown) byDomain.set(c.domain, [...(byDomain.get(c.domain) ?? []), c]);

  return (
    <Modal
      title={`Cookies · ${environmentName ?? 'No environment'}`}
      wide
      onClose={onClose}
      footer={
        <>
          <span className="hint grow">Kept on this machine only (.apitest/cookies.json), one jar per environment. Never committed.</span>
          <button
            onClick={() => cookies.length && confirm('Delete every cookie in this jar?') && run(() => api.clearCookies(root, environment))}
            disabled={!cookies.length}
          >
            Clear all
          </button>
          <button className="primary" onClick={() => setEditing({ cookie: { ...EMPTY } })}>
            + Add cookie
          </button>
        </>
      }
    >
      {error && <p className="error-text">{error}</p>}
      {editing ? (
        <div className="cookie-form">
          <div className="grid-2">
            <label className="field">
              <span>Domain</span>
              <input value={editing.cookie.domain} placeholder="api.example.com" onChange={(e) => setEditing({ ...editing, cookie: { ...editing.cookie, domain: e.target.value } })} aria-label="Domain" />
            </label>
            <label className="field">
              <span>Path</span>
              <input value={editing.cookie.path} onChange={(e) => setEditing({ ...editing, cookie: { ...editing.cookie, path: e.target.value } })} aria-label="Path" />
            </label>
            <label className="field">
              <span>Name</span>
              <input value={editing.cookie.name} onChange={(e) => setEditing({ ...editing, cookie: { ...editing.cookie, name: e.target.value } })} aria-label="Name" />
            </label>
            <label className="field">
              <span>Value</span>
              <input value={editing.cookie.value} onChange={(e) => setEditing({ ...editing, cookie: { ...editing.cookie, value: e.target.value } })} aria-label="Value" />
            </label>
            <label className="field">
              <span>Expires (empty = session cookie)</span>
              <input
                type="datetime-local"
                value={editing.cookie.expires ? toLocalInput(editing.cookie.expires) : ''}
                onChange={(e) => setEditing({ ...editing, cookie: { ...editing.cookie, expires: e.target.value ? new Date(e.target.value).toISOString() : undefined } })}
              />
            </label>
            <div className="field checks">
              <label className="check">
                <input type="checkbox" checked={!!editing.cookie.secure} onChange={(e) => setEditing({ ...editing, cookie: { ...editing.cookie, secure: e.target.checked } })} /> Secure
              </label>
              <label className="check">
                <input type="checkbox" checked={!!editing.cookie.httpOnly} onChange={(e) => setEditing({ ...editing, cookie: { ...editing.cookie, httpOnly: e.target.checked } })} /> HttpOnly
              </label>
              <label className="check" title="Sent only to this exact host, not its subdomains">
                <input type="checkbox" checked={!!editing.cookie.hostOnly} onChange={(e) => setEditing({ ...editing, cookie: { ...editing.cookie, hostOnly: e.target.checked } })} /> Host only
              </label>
            </div>
          </div>
          <div className="row-actions">
            <button onClick={() => setEditing(null)}>Cancel</button>
            <button className="primary" onClick={save} disabled={!editing.cookie.name.trim() || !editing.cookie.domain.trim()}>
              Save cookie
            </button>
          </div>
        </div>
      ) : (
        <>
          <input className="filter-input" placeholder="Filter by domain or name" value={filter} onChange={(e) => setFilter(e.target.value)} />
          {cookies.length === 0 && <p className="muted">No cookies yet. They are stored when a response sets them.</p>}
          {[...byDomain].map(([domain, list]) => (
            <div key={domain} className="cookie-domain">
              <h4>{domain}</h4>
              <table className="cookie-table" data-testid="cookie-table">
                <tbody>
                  {list.map((c) => (
                    <tr key={`${c.path}|${c.name}`}>
                      <th>{c.name}</th>
                      <td className="mono cookie-value" title={c.value}>
                        {c.value}
                      </td>
                      <td className="muted">{c.path}</td>
                      <td className="muted">{c.expires ? new Date(c.expires).toLocaleString() : 'session'}</td>
                      <td className="muted">{[c.secure && 'Secure', c.httpOnly && 'HttpOnly', c.sameSite && `SameSite=${c.sameSite}`].filter(Boolean).join(' ')}</td>
                      <td className="kv-actions">
                        <button className="icon-btn" title="Edit" onClick={() => setEditing({ original: c, cookie: { ...c } })}>
                          ✎
                        </button>
                        <button className="icon-btn" title="Delete" onClick={() => run(() => api.deleteCookie(root, environment, c))}>
                          ×
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </>
      )}
    </Modal>
  );
}

/** ISO time → the value a datetime-local input wants (local time, no seconds). */
function toLocalInput(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
