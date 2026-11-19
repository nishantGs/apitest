import { useMemo, useState } from 'react';
import type { RequestResult } from '@apitest/core';
import { CodeEditor } from './CodeEditor';
import { api, describeAssertion, errorMessage, formatBytes, statusClass } from '../lib/util';

interface Props {
  result: RequestResult | null;
  sending: boolean;
  error: string | null;
  /** Set when this is a remembered response from an earlier session, not one just received. */
  fromCache?: boolean;
  /** Saves this response as a named example. Missing for unsaved requests. */
  onSaveExample?: () => void;
  onSaveBody: () => void;
}

type View = 'pretty' | 'raw' | 'headers' | 'tests' | 'console' | 'request';

export function ResponseViewer({ result, sending, error, fromCache, onSaveExample, onSaveBody }: Props) {
  const [view, setView] = useState<View>('pretty');
  const [copied, setCopied] = useState('');
  const res = result?.response;

  const pretty = useMemo(() => {
    if (!res) return '';
    if (res.json !== undefined) return JSON.stringify(res.json, null, 2);
    return res.body;
  }, [res]);

  if (sending) return <section className="response empty">Sending…</section>;
  if (error) return <section className="response empty error-text">{error}</section>;
  if (!result) return <section className="response empty muted">Send a request to see the response here.</section>;

  const failed = result.assertions.filter((a) => !a.passed).length;
  const copyCurl = async () => {
    try {
      await api.copyText(await api.toCurl(result.request));
      setCopied('Copied');
    } catch (err) {
      setCopied(errorMessage(err));
    }
    setTimeout(() => setCopied(''), 1500);
  };

  return (
    <section className="response">
      <div className="response-meta">
        {res ? (
          <>
            <span className={`status-pill ${statusClass(res.status)}`}>
              {res.status} {res.statusText}
            </span>
            <span className="muted">{res.timeMs} ms</span>
            <span className="muted">{formatBytes(res.sizeBytes)}</span>
          </>
        ) : (
          <span className="status-pill status-err">No response</span>
        )}
        {result.assertions.length > 0 && (
          <span className={failed ? 'fail-text' : 'pass-text'}>
            {failed ? `${failed} of ${result.assertions.length} checks failed` : `${result.assertions.length} checks passed`}
          </span>
        )}
        <span className="spacer" />
        {res && onSaveExample && (
          <button onClick={onSaveExample} title="Keep this response as a named example of the request (saved next to it, committed)">
            Save as example
          </button>
        )}
        {res && (
          <button onClick={onSaveBody} title="Save the response body to a file, exactly as received">
            Save body…
          </button>
        )}
        <button onClick={copyCurl} title="Copy the request as sent, as a cURL command">
          {copied || 'Copy as cURL'}
        </button>
      </div>

      {fromCache && result.receivedAt && (
        <div className="banner info">Last response, received {new Date(result.receivedAt).toLocaleString()}. Send to refresh it.</div>
      )}
      {result.error && <div className="banner error">{result.error}</div>}
      {result.unresolved.length > 0 && (
        <div className="banner warn">
          Unresolved variables: {result.unresolved.map((v) => `{{${v}}}`).join(', ')}. Pick an environment or send the request that
          extracts them first.
        </div>
      )}

      <div className="tabs">
        {(
          [
            ['pretty', 'Pretty'],
            ['raw', 'Raw'],
            ['headers', `Headers${res ? ` (${Object.keys(res.headers).length})` : ''}`],
            ['tests', `Tests${result.assertions.length ? ` (${result.assertions.length - failed}/${result.assertions.length})` : ''}`],
            ['console', `Console${result.logs?.length ? ` (${result.logs.length})` : ''}`],
            ['request', 'Request'],
          ] as [View, string][]
        ).map(([id, label]) => (
          <button key={id} className={view === id ? 'active' : ''} onClick={() => setView(id)}>
            {label}
          </button>
        ))}
      </div>

      <div className="tab-body response-body">
        {(view === 'pretty' || view === 'raw') && res?.binary ? (
          <div className="binary-body">
            <p>
              Binary response{res.headers['content-type'] ? ` (${res.headers['content-type']})` : ''}, {formatBytes(res.sizeBytes)}.
            </p>
            <button className="primary" onClick={onSaveBody}>
              Save body…
            </button>
            <p className="hint">The file is saved byte for byte, exactly as the server sent it.</p>
          </div>
        ) : (
          view === 'pretty' && (res ? <CodeEditor key="pretty" language={res.json !== undefined ? 'json' : 'text'} value={pretty} readOnly /> : null)
        )}
        {view === 'raw' && res && !res.binary && <pre className="raw">{res.body || <span className="muted">(empty body)</span>}</pre>}
        {view === 'headers' && res && <HeaderTable headers={res.headers} />}
        {view === 'tests' && (
          <div>
            {result.assertions.length === 0 && <p className="muted">No checks. Add assertions, or at.test() calls in a post-response script.</p>}
            <ul className="test-list">
              {result.assertions.map((a, i) => (
                <li key={i} className={a.passed ? 'pass' : 'fail'}>
                  <span className="test-mark">{a.passed ? '✓' : '✗'}</span>
                  <span>{describeAssertion(a.assertion)}</span>
                  {!a.passed && <div className="test-detail">{a.message}</div>}
                </li>
              ))}
            </ul>
            {Object.keys(result.extracted).length > 0 && (
              <>
                <h4>Extracted variables</h4>
                <HeaderTable headers={Object.fromEntries(Object.entries(result.extracted).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]))} />
              </>
            )}
          </div>
        )}
        {view === 'console' && <ConsoleView logs={result.logs ?? []} />}
        {view === 'request' && (
          <div>
            <p className="mono">
              <b>{result.request.method}</b> {result.request.url}
            </p>
            <HeaderTable headers={result.request.headers} />
            {result.request.bodyPreview && <pre className="raw">{result.request.bodyPreview}</pre>}
          </div>
        )}
      </div>
    </section>
  );
}

/** What scripts printed with console.log/info/warn/error, in order. */
export function ConsoleView({ logs }: { logs: NonNullable<RequestResult['logs']> }) {
  if (!logs.length) return <p className="muted">Nothing logged. Scripts can write here with console.log().</p>;
  return (
    <ul className="console-list" data-testid="console">
      {logs.map((l, i) => (
        <li key={i} className={`console-${l.level}`}>
          <span className="console-source">{l.source}</span>
          <span className="console-message">{l.message}</span>
        </li>
      ))}
    </ul>
  );
}

function HeaderTable({ headers }: { headers: Record<string, string> }) {
  const entries = Object.entries(headers);
  if (!entries.length) return <p className="muted">None.</p>;
  return (
    <table className="header-table">
      <tbody>
        {entries.map(([k, v]) => (
          <tr key={k}>
            <th>{k}</th>
            <td>{v}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
