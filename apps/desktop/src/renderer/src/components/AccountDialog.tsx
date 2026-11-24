import { useEffect, useState, type FormEvent } from 'react';
import type { AccountInfo } from '@shared/ipc';
import { Modal } from './Modal';
import { api, errorMessage } from '../lib/util';

/**
 * Account: the sync server and who is signed in (M11). Sign in with a
 * provider the server lists (e.g. Google: opens the browser), or with email
 * and password; create an account with an invitation link. The session
 * token stays in the main process.
 */
export function AccountDialog({ onClose, onChange }: { onClose: () => void; onChange: (info: AccountInfo) => void }) {
  const [info, setInfo] = useState<AccountInfo | null>(null);
  const [server, setServer] = useState('');
  const [editingServer, setEditingServer] = useState(false);
  const [mode, setMode] = useState<'signin' | 'register'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [invitation, setInvitation] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');

  const update = (next: AccountInfo) => {
    setInfo(next);
    onChange(next);
  };

  useEffect(() => {
    void api.getAccount().then((a) => {
      update(a);
      setServer(a.server ?? '');
      if (a.error && !a.user) setError(a.error);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = async (label: string, fn: () => Promise<AccountInfo>) => {
    setBusy(label);
    setError('');
    try {
      const next = await fn();
      update(next);
      return next;
    } catch (err) {
      setError(errorMessage(err));
      return undefined;
    } finally {
      setBusy(null);
    }
  };

  if (!info) return null;

  const connect = async (e?: FormEvent) => {
    e?.preventDefault();
    const next = await run('connect', () => api.setAccountServer(server));
    if (next) {
      setServer(next.server ?? server);
      setEditingServer(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const next = await run(mode, () =>
      mode === 'signin' ? api.signIn(email, password) : api.register({ email, password, name: name || undefined, invitation: invitation || undefined }),
    );
    if (next?.user) setPassword('');
  };

  const provider = (id: string) => run(`provider:${id}`, () => api.signInWithProvider(id));
  const cancel = async () => {
    await api.cancelSignIn();
    setBusy(null);
  };

  const showServerForm = !info.server || editingServer;
  const opts = info.options;

  return (
    <Modal
      title="Account · Sync server"
      onClose={onClose}
      footer={
        <>
          <span className="hint grow">Collections are shared through your team's own apitest server. Secrets never leave this computer.</span>
          <button onClick={onClose}>Close</button>
        </>
      }
    >
      <div className="account">
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}

        {showServerForm ? (
          <form className="account-server" onSubmit={connect}>
            <label className="field">
              <span>Server address (ask whoever set up your team's apitest server)</span>
              <input
                value={server}
                onChange={(e) => setServer(e.target.value)}
                placeholder="https://apitest.example.com"
                aria-label="Server address"
                spellCheck={false}
                autoFocus
              />
            </label>
            <div className="row-actions">
              {info.defaultServer && info.defaultServer !== server.trim() && (
                <button type="button" onClick={() => setServer(info.defaultServer!)} title={info.defaultServer}>
                  Use the built-in server
                </button>
              )}
              {info.server && (
                <button type="button" onClick={() => (setEditingServer(false), setServer(info.server!))}>
                  Cancel
                </button>
              )}
              <button className="primary" type="submit" disabled={!server.trim() || !!busy}>
                {busy === 'connect' ? 'Connecting…' : 'Connect'}
              </button>
            </div>
            {info.user && <p className="hint">Changing the server signs you out of {info.server}.</p>}
          </form>
        ) : (
          <div className="account-server-line">
            <span className="muted">{info.defaultServer && info.server === info.defaultServer ? 'Your team’s server' : 'Server'}</span>
            <span className="mono grow" title={info.server}>
              {info.server}
            </span>
            <button className="link-btn" onClick={() => setEditingServer(true)} disabled={!!busy}>
              Change
            </button>
          </div>
        )}

        {!showServerForm && info.user && (
          <div className="account-user">
            <div className="avatar" aria-hidden>
              {(info.user.name || info.user.email).slice(0, 1).toUpperCase()}
            </div>
            <div className="grow">
              <div className="account-name">{info.user.name}</div>
              <div className="muted">{info.user.email}</div>
              {info.offline && <div className="warn-text">Offline: {info.error ?? 'the server cannot be reached'}</div>}
            </div>
            <button onClick={() => run('signout', () => api.signOut())} disabled={!!busy}>
              Sign out
            </button>
          </div>
        )}

        {!showServerForm && !info.user && (
          <>
            {busy?.startsWith('provider:') ? (
              <div className="account-waiting" role="status">
                <span className="spinner" aria-hidden />
                <span className="grow">Finish signing in in your browser. This window updates when you are done.</span>
                <button onClick={cancel}>Cancel</button>
              </div>
            ) : (
              opts &&
              opts.oidc.length > 0 && (
                <div className="account-providers">
                  {opts.oidc.map((p) => (
                    <button key={p.id} className="provider-btn" onClick={() => provider(p.id)} disabled={!!busy}>
                      Sign in with {p.name}
                    </button>
                  ))}
                  {opts.password && <div className="or-line">or with email and password</div>}
                </div>
              )
            )}

            {(!opts || opts.password) && (
              <form className="account-form" onSubmit={submit}>
                <div className="segmented" role="tablist">
                  <button type="button" role="tab" aria-selected={mode === 'signin'} className={mode === 'signin' ? 'active' : ''} onClick={() => setMode('signin')}>
                    Sign in
                  </button>
                  <button type="button" role="tab" aria-selected={mode === 'register'} className={mode === 'register' ? 'active' : ''} onClick={() => setMode('register')}>
                    Create account
                  </button>
                </div>
                {mode === 'register' && (
                  <label className="field">
                    <span>Name</span>
                    <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" autoComplete="name" />
                  </label>
                )}
                <label className="field">
                  <span>Email</span>
                  <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Email" autoComplete="email" spellCheck={false} />
                </label>
                <label className="field">
                  <span>Password{mode === 'register' ? ' (at least 8 characters)' : ''}</span>
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    aria-label="Password"
                    autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                  />
                </label>
                {mode === 'register' && opts?.signup !== 'open' && (
                  <label className="field">
                    <span>Invitation link (not needed for the first account on a new server)</span>
                    <input
                      value={invitation}
                      onChange={(e) => setInvitation(e.target.value)}
                      placeholder="https://apitest.example.com/invite/…"
                      aria-label="Invitation link"
                      spellCheck={false}
                    />
                  </label>
                )}
                <div className="row-actions">
                  <button className="primary" type="submit" disabled={!email || !password || !!busy}>
                    {busy === mode ? 'Please wait…' : mode === 'signin' ? 'Sign in' : 'Create account'}
                  </button>
                </div>
              </form>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
