import { useCallback, useEffect, useState } from 'react';
import type { AccountInfo, SyncStatus, WorkspaceDetail, WorkspaceInfo } from '@shared/ipc';
import { Modal } from './Modal';
import { InviteBox } from './InviteBox';
import { api, errorMessage } from '../lib/util';

interface Props {
  account: AccountInfo | null;
  open: { root: string; id: string; name: string; dirty: boolean };
  onClose: () => void;
  onSignIn: () => void;
  /** Opens the Workspaces dialog (members, roles, invitations). */
  onManage: () => void;
  /** The collection was shared, moved or uploaded: its new status. */
  onStatus: (status: SyncStatus) => void;
  notify: (text: string, error?: boolean) => void;
}

const NEW = '__new__';
const ROLE_LABEL = { owner: 'Owner', editor: 'Editor', viewer: 'Viewer' } as const;

/**
 * Share (M11c), like Postman's: put the open collection in a team workspace
 * (a new one or one you're in) and invite people by email. A collection in
 * My Workspace is moved to the team workspace. Sharing is per workspace:
 * everyone in it sees all its collections.
 */
export function ShareDialog({ account, open, onClose, onSignIn, onManage, onStatus, notify }: Props) {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[] | null>(null);
  const [detail, setDetail] = useState<WorkspaceDetail | null>(null);
  const [target, setTarget] = useState<string>(NEW);
  const [newName, setNewName] = useState(`${open.name} team`);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [removeToo, setRemoveToo] = useState(false);

  const signedIn = !!account?.user;

  const load = useCallback(async () => {
    const [st, list] = await Promise.all([api.syncStatus(open.root), api.listWorkspaces()]);
    setStatus(st);
    setWorkspaces(list);
    // Default target: the first team workspace you can add to, else a new one.
    const firstTeam = list.find((w) => !w.personal && w.role !== 'viewer');
    setTarget((t) => (t !== NEW && list.some((w) => w.id === t) ? t : (firstTeam?.id ?? NEW)));
    if (st.linked && st.workspaceId) setDetail(await api.getWorkspace(st.workspaceId).catch(() => null));
    else setDetail(null);
  }, [open.root]);

  useEffect(() => {
    if (!signedIn) return;
    setError('');
    load().catch((err) => setError(errorMessage(err)));
  }, [signedIn, load]);

  const run = async <T,>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(label);
    setError('');
    try {
      return await fn();
    } catch (err) {
      setError(errorMessage(err));
      return undefined;
    } finally {
      setBusy(null);
    }
  };

  if (!signedIn) {
    return (
      <Modal title={`Share “${open.name}”`} onClose={onClose}>
        <div className="ws-signin">
          <p>Sign in to share this collection with your team. Secrets and local values never leave this computer.</p>
          <button className="primary" onClick={onSignIn}>
            Sign in…
          </button>
        </div>
      </Modal>
    );
  }

  /** The chosen team workspace, made first when "New team workspace" is picked. */
  const targetWorkspace = async (): Promise<WorkspaceInfo> => {
    if (target !== NEW) return workspaces!.find((w) => w.id === target)!;
    const w = await api.createWorkspace(newName);
    // Picked from now on, so a retry (e.g. Share anyway) doesn't make a second one.
    setWorkspaces((l) => [...(l ?? []), w]);
    setTarget(w.id);
    return w;
  };

  const share = async (force = false) => {
    const done = await run('share', async () => {
      const w = await targetWorkspace();
      const res = await api.uploadToWorkspace(open.root, w.id, force);
      if (!res.ok) {
        setConflict(res.message);
        return undefined;
      }
      setConflict(null);
      onStatus(res.status);
      await load();
      return w;
    });
    if (done) notify(`“${open.name}” is shared in ${done.name}. Invite people below.`);
  };

  const move = async () => {
    const done = await run('move', async () => {
      const w = await targetWorkspace();
      const st = await api.moveToWorkspace(open.root, w.id);
      onStatus(st);
      await load();
      return w;
    });
    if (done) notify(`“${open.name}” moved to ${done.name}. Invite people below.`);
  };

  /** Stop sharing (M12): unlink this folder; optionally delete it from the workspace for everyone. */
  const stopSharing = async () => {
    const where = status?.workspaceName ?? 'the workspace';
    const done = await run('stop', async () => {
      await api.unlinkCollection(open.root, removeToo);
      const st = await api.syncStatus(open.root);
      onStatus(st);
      setStopping(false);
      setRemoveToo(false);
      await load();
      return true;
    });
    if (done) notify(removeToo ? `“${open.name}” was removed from ${where}. This folder is a normal collection again.` : `“${open.name}” is no longer shared from this folder. It stays in ${where}.`);
  };

  const linked = !!status?.linked;
  const current = workspaces?.find((w) => w.id === status?.workspaceId);
  const inPersonal = linked && !!current?.personal;
  const teamChoices = (workspaces ?? []).filter((w) => !w.personal && w.role !== 'viewer' && w.id !== status?.workspaceId);
  const personal = workspaces?.find((w) => w.personal);
  const isOwner = detail?.workspace.role === 'owner';
  const owners = detail?.members.filter((m) => m.role === 'owner').map((m) => m.name || m.email) ?? [];
  const canRemove = current?.role === 'owner' || current?.role === 'editor';

  const stopBox = linked && (
    <div className="share-stop">
      {stopping ? (
        <div className="ws-conflict" role="group" aria-label="Stop sharing">
          <p>
            This folder becomes a normal collection again: the same files and ids, so git, the runner and the CLI keep working. Changes stop syncing with {status?.workspaceName}.
          </p>
          {canRemove && (
            <label className="check">
              <input type="checkbox" checked={removeToo} onChange={(e) => setRemoveToo(e.target.checked)} /> Also delete it from {status?.workspaceName}
              {inPersonal ? '' : ' for everyone'}
            </label>
          )}
          <button className="danger" onClick={() => void stopSharing()} disabled={!!busy}>
            {busy === 'stop' ? 'Stopping…' : 'Stop sharing'}
          </button>
          <button onClick={() => setStopping(false)} disabled={!!busy}>
            Cancel
          </button>
        </div>
      ) : (
        <button className="link-btn danger-text" onClick={() => setStopping(true)}>
          Stop sharing…
        </button>
      )}
    </div>
  );

  const picker = (
    <div className="share-target">
      <label className="field">
        <span>Team workspace</span>
        <select value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Team workspace" disabled={!!busy}>
          {teamChoices.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
          <option value={NEW}>+ New team workspace…</option>
        </select>
      </label>
      {target === NEW && (
        <label className="field">
          <span>Name of the new workspace</span>
          <input value={newName} onChange={(e) => setNewName(e.target.value)} aria-label="New workspace name" />
        </label>
      )}
    </div>
  );

  return (
    <Modal
      title={`Share “${open.name}”`}
      onClose={onClose}
      footer={
        <>
          <span className="hint grow">Secrets and local values never leave this computer.</span>
          <button onClick={onClose}>Done</button>
        </>
      }
    >
      <div className="share">
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        {!status || !workspaces ? (
          <p className="muted">Loading…</p>
        ) : !linked || inPersonal ? (
          <>
            <p>
              {inPersonal
                ? `“${open.name}” is in ${personal?.name ?? 'My Workspace'}: only you can see it. Move it to a team workspace to work on it with others.`
                : 'Put this collection in a team workspace. Everyone in the workspace sees its collections and their changes as they happen.'}
            </p>
            {picker}
            {open.dirty && <p className="hint">Unsaved edits are not shared: save them first.</p>}
            <div className="row-actions">
              {!linked && personal && (
                <button
                  onClick={async () => {
                    const res = await run('personal', () => api.uploadToWorkspace(open.root, personal.id));
                    if (res?.ok) {
                      onStatus(res.status);
                      await load();
                      notify(`“${open.name}” is in ${personal.name}: on the server and your other computers, only for you.`);
                    } else if (res) setConflict(res.message);
                  }}
                  disabled={!!busy}
                  title="Keep it on the server for yourself only (and your other computers)"
                >
                  {busy === 'personal' ? 'Saving…' : `Keep in ${personal.name}`}
                </button>
              )}
              <button className="primary" onClick={() => void (inPersonal ? move() : share())} disabled={!!busy || (target === NEW && !newName.trim())}>
                {busy === 'share' || busy === 'move' ? 'Sharing…' : inPersonal ? 'Move and share' : 'Share'}
              </button>
            </div>
            {conflict && (
              <div className="ws-conflict" role="alert">
                <p>{conflict}</p>
                <button className="danger" onClick={() => void share(true)} disabled={!!busy}>
                  Share anyway
                </button>
                <button onClick={() => setConflict(null)}>Cancel</button>
              </div>
            )}
            {stopBox}
          </>
        ) : (
          <>
            <p className="share-where">
              ☁ Shared in <b>{status.workspaceName}</b>
              {detail ? ` · ${detail.members.length} ${detail.members.length === 1 ? 'person' : 'people'}` : ''}
              <button className="link-btn" onClick={onManage}>
                Manage workspace…
              </button>
            </p>
            {detail && (
              <ul className="ws-members">
                {detail.members.map((m) => (
                  <li key={m.userId}>
                    <div className="avatar small" aria-hidden>
                      {(m.name || m.email).slice(0, 1).toUpperCase()}
                    </div>
                    <div className="grow">
                      {m.name}
                      {m.userId === account?.user?.id ? ' (you)' : ''}
                      <div className="muted small">{m.email}</div>
                    </div>
                    <span className="role-chip">{ROLE_LABEL[m.role]}</span>
                  </li>
                ))}
              </ul>
            )}
            {detail &&
              (isOwner ? (
                <>
                  <h4 className="share-h">Invite people</h4>
                  <InviteBox workspaceId={detail.workspace.id} workspaceName={detail.workspace.name} notify={notify} onInvited={() => void load().catch(() => undefined)} />
                  <p className="hint">They get every collection in {detail.workspace.name}.</p>
                </>
              ) : (
                <p className="muted">Only owners of {detail.workspace.name} can invite people{owners.length ? `: ask ${owners.join(' or ')}` : ''}.</p>
              ))}
            {stopBox}
          </>
        )}
      </div>
    </Modal>
  );
}
