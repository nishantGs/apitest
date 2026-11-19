import { useState } from 'react';
import type { BundleSummary, Collection } from '@apitest/core';
import { Modal } from './Modal';
import { allFolders, api, errorMessage } from '../lib/util';

interface Props {
  collection: Collection;
  /** Preselect a folder (from the sidebar's "Export folder…"). */
  initialFolder?: string;
  onClose: () => void;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Exports the collection, or one folder, as an apitest bundle (.apitest.json). */
export function ExportDialog({ collection, initialFolder = '', onClose }: Props) {
  const [folder, setFolder] = useState(initialFolder);
  const [envIds, setEnvIds] = useState<Set<string>>(() => new Set(collection.environments.map((e) => e.id)));
  const [includeExamples, setIncludeExamples] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<{ file: string; summary: BundleSummary } | null>(null);

  const toggleEnv = (id: string) =>
    setEnvIds((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const run = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await api.exportCollection(collection.root, { folder: folder || undefined, environments: [...envIds], includeExamples });
      if (res) setDone(res);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    const s = done.summary;
    return (
      <Modal title="Exported" onClose={onClose} footer={<button className="primary" onClick={onClose}>Done</button>}>
        <p className="pass-text">
          Exported “{s.name}”: {plural(s.requests, 'request')}, {plural(s.folders, 'folder')}, {plural(s.examples, 'example')}
          {s.environments.length ? `, environments: ${s.environments.join(', ')}` : ''}.
        </p>
        <p className="mono export-file">{done.file}</p>
        <p className="hint">Anyone can open it with Import (Postman, OpenAPI or apitest file). Secrets and local values were not included.</p>
      </Modal>
    );
  }

  return (
    <Modal
      title="Export collection"
      onClose={onClose}
      footer={
        <>
          {error && <span className="error-text">{error}</span>}
          <span className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={run} disabled={busy}>
            {busy ? 'Exporting…' : 'Export…'}
          </button>
        </>
      }
    >
      <p className="hint export-intro">
        Saves an apitest bundle (<code>.apitest.json</code>): one file with the requests, folders, examples and the environments you pick. Importing
        it rebuilds the same collection.
      </p>
      <label className="field">
        <span>What to export</span>
        <select value={folder} onChange={(e) => setFolder(e.target.value)} aria-label="What to export">
          <option value="">The whole collection</option>
          {allFolders(collection.items).map((f) => (
            <option key={f.id} value={f.path}>
              Folder: {f.path}
            </option>
          ))}
        </select>
      </label>
      <fieldset className="export-envs">
        <legend>Environments</legend>
        {collection.environments.length === 0 && <p className="muted">This collection has no environments.</p>}
        {collection.environments.map((e) => (
          <label key={e.id} className="check">
            <input type="checkbox" checked={envIds.has(e.id)} onChange={() => toggleEnv(e.id)} /> {e.name}
          </label>
        ))}
      </fieldset>
      <label className="check">
        <input type="checkbox" checked={includeExamples} onChange={(e) => setIncludeExamples(e.target.checked)} /> Include saved examples
      </label>
      <p className="hint">🔒 Secret values and local values are never exported. Secrets travel as empty variables.</p>
    </Modal>
  );
}
