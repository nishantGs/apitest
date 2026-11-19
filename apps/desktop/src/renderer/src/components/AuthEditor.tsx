import { useCallback, useEffect, useState } from 'react';
import type { Auth, OAuth2Auth } from '@apitest/core';
import type { TokenStatus } from '@shared/ipc';
import { VarInput } from './VarInput';
import { api, errorMessage } from '../lib/util';

interface Props {
  auth?: Auth;
  onChange: (a: Auth | undefined) => void;
  /** What "inherit" means here; null when there is nothing to inherit from (the collection). */
  inheritLabel: string | null;
  /** Lets the OAuth 2.0 panel show and fetch tokens. */
  oauth?: { root: string; environment?: string; path?: string };
}

const OAUTH_DEFAULTS: OAuth2Auth = {
  type: 'oauth2',
  grant: 'client_credentials',
  tokenUrl: '',
  clientId: '',
  clientSecret: '',
};

/** Auth for a request, a folder or the collection. */
export function AuthEditor({ auth, onChange, inheritLabel, oauth }: Props) {
  const a: Auth = auth ?? (inheritLabel === null ? { type: 'none' } : { type: 'inherit' });
  const switchType = (type: Auth['type']) => {
    switch (type) {
      case 'inherit':
        return onChange(undefined);
      case 'none':
        return onChange(inheritLabel === null ? undefined : { type: 'none' });
      case 'bearer':
        return onChange({ type: 'bearer', token: '' });
      case 'basic':
        return onChange({ type: 'basic', username: '', password: '' });
      case 'apikey':
        return onChange({ type: 'apikey', key: '', value: '', in: 'header' });
      case 'oauth2':
        return onChange({ ...OAUTH_DEFAULTS });
    }
  };
  return (
    <div className="auth-editor">
      <label className="field inline">
        <span>Type</span>
        <select value={a.type} onChange={(e) => switchType(e.target.value as Auth['type'])} aria-label="Auth type">
          {inheritLabel !== null && <option value="inherit">Inherit</option>}
          <option value="none">No auth</option>
          <option value="bearer">Bearer token</option>
          <option value="basic">Basic auth</option>
          <option value="apikey">API key</option>
          <option value="oauth2">OAuth 2.0</option>
        </select>
      </label>
      {a.type === 'bearer' && (
        <label className="field">
          <span>Token</span>
          <VarInput value={a.token} placeholder="{{token}}" onChange={(token) => onChange({ ...a, token })} ariaLabel="Token" />
        </label>
      )}
      {a.type === 'basic' && (
        <>
          <label className="field">
            <span>Username</span>
            <VarInput value={a.username} onChange={(username) => onChange({ ...a, username })} ariaLabel="Username" />
          </label>
          <label className="field">
            <span>Password</span>
            <VarInput value={a.password} placeholder="{{password}}" onChange={(password) => onChange({ ...a, password })} ariaLabel="Password" />
          </label>
        </>
      )}
      {a.type === 'apikey' && (
        <>
          <label className="field">
            <span>Key</span>
            <VarInput value={a.key} placeholder="X-API-Key" onChange={(key) => onChange({ ...a, key })} ariaLabel="Key" />
          </label>
          <label className="field">
            <span>Value</span>
            <VarInput value={a.value} placeholder="{{apiKey}}" onChange={(value) => onChange({ ...a, value })} ariaLabel="Value" />
          </label>
          <label className="field inline">
            <span>Add to</span>
            <select value={a.in ?? 'header'} onChange={(e) => onChange({ ...a, in: e.target.value as 'header' | 'query' })}>
              <option value="header">Header</option>
              <option value="query">Query params</option>
            </select>
          </label>
        </>
      )}
      {a.type === 'oauth2' && <OAuth2Editor auth={a} onChange={onChange} oauth={oauth} />}
      {a.type === 'inherit' && <p className="muted">{inheritLabel}</p>}
      {a.type !== 'oauth2' && <p className="hint">Tip: keep secrets in an environment and reference them as {'{{variables}}'}.</p>}
    </div>
  );
}

