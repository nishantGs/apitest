import { Fragment, useEffect, useRef, useState } from 'react';
import type { Collection, RequestResult, RetryPolicy, RunSummary } from '@apitest/core';
import type { DataFileInfo, ReportFormat } from '@shared/ipc';
import { allFolders, api, describeAssertion, errorMessage, METHOD_CLASS, statusClass, storageGet, storageSet } from '../lib/util';
import { ConsoleView } from './ResponseViewer';
import { TeamRuns } from './TeamRuns';

interface Props {
  collection: Collection;
  /** Selected environment id. */
  environment?: string;
  /** Folder chosen from the sidebar's "Run folder". Changes when the user picks another. */
  folderRequest: { folder: string; nonce: number } | null;
  /** The collection is shared in this workspace: runs can be shared with it (M12 team runs). */
  sharedIn?: string;
  /** Goes up when someone shares a run: Team runs reload. */
  teamRunsKey?: number;
}

interface Row {
  index: number;
  name: string;
  path: string;
  iteration?: number;
  result?: RequestResult;
}

/** "502, 503" -> [502, 503]; null when something is not a status code. */
function parseStatuses(text: string): number[] | null {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  const codes = parts.map(Number);
  return codes.every((n) => Number.isInteger(n) && n >= 100 && n <= 599) ? codes : null;
}

