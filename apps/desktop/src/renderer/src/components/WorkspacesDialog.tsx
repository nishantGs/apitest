import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { AccountInfo, SyncStatus, WorkspaceDetail, WorkspaceInfo, WorkspaceRoleName } from '@shared/ipc';
import { Modal } from './Modal';
import { api, errorMessage } from '../lib/util';

interface OpenCollection {
  root: string;
  id: string;
  name: string;
  /** Some open request has unsaved edits (they are not uploaded). */
  dirty: boolean;
}

interface Props {
  account: AccountInfo | null;
  open?: OpenCollection;
  onClose: () => void;
  onSignIn: () => void;
  /** A shared collection was downloaded into this folder: open it. */
  onOpenRoot: (root: string) => void;
  /** The open collection's sync status changed (uploaded, linked). */
  onStatus: (status: SyncStatus) => void;
  notify: (text: string, error?: boolean) => void;
}

const ROLE_LABEL: Record<WorkspaceRoleName, string> = { owner: 'Owner', editor: 'Editor', viewer: 'Viewer' };
const ROLES: WorkspaceRoleName[] = ['owner', 'editor', 'viewer'];
const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
};

/**
 * Workspaces (M11a): the team's shared collections on the sync server.
 * Create or join a workspace, invite people, upload the open collection,
 * open a shared one into a local folder.
 */
