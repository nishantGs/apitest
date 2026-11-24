import { useEffect, useState } from 'react';
import type { GitFileState, GitStatus, SharedCheck } from '@apitest/core';
import { Modal } from './Modal';
import { api, errorMessage } from '../lib/util';

export const GIT_MARK: Record<GitFileState, { letter: string; label: string }> = {
  modified: { letter: 'M', label: 'changed' },
  new: { letter: '+', label: 'new' },
  deleted: { letter: '−', label: 'deleted' },
  renamed: { letter: 'R', label: 'renamed' },
  conflict: { letter: '!', label: 'merge conflict' },
};

/**
 * Git (M9): where the collection stands in git, and the commit check. The
 * app only reads git: committing, pulling and pushing stay in your git tool.
 */
export function GitDialog({ root, status, onClose, onRefresh }: { root: string; status: GitStatus | null; onClose: () => void; onRefresh: () => void }) {
  const [check, setCheck] = useState<SharedCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Fresh when opened: files outside the collection (a README, notes) change git status without a reload.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => onRefresh(), []);

  const runCheck = async () => {
    setBusy(true);
    setError('');
    try {
      setCheck(await api.checkBeforeCommit(root));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const st = status;
  return (
    <Modal
      title="Git"
      wide
      onClose={onClose}
      footer={
        <>
          <span className="hint grow">apitest reads git, it never changes it: commit, pull and push in your git tool. Also on the command line: apitest check</span>
          <button onClick={onClose}>Close</button>
        </>
      }
    >
      <div className="git-dialog">
        {!st ? (
          <p className="muted">Loading…</p>
        ) : !st.repo ? (
          <p className="muted">
            {st.reason === 'git-missing'
              ? 'git is not installed (or not on the PATH), so the app can’t show git status. The commit check below still works.'
              : st.reason === 'not-a-repo'
                ? 'This collection is not in a git repository. The commit check below still works.'
                : `git status failed: ${st.message ?? 'unknown error'}`}
          </p>
        ) : (
          <>
            <p className="git-branch">
              ⎇ <b>{st.branch ?? 'detached HEAD'}</b>
              {st.upstream && <span className="muted"> → {st.upstream}</span>}
              {st.ahead > 0 && <span className="git-count"> ↑{st.ahead} to push</span>}
              {st.behind > 0 && <span className="git-count"> ↓{st.behind} to pull</span>}
              <button className="icon-btn" title="Refresh" onClick={onRefresh}>
                ⟳
              </button>
            </p>
            {st.files.length === 0 ? (
              <p className="muted">No changes in this collection since the last commit.</p>
            ) : (
              <ul className="git-files" aria-label="Changed files">
                {st.files.map((f) => (
                  <li key={f.path} className={`git-${f.state}`}>
                    <span className={`git-mark git-${f.state}`} title={GIT_MARK[f.state].label}>
                      {GIT_MARK[f.state].letter}
                    </span>
                    <span className="mono grow">
                      {f.from ? `${f.from} → ` : ''}
                      {f.path}
                    </span>
                    <span className="muted small">
                      {GIT_MARK[f.state].label}
                      {f.staged && f.state !== 'conflict' ? ', staged' : ''}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {st.files.some((f) => f.state === 'conflict') && (
              <p className="warn-text">Files marked ! have merge conflicts. Open them in your editor, keep the right lines, remove the &lt;&lt;&lt;&lt;&lt;&lt;&lt; ======= &gt;&gt;&gt;&gt;&gt;&gt;&gt; lines and save.</p>
            )}
          </>
        )}

        <h4>Check before commit</h4>
        <p className="muted small">Makes sure nothing that belongs to this computer would be committed: .apitest/ (local values, secrets, tokens) and secret values in shared files.</p>
        <button onClick={() => void runCheck()} disabled={busy}>
          {busy ? 'Checking…' : 'Check before commit'}
        </button>
        {error && <p className="error-text">{error}</p>}
        {check &&
          (check.ok ? (
            <p className="pass-text" role="status">
              ✓ Nothing local would be committed ({check.files} files checked).
            </p>
          ) : (
            <ul className="git-problems" role="alert" aria-label="Commit check problems">
              {check.problems.map((p, i) => (
                <li key={i}>✗ {p.message}</li>
              ))}
            </ul>
          ))}
      </div>
    </Modal>
  );
}
