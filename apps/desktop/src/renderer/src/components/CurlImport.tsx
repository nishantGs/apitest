import { useState } from 'react';
import type { Collection } from '@apitest/core';
import { Modal } from './Modal';
import { allFolders, api, errorMessage } from '../lib/util';

interface Props {
  collection: Collection;
  onClose: () => void;
  onImported: (path: string) => void;
}

export function CurlImport({ collection, onClose, onImported }: Props) {
  const [text, setText] = useState('');
  const [name, setName] = useState('');
  const [folder, setFolder] = useState('');
  const [error, setError] = useState('');

  const run = async () => {
    try {
      const def = await api.importCurl(text);
      if (name.trim()) def.name = name.trim();
      onImported(await api.createRequest(collection.root, folder, def));
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <Modal
      title="Import from cURL"
      wide
      onClose={onClose}
      footer={
        <>
          {error && <span className="error-text">{error}</span>}
          <span className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={run} disabled={!text.trim()}>
            Import
          </button>
        </>
      }
    >
      <label className="field">
        <span>cURL command</span>
        <textarea
          rows={10}
          autoFocus
          spellCheck={false}
          className="mono"
          placeholder={"curl -X POST 'https://api.example.com/users' \\\n  -H 'Content-Type: application/json' \\\n  -d '{\"name\":\"Ram\"}'"}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      <div className="row-fields">
        <label className="field">
          <span>Name (optional)</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Imported request" />
        </label>
        <label className="field">
          <span>Save in folder</span>
          <select value={folder} onChange={(e) => setFolder(e.target.value)}>
            <option value="">(collection root)</option>
            {allFolders(collection.items).map((f) => (
              <option key={f.path} value={f.path}>
                {f.path}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="hint">Line continuations with \ (bash) or ^ (Windows cmd) are both fine.</p>
    </Modal>
  );
}
