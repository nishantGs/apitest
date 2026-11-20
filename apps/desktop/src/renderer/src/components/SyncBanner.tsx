import { useState } from 'react';
import type { PullResult, SyncEvent } from '@shared/ipc';
import { errorMessage } from '../lib/util';

interface Props {
  event: SyncEvent;
  workspaceName?: string;
  /** Reload from the workspace; `force` replaces files changed here since the last sync. */
  onReload: (force: boolean) => Promise<PullResult>;
  onDismiss: () => void;
}

/**
 * The bar under the top bar when someone else changed the open collection's
 * workspace (M11a step 4): Reload brings their version in. If files were
 * changed here since the last sync, it says which before replacing them.
 */
export function SyncBanner({ event, workspaceName, onReload, onDismiss }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [local, setLocal] = useState<{ message: string; files: string[] } | null>(null);

  const reload = async (force: boolean) => {
    setBusy(true);
    setError('');
    try {
      const res = await onReload(force);
      if (!res.ok) setLocal({ message: res.message, files: res.files });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (event.kind !== 'changed') {
    return (
      <div className="sync-banner warn" role="status">
        <span className="grow">
          {event.kind === 'deleted'
            ? `${event.by ?? 'Someone'} deleted this collection from ${workspaceName ?? 'the workspace'}. Your files here are kept.`
            : event.kind === 'removed'
              ? `${event.reason} Your files here are kept.`
              : ''}
        </span>
        <button onClick={onDismiss}>OK</button>
      </div>
    );
  }

  return (
    <div className={`sync-banner ${local ? 'warn' : ''}`} role="status">
      {local ? (
        <>
          <div className="grow">
            <div>{local.message}</div>
            <div className="sync-files mono" title={local.files.join('\n')}>
              {local.files.slice(0, 4).join(', ')}
              {local.files.length > 4 ? ` and ${local.files.length - 4} more` : ''}
            </div>
            <div className="muted small">To keep your version instead, upload it from Workspaces (it replaces theirs).</div>
          </div>
          <button className="danger" onClick={() => reload(true)} disabled={busy}>
            {busy ? 'Reloading…' : 'Reload anyway'}
          </button>
          <button onClick={() => setLocal(null)} disabled={busy}>
            Cancel
          </button>
        </>
      ) : (
        <>
          <span className="grow">
            <b>{event.by ?? 'Someone'}</b> uploaded changes to {event.name ? `“${event.name}”` : 'this collection'} in {workspaceName ?? 'the workspace'}.
            {error && <span className="error-text"> {error}</span>}
          </span>
          <button className="primary" onClick={() => reload(false)} disabled={busy}>
            {busy ? 'Reloading…' : 'Reload'}
          </button>
          <button onClick={onDismiss} disabled={busy}>
            Later
          </button>
        </>
      )}
    </div>
  );
}
