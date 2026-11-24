import { useCallback, useEffect, useState } from 'react';
import type { TeamRun } from '@apitest/core';
import { api, errorMessage, METHOD_CLASS, statusClass } from '../lib/util';

const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleString();
};

/**
 * Team runs (M12): the runs everyone in the workspace shared for this
 * collection, newest first. A run holds what the runner shows, without
 * bodies or headers; open one to see its failures.
 */
export function TeamRuns({ root, workspaceName, refreshKey }: { root: string; workspaceName: string; refreshKey: number }) {
  const [runs, setRuns] = useState<TeamRun[] | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<Record<string, TeamRun>>({});

  const load = useCallback(async () => {
    try {
      setRuns(await api.listTeamRuns(root));
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [root]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const toggle = async (id: string) => {
    if (open === id) return setOpen(null);
    setOpen(id);
    if (!detail[id]) {
      try {
        const d = await api.getTeamRun(root, id);
        setDetail((m) => ({ ...m, [id]: d }));
      } catch (err) {
        setError(errorMessage(err));
      }
    }
  };

  return (
    <section className="team-runs" aria-label="Team runs">
      <h3>
        Team runs <span className="muted small">· shared in {workspaceName}</span>
        <button className="icon-btn" title="Refresh" onClick={() => void load()}>
          ⟳
        </button>
      </h3>
      {error && <p className="warn-text small">{error}</p>}
      {runs?.length === 0 && <p className="muted small">No runs shared yet. Runs from this runner are shared when “Share results” is ticked.</p>}
      <ul className="run-list team-run-list">
        {runs?.map((t) => {
          const r = t.run;
          const ok = r.passed && !r.stopped;
          const d = detail[t.id]?.run;
          const failed = d?.results.filter((x) => !x.passed) ?? [];
          return (
            <li key={t.id} className={ok ? 'pass' : 'fail'}>
              <div className="run-row" onClick={() => void toggle(t.id)} aria-expanded={open === t.id}>
                <span className="test-mark">{r.stopped ? '■' : ok ? '✓' : '✗'}</span>
                <span className="run-name">{t.by.name}</span>
                <span className="muted">{ago(t.createdAt)}</span>
                <span className="muted run-path">
                  {r.folder ? `${r.folder} · ` : ''}
                  {r.environment ?? 'no environment'}
                  {r.iterations ? ` · ${r.iterations} iterations` : ''}
                  {r.source === 'cli' ? ' · CLI' : ''}
                </span>
                <span className="spacer" />
                <span>
                  {r.totals.requests - r.totals.failedRequests}/{r.totals.requests} passed
                </span>
                <span className="muted">{r.durationMs} ms</span>
              </div>
              {open === t.id && (
                <div className="run-detail">
                  {!d && <p className="muted small">Loading…</p>}
                  {d && failed.length === 0 && (
                    <p className="muted small">
                      All {d.results.length} request{d.results.length === 1 ? '' : 's'} passed.
                    </p>
                  )}
                  {failed.map((x, i) => (
                    <div key={i} className="team-run-failure">
                      <div>
                        <span className={`method-tag ${METHOD_CLASS[x.method]}`}>{x.method}</span> <b>{x.name}</b>
                        {x.iteration !== undefined && <span className="muted"> · iteration {x.iteration + 1}</span>}
                        {x.status !== undefined && <span className={`status-pill small ${statusClass(x.status)}`}>{x.status}</span>}
                      </div>
                      <div className="mono muted small">{x.url}</div>
                      {x.error && <div className="error-text small">{x.error}</div>}
                      {x.failures.map((f, j) => (
                        <div key={j} className="test-detail">
                          ✗ {f}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
