import { useEffect, useState } from 'react';
import type { RequestResult, SavedExample } from '@apitest/core';
import { Modal } from './Modal';
import { CodeEditor } from './CodeEditor';
import { DiffView } from './DiffView';
import { api, errorMessage, formatBytes, statusClass } from '../lib/util';
import { comparable } from '../lib/diff';

interface Props {
  root: string;
  requestId: string;
  requestName: string;
  exampleId: string;
  /** The request's last response in this app (open tab or cache), to compare with. */
  lastResponse: RequestResult | null;
  onClose: () => void;
  onDeleted: () => void;
}

/** A saved example, read-only, with "Compare with last response". */
export function ExampleViewer({ root, requestId, requestName, exampleId, lastResponse, onClose, onDeleted }: Props) {
  const [ex, setEx] = useState<SavedExample | null>(null);
  const [error, setError] = useState('');
  const [view, setView] = useState<'response' | 'request' | 'compare'>('response');
  const [message, setMessage] = useState('');

  useEffect(() => {
    api.getExample(root, requestId, exampleId).then(setEx, (err) => setError(errorMessage(err)));
  }, [root, requestId, exampleId]);

  const saveBody = async () => {
    try {
      const file = await api.saveResponseBody({ root, requestId, exampleId, name: requestName });
      if (file) setMessage(`Saved ${file}`);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const remove = async () => {
    if (!ex || !confirm(`Delete example "${ex.name}"?`)) return;
    try {
      await api.deleteExample(root, requestId, exampleId);
      onDeleted();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const res = ex?.response;
  const last = lastResponse?.response;
  const pretty = res?.body !== undefined ? comparable(res.body) : '';

  return (
    <Modal
      title={ex ? `Example: ${ex.name}` : 'Example'}
      wide
      onClose={onClose}
      footer={
        <>
          {error && <span className="error-text">{error}</span>}
          {!error && message && <span className="muted">{message}</span>}
          <span className="spacer" />
          <button className="danger" onClick={remove} disabled={!ex}>
            Delete
          </button>
          <button onClick={saveBody} disabled={!ex}>
            Save body…
          </button>
          <button onClick={onClose}>Close</button>
        </>
      }
    >
      {!ex && !error && <p className="muted">Loading…</p>}
      {ex && res && (
        <>
          <div className="response-meta example-meta">
            <span className={`status-pill ${statusClass(res.status)}`}>
              {res.status} {res.statusText}
            </span>
            {res.timeMs !== undefined && <span className="muted">{res.timeMs} ms</span>}
            <span className="muted">Saved {new Date(ex.savedAt).toLocaleString()}</span>
            <span className="spacer" />
            <span className="muted read-only-tag">Read-only</span>
          </div>
          <div className="tabs">
            {(
              [
                ['response', 'Response'],
                ['request', 'Request'],
                ['compare', 'Compare with last response'],
              ] as const
            ).map(([id, label]) => (
              <button key={id} className={view === id ? 'active' : ''} onClick={() => setView(id)}>
                {label}
              </button>
            ))}
          </div>
          <div className="example-body">
            {view === 'response' &&
              (res.binary ? (
                <p className="muted">Binary body ({res.headers['content-type'] ?? 'unknown type'}). Use “Save body…” to open it.</p>
              ) : (
                <CodeEditor key="ex" language={/^\s*[[{]/.test(pretty) ? 'json' : 'text'} value={pretty} readOnly />
              ))}
            {view === 'request' && (
              <div>
                <p className="mono">
                  <b>{ex.request.method}</b> {ex.request.url}
                </p>
                <table className="header-table">
                  <tbody>
                    {Object.entries(ex.request.headers).map(([k, v]) => (
                      <tr key={k}>
                        <th>{k}</th>
                        <td>{v}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {ex.request.body && <pre className="raw">{ex.request.body}</pre>}
              </div>
            )}
            {view === 'compare' &&
              (!last ? (
                <p className="muted">There is no response for “{requestName}” yet. Send the request, then compare.</p>
              ) : res.binary || last.binary ? (
                <p className="muted">Binary bodies can't be compared line by line.</p>
              ) : (
                <DiffView
                  left={{ title: `Example: ${ex.name}`, meta: `${res.status}`, text: pretty }}
                  right={{
                    title: 'Last response',
                    meta: `${last.status} · ${last.timeMs} ms · ${formatBytes(last.sizeBytes)}${lastResponse?.receivedAt ? ` · ${new Date(lastResponse.receivedAt).toLocaleString()}` : ''}`,
                    text: comparable(last.body, last.json),
                  }}
                />
              ))}
          </div>
        </>
      )}
    </Modal>
  );
}