export function WorkspacesDialog({ account, open, onClose, onSignIn, onOpenRoot, onStatus, notify }: Props) {
  const [list, setList] = useState<WorkspaceInfo[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<WorkspaceDetail | null>(null);
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [joinLink, setJoinLink] = useState('');
  const [form, setForm] = useState<'new' | 'join' | null>(null);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<WorkspaceRoleName>('editor');
  const [inviteLink, setInviteLink] = useState<{ url: string; email: string } | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);

  const signedIn = !!account?.user;
  const me = account?.user?.id;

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

  const loadList = useCallback(async (select?: string) => {
    const l = await api.listWorkspaces();
    setList(l);
    setSelected((cur) => select ?? (cur && l.some((w) => w.id === cur) ? cur : (l[0]?.id ?? null)));
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    setDetail(await api.getWorkspace(id));
  }, []);

  useEffect(() => {
    if (!signedIn) return;
    void run('list', async () => {
      const st = open ? await api.syncStatus(open.root) : null;
      setStatus(st);
      await loadList(st?.linked && st.workspaceId ? st.workspaceId : undefined);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn]);

  useEffect(() => {
    setDetail(null);
    setInviteLink(null);
    setConflict(null);
    if (selected) void run('detail', () => loadDetail(selected));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  if (!signedIn) {
    return (
      <Modal title="Workspaces" onClose={onClose}>
        <div className="ws-signin">
          <p>Workspaces hold your team’s shared collections on your own apitest server.</p>
          <button className="primary" onClick={onSignIn}>
            Sign in…
          </button>
        </div>
      </Modal>
    );
  }

  const createWs = async (e: FormEvent) => {
    e.preventDefault();
    const w = await run('create', () => api.createWorkspace(newName));
    if (w) {
      setNewName('');
      setForm(null);
      await loadList(w.id);
      notify(`Workspace "${w.name}" created`);
    }
  };

  const join = async (e: FormEvent) => {
    e.preventDefault();
    const w = await run('join', () => api.joinWorkspace(joinLink));
    if (w) {
      setJoinLink('');
      setForm(null);
      await loadList(w.id);
      notify(`You joined "${w.name}" as ${ROLE_LABEL[w.role].toLowerCase()}`);
    }
  };

  const sendInvite = async (e: FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    const res = await run('invite', () => api.inviteToWorkspace(detail.workspace.id, inviteEmail, inviteRole));
    if (res) {
      setInviteLink(res);
      setInviteEmail('');
      await loadDetail(detail.workspace.id);
    }
  };

  const upload = async (force = false) => {
    if (!open || !detail) return;
    const res = await run('upload', () => api.uploadToWorkspace(open.root, detail.workspace.id, force));
    if (!res) return;
    if (!res.ok) {
      setConflict(res.message);
      return;
    }
    setConflict(null);
    setStatus(res.status);
    onStatus(res.status);
    await loadDetail(detail.workspace.id);
    notify(`Uploaded "${open.name}" to ${detail.workspace.name}`);
  };

  const openShared = async (collectionId: string, name: string) => {
    if (!detail) return;
    const root = await run(`open:${collectionId}`, () => api.openWorkspaceCollection(detail.workspace.id, collectionId));
    if (root) {
      onClose();
      onOpenRoot(root);
      notify(`Opened the shared "${name}" in ${root}`);
    }
  };

  const changeRole = (userId: string, role: WorkspaceRoleName) =>
    detail && run('role', async () => {
      await api.setMemberRole(detail.workspace.id, userId, role);
      await loadDetail(detail.workspace.id);
    });

  const remove = async (userId: string, name: string) => {
    if (!detail) return;
    const leaving = userId === me;
    if (!confirm(leaving ? `Leave "${detail.workspace.name}"?` : `Remove ${name} from "${detail.workspace.name}"?`)) return;
    await run('remove', async () => {
      await api.removeMember(detail.workspace.id, userId);
      if (leaving) await loadList();
      else await loadDetail(detail.workspace.id);
    });
  };

  const ws = detail?.workspace;
  const canEdit = ws?.role === 'owner' || ws?.role === 'editor';
  const isOwner = ws?.role === 'owner';
  const linkedHere = !!(status?.linked && ws && status.workspaceId === ws.id);
  const linkedElsewhere = !!(status?.linked && ws && status.workspaceId !== ws.id);

  return (
    <Modal title="Workspaces" wide onClose={onClose} footer={<span className="hint grow">Signed in as {account!.user!.email} on {account!.server}. Secrets and local values never leave this computer.</span>}>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <div className="ws-layout">
        <nav className="ws-list" aria-label="Your workspaces">
          {list === null && <p className="muted">Loading…</p>}
          {list?.length === 0 && <p className="muted">No workspaces yet. Create one for your team, or join with an invitation link.</p>}
          {list?.map((w) => (
            <button key={w.id} className={`ws-item ${selected === w.id ? 'active' : ''}`} onClick={() => setSelected(w.id)}>
              <span className="grow">{w.name}</span>
              <span className="role-chip">{ROLE_LABEL[w.role]}</span>
            </button>
          ))}
          <div className="ws-list-actions">
            {form === 'new' ? (
              <form onSubmit={createWs} className="ws-inline-form">
                <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Workspace name" aria-label="Workspace name" autoFocus />
                <button className="primary" type="submit" disabled={!newName.trim() || !!busy}>
                  Create
                </button>
              </form>
            ) : form === 'join' ? (
              <form onSubmit={join} className="ws-inline-form">
                <input value={joinLink} onChange={(e) => setJoinLink(e.target.value)} placeholder="https://…/invite/…" aria-label="Invitation link" autoFocus spellCheck={false} />
                <button className="primary" type="submit" disabled={!joinLink.trim() || !!busy}>
                  Join
                </button>
              </form>
            ) : (
              <>
                <button className="link-btn" onClick={() => setForm('new')}>
                  + New workspace
                </button>
                <button className="link-btn" onClick={() => setForm('join')}>
                  Join with an invitation
                </button>
              </>
            )}
            {form && (
              <button className="link-btn" onClick={() => setForm(null)}>
                Cancel
              </button>
            )}
          </div>
        </nav>

        <section className="ws-detail">
          {!ws && selected && <p className="muted">Loading…</p>}
          {ws && detail && (
            <>
              <h3 className="ws-title">
                {ws.name} <span className="role-chip">{ROLE_LABEL[ws.role]}</span>
              </h3>

              <h4>Collections</h4>
              {detail.collections.length === 0 && <p className="muted">No collections here yet.{canEdit && open && !linkedElsewhere ? ' Upload the open one below.' : ''}</p>}
              <ul className="ws-collections">
                {detail.collections.map((c) => {
                  const isOpen = open?.id === c.id && linkedHere;
                  return (
                    <li key={c.id}>
                      <div className="grow">
                        <b>{c.name}</b>
                        <div className="muted small">
                          {c.items} items · version {c.version} · {c.updatedBy ? `${c.updatedBy}, ` : ''}
                          {ago(c.updatedAt)}
                        </div>
                      </div>
                      {isOpen ? (
                        <span className="muted small">Open now</span>
                      ) : (
                        <button onClick={() => openShared(c.id, c.name)} disabled={!!busy} aria-label={`Open ${c.name}`}>
                          {busy === `open:${c.id}` ? 'Opening…' : 'Open…'}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>

              {open && canEdit && (
                <div className="ws-upload">
                  {linkedElsewhere ? (
                    <p className="muted">
                      “{open.name}” is shared in {status?.workspaceName ?? 'another workspace'}; upload it there.
                    </p>
                  ) : (
                    <>
                      <button className="primary" onClick={() => upload(false)} disabled={!!busy}>
                        {busy === 'upload' ? 'Uploading…' : linkedHere ? `Upload changes to “${open.name}”` : `Upload “${open.name}” here`}
                      </button>
                      <span className="hint">
                        {open.dirty ? 'Unsaved edits are not uploaded: save them first. ' : ''}Everyone in {ws.name} gets the saved files; secrets stay on this computer.
                      </span>
                    </>
                  )}
                  {conflict && (
                    <div className="ws-conflict" role="alert">
                      <p>{conflict}</p>
                      <button className="danger" onClick={() => upload(true)} disabled={!!busy}>
                        Upload anyway
                      </button>
                      <button onClick={() => setConflict(null)}>Cancel</button>
                    </div>
                  )}
                </div>
              )}

              <h4>Members</h4>
              <ul className="ws-members">
                {detail.members.map((m) => (
                  <li key={m.userId}>
                    <div className="avatar small" aria-hidden>
                      {(m.name || m.email).slice(0, 1).toUpperCase()}
                    </div>
                    <div className="grow">
                      {m.name}
                      {m.userId === me ? ' (you)' : ''}
                      <div className="muted small">{m.email}</div>
                    </div>
                    {isOwner ? (
                      <select value={m.role} onChange={(e) => changeRole(m.userId, e.target.value as WorkspaceRoleName)} aria-label={`Role of ${m.email}`} disabled={!!busy}>
                        {ROLES.map((r) => (
                          <option key={r} value={r}>
                            {ROLE_LABEL[r]}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="role-chip">{ROLE_LABEL[m.role]}</span>
                    )}
                    {(isOwner || m.userId === me) && (
                      <button className="link-btn danger-text" onClick={() => remove(m.userId, m.name || m.email)} disabled={!!busy}>
                        {m.userId === me ? 'Leave' : 'Remove'}
                      </button>
                    )}
                  </li>
                ))}
              </ul>

              {isOwner && (
                <>
                  <h4>Invite people</h4>
                  <form className="ws-invite" onSubmit={sendInvite}>
                    <input type="email" value={inviteEmail} onChange={(e) => setInviteEmail(e.target.value)} placeholder="name@company.com" aria-label="Email to invite" spellCheck={false} />
                    <select value={inviteRole} onChange={(e) => setInviteRole(e.target.value as WorkspaceRoleName)} aria-label="Role for the invitation">
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {ROLE_LABEL[r]}
                        </option>
                      ))}
                    </select>
                    <button className="primary" type="submit" disabled={!inviteEmail.trim() || !!busy}>
                      Invite
                    </button>
                  </form>
                  {inviteLink && (
                    <div className="ws-invite-link">
                      <p>
                        Send this link to <b>{inviteLink.email}</b> (it works once, for 7 days). They sign in with that email, Google included, then open Workspaces → Join
                        with an invitation.
                      </p>
                      <div className="ws-copy">
                        <input readOnly value={inviteLink.url} aria-label="Invitation link to send" className="mono" onFocus={(e) => e.target.select()} />
                        <button
                          onClick={async () => {
                            await api.copyText(inviteLink.url);
                            notify('Invitation link copied');
                          }}
                        >
                          Copy
                        </button>
                      </div>
                    </div>
                  )}
                  {detail.invitations.length > 0 && (
                    <ul className="ws-invitations">
                      {detail.invitations.map((i) => (
                        <li key={i.id}>
                          <span className="grow">
                            {i.email} <span className="muted small">· {ROLE_LABEL[i.role]} · expires {new Date(i.expiresAt).toLocaleDateString()}</span>
                          </span>
                          <button
                            className="link-btn"
                            onClick={() =>
                              run('withdraw', async () => {
                                await api.withdrawInvitation(ws.id, i.id);
                                await loadDetail(ws.id);
                              })
                            }
                          >
                            Withdraw
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </>
          )}
        </section>
      </div>
    </Modal>
  );
}