export function RunnerPanel({ collection, environment, folderRequest, sharedIn, teamRunsKey = 0 }: Props) {
  /** Share results with the workspace (on by default; remembered per collection on this computer). */
  const shareKey = `runner:share:${collection.root}`;
  const [share, setShare] = useState(() => storageGet(shareKey) !== '0');
  const [sharedKey, setSharedKey] = useState(0);
  const [folder, setFolder] = useState('');
  const [bail, setBail] = useState(false);
  const [delayMs, setDelayMs] = useState(0);
  const [data, setData] = useState<DataFileInfo | null>(null);
  /** Empty = default (data rows, else 1). */
  const [iterations, setIterations] = useState('');
  const [retries, setRetries] = useState(0);
  const [retryOn, setRetryOn] = useState('502, 503, 504');
  const [failedOnly, setFailedOnly] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState<RunSummary | null>(null);
  const [stopped, setStopped] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [open, setOpen] = useState<Set<number>>(new Set());
  const runIdRef = useRef<string | null>(null);
  /** The last run started here: its "shared" event comes after "done". */
  const lastRunRef = useRef<string | null>(null);

  useEffect(() => {
    if (folderRequest) setFolder(folderRequest.folder);
  }, [folderRequest]);

  // A data file belongs to the collection it was picked for.
  useEffect(() => setData(null), [collection.root]);

  useEffect(
    () =>
      api.onRunEvent((e) => {
        if (e.type === 'shared' ? e.runId !== lastRunRef.current : e.runId !== runIdRef.current) return;
        switch (e.type) {
          case 'requestStart':
            setTotal(e.total);
            setRows((rs) => [...rs, { index: e.index, name: e.name, path: e.path, iteration: e.iteration }]);
            break;
          case 'result':
            setRows((rs) => rs.map((r) => (r.index === e.index ? { ...r, result: e.result } : r)));
            if (!e.result.passed) setOpen((s) => new Set(s).add(e.index));
            break;
          case 'done':
            setSummary(e.summary);
            setStopped(e.stopped);
            runIdRef.current = null;
            setRunId(null);
            break;
          case 'shared':
            if (e.error) setMessage(`The results could not be shared: ${e.error}`);
            else {
              setMessage(`Results shared with ${e.workspaceName ?? 'the workspace'}`);
              setSharedKey((k) => k + 1);
            }
            return;
          case 'error':
            setError(e.message);
            runIdRef.current = null;
            setRunId(null);
            break;
        }
      }),
    [],
  );

  const retryStatuses = parseStatuses(retryOn);
  const iterationCount = iterations.trim() === '' ? undefined : Number(iterations);
  const iterationsValid = iterationCount === undefined || (Number.isInteger(iterationCount) && iterationCount >= 1);

  const start = async (only?: string[]) => {
    if (!iterationsValid) return setError('Iterations must be a whole number of at least 1');
    if (retries > 0 && !retryStatuses) return setError('Retry on: list status codes separated by commas, e.g. 502, 503');
    setRows([]);
    setSummary(null);
    setError('');
    setMessage('');
    setStopped(false);
    setOpen(new Set());
    setTotal(0);
    const policy: RetryPolicy | undefined = retries > 0 ? { count: retries, statuses: retryStatuses ?? [] } : undefined;
    try {
      const id = crypto.randomUUID();
      runIdRef.current = id;
      lastRunRef.current = id;
      setRunId(id);
      await api.startRun({
        runId: id,
        root: collection.root,
        environment,
        folder,
        bail,
        delayMs,
        dataFile: data?.path,
        iterations: iterationCount,
        retries: policy,
        only,
        share: !!sharedIn && share,
      });
    } catch (err) {
      runIdRef.current = null;
      setRunId(null);
      setError(errorMessage(err));
    }
  };

  const pickData = async () => {
    setError('');
    try {
      const picked = await api.pickDataFile(collection.root);
      if (picked) setData(picked);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const exportReport = async (format: ReportFormat) => {
    if (!summary) return;
    try {
      const file = await api.exportReport(collection.root, summary, format);
      if (file) setMessage(`Saved ${file}`);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const done = rows.filter((r) => r.result).length;
  const folders = allFolders(collection.items);
  const failedPaths = summary ? [...new Set(summary.results.filter((r) => !r.passed && r.path).map((r) => r.path!))] : [];
  const retried = summary?.results.filter((r) => r.attempts).length ?? 0;
  const shown = failedOnly ? rows.filter((r) => r.result && !r.result.passed) : rows;
  const busy = !!runId;

  return (
    <section className="runner">
      <h2>Collection runner</h2>
      <div className="runner-options">
        <label className="field inline">
          <span>Run</span>
          <select value={folder} onChange={(e) => setFolder(e.target.value)} disabled={busy}>
            <option value="">Whole collection</option>
            {folders.map((f) => (
              <option key={f.path} value={f.path}>
                {f.path}
              </option>
            ))}
          </select>
        </label>
        <div className="field inline data-file">
          <span>Data</span>
          {data ? (
            <span className="data-chip" title={`${data.path}\nColumns: ${data.columns.join(', ')}`}>
              <b>{data.name}</b>
              <span className="muted">
                {data.rows} row{data.rows === 1 ? '' : 's'} · {data.columns.join(', ')}
              </span>
              <button className="icon-btn" aria-label="Remove data file" title="Remove data file" disabled={busy} onClick={() => setData(null)}>
                ×
              </button>
            </span>
          ) : (
            <button onClick={pickData} disabled={busy} title="A CSV file (first line = column names) or a JSON array of objects. The requests run once per row.">
              Data file…
            </button>
          )}
        </div>
        <label className="field inline">
          <span>Iterations</span>
          <input
            type="number"
            min={1}
            className={iterationsValid ? '' : 'invalid'}
            aria-label="Iterations"
            placeholder={String(data?.rows ?? 1)}
            value={iterations}
            disabled={busy}
            onChange={(e) => setIterations(e.target.value)}
          />
        </label>
        <label className="field inline">
          <span>Delay (ms)</span>
          <input type="number" min={0} value={delayMs} disabled={busy} onChange={(e) => setDelayMs(Math.max(0, Number(e.target.value) || 0))} />
        </label>
      </div>
      <div className="runner-options">
        <label className="field inline" title="Send a request again after a network error or one of the listed statuses. Requests with their own retries setting keep it.">
          <span>Retries</span>
          <input
            type="number"
            min={0}
            max={10}
            aria-label="Retries"
            value={retries}
            disabled={busy}
            onChange={(e) => setRetries(Math.min(10, Math.max(0, Math.floor(Number(e.target.value) || 0))))}
          />
        </label>
        {retries > 0 && (
          <label className="field inline">
            <span>on status</span>
            <input
              className={`retry-on ${retryStatuses ? '' : 'invalid'}`}
              aria-label="Retry on status"
              value={retryOn}
              disabled={busy}
              placeholder="502, 503"
              onChange={(e) => setRetryOn(e.target.value)}
            />
          </label>
        )}
        <label className="check">
          <input type="checkbox" checked={bail} disabled={busy} onChange={(e) => setBail(e.target.checked)} /> Stop at first failure
        </label>
        {sharedIn && (
          <label className="check" title="Everyone in the workspace sees the results under Team runs: names, statuses, times and failures. Never bodies, headers or secrets.">
            <input
              type="checkbox"
              checked={share}
              disabled={busy}
              onChange={(e) => {
                setShare(e.target.checked);
                storageSet(shareKey, e.target.checked ? '1' : '0');
              }}
            />{' '}
            Share results with {sharedIn}
          </label>
        )}
        <span className="muted">Environment: {collection.environments.find((e) => e.id === environment)?.name ?? 'none'}</span>
        <span className="spacer" />
        {busy ? (
          <button className="danger" onClick={() => api.stopRun(runId!)}>
            Stop
          </button>
        ) : (
          <button className="primary" onClick={() => start()}>
            Run
          </button>
        )}
      </div>
      <p className="hint">Runs use the saved files on disk. Save your changes first.</p>

      {(busy || rows.length > 0) && (
        <div className="progress">
          <div className="progress-bar" style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
        </div>
      )}

      {error && <div className="banner error">{error}</div>}

      {summary && (
        <div className={`run-summary ${summary.passed && !stopped ? 'pass' : 'fail'}`}>
          <b>{stopped ? 'Stopped' : summary.passed ? 'All passed' : 'Failed'}</b>
          <span>
            Requests: {summary.totals.requests - summary.totals.failedRequests}/{summary.totals.requests} passed
          </span>
          <span>
            Assertions: {summary.totals.assertions - summary.totals.failedAssertions}/{summary.totals.assertions} passed
          </span>
          {summary.iterations && <span>Iterations: {summary.iterations}</span>}
          {retried > 0 && <span className="warn-text">Retried: {retried}</span>}
          <span>{summary.durationMs} ms</span>
          <span className="spacer" />
          {failedPaths.length > 0 && (
            <button onClick={() => start(failedPaths)} title={failedPaths.join('\n')}>
              Re-run failed ({failedPaths.length})
            </button>
          )}
          <button onClick={() => exportReport('html')}>Export HTML</button>
          <button onClick={() => exportReport('junit')}>Export JUnit</button>
          <button onClick={() => exportReport('json')}>Export JSON</button>
        </div>
      )}
      {message && <p className="muted">{message}</p>}

      {rows.length > 0 && (
        <label className="check run-filter">
          <input type="checkbox" checked={failedOnly} onChange={(e) => setFailedOnly(e.target.checked)} /> Failures only
        </label>
      )}

      <ul className="run-list">
        {shown.map((r, i) => {
          const res = r.result;
          const isOpen = open.has(r.index);
          const newIteration = r.iteration !== undefined && r.iteration !== shown[i - 1]?.iteration;
          return (
            <Fragment key={r.index}>
              {newIteration && <li className="run-iteration">Iteration {r.iteration! + 1}</li>}
              <li className={res ? (res.passed ? 'pass' : 'fail') : 'running'}>
                <div
                  className="run-row"
                  onClick={() =>
                    setOpen((s) => {
                      const n = new Set(s);
                      if (n.has(r.index)) n.delete(r.index);
                      else n.add(r.index);
                      return n;
                    })
                  }
                >
                  <span className="test-mark">{res ? (res.passed ? '✓' : '✗') : '…'}</span>
                  {res && <span className={`method-tag ${METHOD_CLASS[res.request.method]}`}>{res.request.method}</span>}
                  <span className="run-name">{r.name}</span>
                  <span className="muted run-path">{r.path}</span>
                  <span className="spacer" />
                  {res?.attempts && (
                    <span className="attempts" title={`Sent ${res.attempts} times`}>
                      {res.attempts} attempts
                    </span>
                  )}
                  {res?.response && (
                    <>
                      <span className={`status-pill small ${statusClass(res.response.status)}`}>{res.response.status}</span>
                      <span className="muted">{res.response.timeMs} ms</span>
                    </>
                  )}
                </div>
                {res && isOpen && (
                  <div className="run-detail">
                    <p className="mono muted">{res.request.url}</p>
                    {res.error && <p className="error-text">{res.error}</p>}
                    {res.unresolved.length > 0 && <p className="warn-text">Unresolved: {res.unresolved.join(', ')}</p>}
                    <ul className="test-list">
                      {res.assertions.map((a, j) => (
                        <li key={j} className={a.passed ? 'pass' : 'fail'}>
                          <span className="test-mark">{a.passed ? '✓' : '✗'}</span>
                          <span>{describeAssertion(a.assertion)}</span>
                          {!a.passed && <div className="test-detail">{a.message}</div>}
                        </li>
                      ))}
                    </ul>
                    {res.logs?.length ? <ConsoleView logs={res.logs} /> : null}
                  </div>
                )}
              </li>
            </Fragment>
          );
        })}
        {failedOnly && rows.length > 0 && shown.length === 0 && <li className="muted run-empty">No failures{busy ? ' so far' : ''}.</li>}
      </ul>
      {sharedIn && <TeamRuns root={collection.root} workspaceName={sharedIn} refreshKey={teamRunsKey + sharedKey} />}
    </section>
  );
}
