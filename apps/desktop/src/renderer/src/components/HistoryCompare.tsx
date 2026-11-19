import { useEffect, useState } from 'react';
import type { HistoryEntry } from '@shared/ipc';
import { Modal } from './Modal';
import { DiffView } from './DiffView';
import { api, errorMessage, formatBytes } from '../lib/util';
import { comparable } from '../lib/diff';

interface Props {
  /** Two history entry ids: older first. */
  ids: [string, string];
  onClose: () => void;
}

const describe = (e: HistoryEntry) => {
  const r = e.result.response;
  return r ? `${r.status} · ${r.timeMs} ms · ${formatBytes(r.sizeBytes)} · ${new Date(e.at).toLocaleString()}` : `no response · ${new Date(e.at).toLocaleString()}`;
};

/** Side-by-side diff of two responses from history. */
export function HistoryCompare({ ids, onClose }: Props) {
  const [entries, setEntries] = useState<[HistoryEntry, HistoryEntry] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    Promise.all(ids.map((id) => api.getHistoryEntry(id))).then(
      ([a, b]) => (a && b ? setEntries([a, b]) : setError('One of these entries is no longer in history.')),
      (err) => setError(errorMessage(err)),
    );
  }, [ids]);

  const text = (e: HistoryEntry) => {
    const r = e.result.response;
    if (!r) return e.result.error ?? '';
    return r.binary ? `(binary body, ${formatBytes(r.sizeBytes)})` : comparable(r.body, r.json);
  };

  return (
    <Modal title="Compare responses" wide onClose={onClose} footer={<button onClick={onClose}>Close</button>}>
      {error && <p className="error-text">{error}</p>}
      {!entries && !error && <p className="muted">Loading…</p>}
      {entries && (
        <DiffView
          left={{ title: `${entries[0].result.request.method} ${entries[0].def.name}`, meta: describe(entries[0]), text: text(entries[0]) }}
          right={{ title: `${entries[1].result.request.method} ${entries[1].def.name}`, meta: describe(entries[1]), text: text(entries[1]) }}
        />
      )}
    </Modal>
  );
}
