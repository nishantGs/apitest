import { useState } from 'react';
import type { Collection } from '@apitest/core';
import { Modal } from './Modal';
import { allFolders, parentPath } from '../lib/util';

interface Props {
  collection: Collection;
  /** Path of the request or folder being moved. */
  path: string;
  name: string;
  isFolder: boolean;
  onMove: (target: string) => void;
  onClose: () => void;
}

export function MoveDialog({ collection, path, name, isFolder, onMove, onClose }: Props) {
  const current = parentPath(path);
  // A folder can't go into itself or anything inside it.
  const targets = [
    { path: '', label: '(collection root)' },
    ...allFolders(collection.items)
      .filter((f) => !isFolder || (f.path !== path && !f.path.startsWith(path + '/')))
      .map((f) => ({ path: f.path, label: f.path })),
  ].filter((t) => t.path !== current);
  const [target, setTarget] = useState(targets[0]?.path ?? '');

  return (
    <Modal
      title={`Move "${name}"`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!targets.length} onClick={() => onMove(target)}>
            Move
          </button>
        </>
      }
    >
      {targets.length ? (
        <label className="field">
          <span>Move to</span>
          <select value={target} onChange={(e) => setTarget(e.target.value)} autoFocus>
            {targets.map((t) => (
              <option key={t.path} value={t.path}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="muted">There is no other folder to move it to.</p>
      )}
      <p className="hint">You can also drag items in the sidebar. It keeps its id, so open tabs follow it.</p>
    </Modal>
  );
}
