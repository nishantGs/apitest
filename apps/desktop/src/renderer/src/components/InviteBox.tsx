import { useState, type FormEvent } from 'react';
import type { InviteOutcome, WorkspaceRoleName } from '@shared/ipc';
import { api, errorMessage } from '../lib/util';

const ROLE_LABEL: Record<WorkspaceRoleName, string> = { owner: 'Owner', editor: 'Can edit', viewer: 'Can view' };
const ROLES: WorkspaceRoleName[] = ['editor', 'viewer', 'owner'];

/**
 * Invite by email with a role (M11c). People with a proven email are added
 * at once; others get an invitation, emailed when the server can send mail,
 * otherwise a link to send by hand.
 */
export function InviteBox({ workspaceId, workspaceName, onInvited, notify }: { workspaceId: string; workspaceName: string; onInvited: () => void; notify: (text: string, error?: boolean) => void }) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<WorkspaceRoleName>('editor');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [outcome, setOutcome] = useState<InviteOutcome | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await api.inviteToWorkspace(workspaceId, email, role);
      setOutcome(res);
      setEmail('');
      onInvited();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const copy = async (url: string) => {
    await api.copyText(url);
    notify('Invitation link copied');
  };

  return (
    <div className="invite-box">
      <form className="ws-invite" onSubmit={submit}>
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" aria-label="Email to invite" spellCheck={false} />
        <select value={role} onChange={(e) => setRole(e.target.value as WorkspaceRoleName)} aria-label="Role for the invitation">
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABEL[r]}
            </option>
          ))}
        </select>
        <button className="primary" type="submit" disabled={!email.trim() || busy}>
          {busy ? 'Inviting…' : 'Invite'}
        </button>
      </form>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {outcome && (
        <div className="ws-invite-link" role="status" aria-label="Invitation result">
          {outcome.added ? (
            <p>
              ✓ <b>{outcome.email}</b> can open “{workspaceName}” now{outcome.emailed ? ' (we let them know by email)' : ''}.
            </p>
          ) : outcome.emailed ? (
            <p>
              ✓ Invitation emailed to <b>{outcome.email}</b>. They sign in with that address and find “{workspaceName}” under Shared.
            </p>
          ) : (
            <p>
              {outcome.emailError ? `${outcome.emailError} ` : ''}Send this link to <b>{outcome.email}</b> (it works once, for 7 days). They sign in with that email,
              Google included, and paste it under Shared → Paste an invitation link.
            </p>
          )}
          {outcome.url && (
            <div className="ws-copy">
              <input readOnly value={outcome.url} aria-label="Invitation link to send" className="mono" onFocus={(e) => e.target.select()} />
              <button type="button" onClick={() => void copy(outcome.url!)}>
                Copy link
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
