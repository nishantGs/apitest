import { useState } from 'react';
import type { Collection } from '@apitest/core';
import type { ImportPreview } from '@shared/ipc';
import { Modal } from './Modal';
import { api, errorMessage } from '../lib/util';

interface Props {
  preview: ImportPreview;
  /** The open collection, if any; environment-only imports go into it. */
  current: Collection | null;
  onClose: () => void;
  onDone: (root: string, kind: 'new' | 'environments', skipped: string[]) => void;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function ImportDialog({ preview, current, onClose, onDone }: Props) {
  const [parentDir, setParentDir] = useState(preview.parentDir);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showAllWarnings, setShowAllWarnings] = useState(false);

  const col = preview.collection;
  const envOnly = !col;
  const canImport = col ? true : !!current;

  const run = async () => {
    setBusy(true);
    setError('');
    try {
      const target = col ? ({ kind: 'new', parentDir } as const) : ({ kind: 'environments', root: current!.root } as const);
      const res = await api.commitImport(preview.id, target);
      onDone(res.root, target.kind, res.skipped);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const change = async () => {
    const dir = await api.chooseImportFolder(parentDir);
    if (dir) setParentDir(dir);
  };

  const warnings = showAllWarnings ? preview.warnings : preview.warnings.slice(0, 6);

  return (
    <Modal
      title="Import"
      wide
      onClose={onClose}
      footer={
        <>
          {error && <span className="error-text">{error}</span>}
          <span className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={run} disabled={!canImport || busy}>
            {busy ? 'Importing…' : col ? 'Create collection' : 'Add environments'}
          </button>
        </>
      }
    >
      <ul className="import-files">
        {preview.files.map((f) => (
          <li key={f.name}>
            <span className="mono">{f.name}</span> <span className="muted">· {f.format}</span>
          </li>
        ))}
      </ul>

      {col && (
        <div className="import-summary">
          <p>
            <b>{col.name}</b> — {plural(col.requests, 'request')}
            {col.folders ? ` in ${plural(col.folders, 'folder')}` : ''}
            {preview.environments.length > 0 && <>, environments: {preview.environments.join(', ')}</>}
          </p>
          <div className="import-dest">
            <span className="muted">Creates a new folder inside</span>
            <span className="mono dest-path" title={parentDir}>
              {parentDir}
            </span>
            <button onClick={change}>Change…</button>
          </div>
          <p className="hint">Existing folders are never overwritten. Requests are saved as YAML files you can commit to git.</p>
        </div>
      )}

      {envOnly && current && (
        <p>
          Add {plural(preview.environments.length, 'environment')} ({preview.environments.join(', ')}) to <b>{current.name}</b>.
          Environments whose name is taken get a number added.
        </p>
      )}
      {envOnly && !current && <p className="error-text">These files only contain environments. Open a collection first, then import them into it.</p>}

      {preview.warnings.length > 0 && (
        <div className="import-warnings">
          <h4>Notes ({preview.warnings.length})</h4>
          <ul>
            {warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
          {preview.warnings.length > warnings.length && (
            <button className="link-btn" onClick={() => setShowAllWarnings(true)}>
              Show all {preview.warnings.length}
            </button>
          )}
        </div>
      )}
      {preview.warnings.length === 0 && col && <p className="pass-text">Everything converted cleanly.</p>}
    </Modal>
  );
}
