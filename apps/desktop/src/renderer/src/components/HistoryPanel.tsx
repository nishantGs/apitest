import { useEffect, useState } from 'react';
import type { HistoryEntry } from '@shared/ipc';
import { api, METHOD_CLASS, statusClass } from '../lib/util';
import { HistoryCompare } from './HistoryCompare';

interface Props {
  /** Bumped whenever the panel is shown or a request is sent, to reload. */
  refreshKey: number;
  /** Open a copy of the entry (with its response) in a new tab. */
  onOpen: (id: string) => void;
  /** Open a copy in a new tab and send it right away. */
  onResend: (id: string) => void;
}

export function HistoryPanel({ refreshKey, onOpen, onResend }: Props) {
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [comparing, setComparing] = useState<[string, string] | null>(null);

  useEffect(() => {
    void api.listHistory().then((list) => {
      setEntries(list);
      setSelected((s) => s.filter((id) => list.some((e) => e.id === id)));
    });
  }, [refreshKey]);

  const f = filter.trim().toLowerCase();
  const shown = f
    ? entries.filter((e) => `${e.def.name} ${e.result.request.method} ${e.result.request.url} ${e.result.response?.status ?? ''}`.toLowerCase().includes(f))
    : entries;

  const toggle = (id: string) =>
    setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s.slice(-1), id])); // at most two

  const compare = () => {
    // Older on the left.
    const [a, b] = selected.map((id) => entries.findIndex((e) => e.id === id));
    setComparing(a > b ? [selected[0], selected[1]] : [selected[1], selected[0]]);
  };

  return (
    <section className="history">
      <div className="history-header">
        <h2>History</h2>
        <input placeholder="Search name, URL or status" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Search history" />
        <span className="spacer" />
        <button className="primary" disabled={selected.length !== 2} onClick={compare} title="Pick two entries with the checkboxes">
          Compare{selected.length ? ` (${selected.length}/2)` : ''}
        </button>
        <button
          onClick={async () => {
            if (!confirm('Clear all history?')) return;
            await api.clearHistory();
            setEntries([]);
            setSelected([]);
          }}
          disabled={!entries.length}
        >
          Clear
        </button>
      </div>
      <p className="hint">
        Your last 500 sends, with secret values masked. Click one to open a copy, or tick two to compare their responses.
      </p>
      {shown.length === 0 && <p className="muted">{entries.length ? 'No matches.' : 'Nothing here yet.'}</p>}
      <ul className="history-list">
        {shown.map((e) => {
          const res = e.result.response;
          return (
            <li key={e.id} className={selected.includes(e.id) ? 'picked' : ''}>
              <input type="checkbox" checked={selected.includes(e.id)} onChange={() => toggle(e.id)} aria-label={`Select ${e.def.name} for comparing`} />
              <button className="history-open" onClick={() => onOpen(e.id)}>
                <span className={`method-tag ${METHOD_CLASS[e.result.request.method]}`}>{e.result.request.method}</span>
                <span className="history-main">
                  <span className="history-name">{e.def.name}</span>
                  <span className="muted mono history-url">{e.result.request.url}</span>
                </span>
                <span className={`status-pill small ${statusClass(res?.status)}`}>{res ? res.status : 'ERR'}</span>
                <span className="muted history-time">{new Date(e.at).toLocaleString()}</span>
              </button>
              <button className="icon-btn resend" title="Send again" aria-label={`Send ${e.def.name} again`} onClick={() => onResend(e.id)}>
                ↻
              </button>
            </li>
          );
        })}
      </ul>
      {comparing && <HistoryCompare ids={comparing} onClose={() => setComparing(null)} />}
    </section>
  );
}