function OAuth2Editor({ auth: a, onChange, oauth }: { auth: OAuth2Auth; onChange: (a: Auth) => void; oauth?: Props['oauth'] }) {
  const set = (patch: Partial<OAuth2Auth>) => {
    const next: OAuth2Auth = { ...a, ...patch };
    // Leave out empty optional fields so the YAML stays short.
    for (const k of ['clientSecret', 'scope', 'audience', 'authUrl', 'redirectUri'] as const) if (next[k] === '') delete next[k];
    onChange(next);
  };
  const code = a.grant === 'authorization_code';
  return (
    <>
      <label className="field inline">
        <span>Grant type</span>
        <select
          value={a.grant}
          onChange={(e) => {
            const grant = e.target.value as OAuth2Auth['grant'];
            set(grant === 'authorization_code' ? { grant, redirectUri: a.redirectUri || 'http://localhost:8765/callback' } : { grant });
          }}
          aria-label="Grant type"
        >
          <option value="client_credentials">Client credentials</option>
          <option value="authorization_code">Authorization code (PKCE)</option>
        </select>
      </label>
      {code && (
        <label className="field">
          <span>Authorization URL</span>
          <VarInput value={a.authUrl ?? ''} placeholder="https://login.example.com/authorize" onChange={(authUrl) => set({ authUrl })} ariaLabel="Authorization URL" />
        </label>
      )}
      <label className="field">
        <span>Token URL</span>
        <VarInput value={a.tokenUrl} placeholder="{{baseUrl}}/oauth/token" onChange={(tokenUrl) => set({ tokenUrl })} ariaLabel="Token URL" />
      </label>
      <label className="field">
        <span>Client ID</span>
        <VarInput value={a.clientId} placeholder="{{clientId}}" onChange={(clientId) => set({ clientId })} ariaLabel="Client ID" />
      </label>
      <label className="field">
        <span>Client secret</span>
        <VarInput
          value={a.clientSecret ?? ''}
          placeholder={code ? '(optional with PKCE) {{clientSecret}}' : '{{clientSecret}}'}
          onChange={(clientSecret) => set({ clientSecret })}
          ariaLabel="Client secret"
        />
      </label>
      {code && (
        <label className="field">
          <span>Redirect URL</span>
          <VarInput value={a.redirectUri ?? ''} placeholder="http://localhost:8765/callback" onChange={(redirectUri) => set({ redirectUri })} ariaLabel="Redirect URL" />
        </label>
      )}
      <label className="field">
        <span>Scope</span>
        <VarInput value={a.scope ?? ''} placeholder="read write" onChange={(scope) => set({ scope })} ariaLabel="Scope" />
      </label>
      <details className="advanced">
        <summary>Advanced</summary>
        <label className="field">
          <span>Audience</span>
          <VarInput value={a.audience ?? ''} placeholder="(optional)" onChange={(audience) => set({ audience })} ariaLabel="Audience" />
        </label>
        <label className="field inline">
          <span>Send client credentials</span>
          <select value={a.clientAuth ?? 'basic'} onChange={(e) => set({ clientAuth: e.target.value === 'body' ? 'body' : undefined })}>
            <option value="basic">As a Basic auth header</option>
            <option value="body">In the request body</option>
          </select>
        </label>
        {code && (
          <label className="check">
            <input type="checkbox" checked={a.pkce !== false} onChange={(e) => set({ pkce: e.target.checked ? undefined : false })} /> Use PKCE
            (recommended)
          </label>
        )}
      </details>
      {oauth && <TokenPanel auth={a} {...oauth} />}
      <p className="hint">
        {code
          ? 'Sign in once with "Get new token"; the token is refreshed automatically while it can be. '
          : 'A token is fetched when a request needs one and refreshed shortly before it expires. '}
        Tokens are kept on this machine only (.apitest/tokens.json) and masked everywhere. Keep the client secret in an environment as a secret
        variable.
      </p>
    </>
  );
}

function TokenPanel({ auth, root, environment, path }: { auth: OAuth2Auth; root: string; environment?: string; path?: string }) {
  const [status, setStatus] = useState<TokenStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const key = JSON.stringify(auth);

  const refresh = useCallback(() => {
    api
      .getTokenStatus({ root, auth, environment, path })
      .then(setStatus)
      .catch(() => setStatus(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, key, environment, path]);

  useEffect(() => {
    const t = setTimeout(refresh, 300); // fields change as the user types
    return () => clearTimeout(t);
  }, [refresh]);

  const getNew = async () => {
    setBusy(true);
    setError('');
    try {
      setStatus(await api.getNewToken({ root, auth, environment, path }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const clear = async () => {
    await api.clearToken({ root, auth, environment, path }).catch((err) => setError(errorMessage(err)));
    refresh();
  };

  let text = 'No token yet.';
  if (status?.hasToken) {
    const exp = status.expiresAt ? new Date(status.expiresAt) : undefined;
    text = status.fresh
      ? `Token valid${exp ? ` until ${exp.toLocaleTimeString()}` : ''}${status.scope ? ` · scope: ${status.scope}` : ''}.`
      : `Token expired${status.refreshable ? '; it is refreshed on the next send' : ''}.`;
  }
  return (
    <div className="token-panel" data-testid="token-panel">
      <span className={status?.hasToken && status.fresh ? 'pass-text' : 'muted'}>{text}</span>
      <span className="spacer" />
      <button onClick={getNew} disabled={busy}>
        {busy ? (auth.grant === 'authorization_code' ? 'Waiting for sign-in…' : 'Getting token…') : 'Get new token'}
      </button>
      {status?.hasToken && <button onClick={clear}>Clear token</button>}
      {error && <div className="error-text token-error">{error}</div>}
    </div>
  );
}
