import { useEffect, useState } from 'react';
import type { Collection, Variable } from '@apitest/core';
import { Modal } from './Modal';
import { api, errorMessage } from '../lib/util';
import { VariableTable } from './VariableTable';
import { globalRows, localPatch, toRows, toVariables, usedRows, type VarRow } from '../lib/var-rows';

/** What is selected in the list on the left. */
type Selection = { kind: 'globals' } | { kind: 'collection' } | { kind: 'env'; id: string | null };

interface Props {
  collection: Collection;
  globals: Variable[];
  /** Environment to show first (the active one). */
  initialEnv?: string;
  onClose: () => void;
  /** After an environment is saved or deleted: the id to select, if any. */
  onEnvSaved: (selected?: string) => void;
  onCollectionSaved: () => void;
  onGlobalsSaved: (globals: Variable[]) => void;
}

export function VariablesEditor(props: Props) {
  const { collection, globals, onClose } = props;
  const envs = collection.environments;
  const localEnv = (id?: string | null) => (id ? (collection.local.environments[id] ?? {}) : {});

  const firstEnv = envs.find((e) => e.id === props.initialEnv) ?? envs[0];
  const [sel, setSel] = useState<Selection>(firstEnv ? { kind: 'env', id: firstEnv.id } : { kind: 'collection' });
  const currentEnv = sel.kind === 'env' ? envs.find((e) => e.id === sel.id) : undefined;
  const [name, setName] = useState(currentEnv?.name ?? 'new environment');
  const [rows, setRows] = useState<VarRow[]>(() => rowsFor(sel));
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [session, setSession] = useState<Record<string, unknown>>({});

  function rowsFor(s: Selection): VarRow[] {
    if (s.kind === 'globals') return globalRows(globals);
    if (s.kind === 'collection') return toRows(collection.variables, collection.local.collection);
    const env = envs.find((e) => e.id === s.id);
    return env ? toRows(env.variables, localEnv(env.id)) : [];
  }

  useEffect(() => {
    void api.getSessionVars(collection.root).then(setSession);
  }, [collection.root]);

  const pick = (s: Selection) => {
    setSel(s);
    setRows(rowsFor(s));
    setName(s.kind === 'env' ? (envs.find((e) => e.id === s.id)?.name ?? 'new environment') : '');
    setError('');
    setSaved('');
  };

  const save = async () => {
    const { rows: used, error: dupError } = usedRows(rows);
    if (dupError) return setError(dupError);
    try {
      if (sel.kind === 'globals') {
        const next = toVariables(used, 'all');
        await api.saveGlobals(next);
        props.onGlobalsSaved(next);
      } else if (sel.kind === 'collection') {
        await api.saveCollectionVariables(collection.root, toVariables(used, 'shared'));
        await api.setLocalState(collection.root, { collection: localPatch(used, collection.local.collection) });
        props.onCollectionSaved();
      } else {
        const n = name.trim();
        if (!n) return setError('Name is required');
        const env = await api.saveEnvironment(collection.root, {
          id: currentEnv?.id,
          path: currentEnv?.path,
          name: n,
          variables: toVariables(used, 'shared'),
        });
        await api.setLocalState(collection.root, { environments: { [env.id]: localPatch(used, localEnv(env.id)) } });
        setSel({ kind: 'env', id: env.id });
        props.onEnvSaved(env.id);
      }
      setError('');
      setSaved('Saved');
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const removeEnv = async () => {
    if (!currentEnv || !confirm(`Move environment "${currentEnv.name}" to the recycle bin? Its local values are removed too.`)) return;
    try {
      await api.deleteEnvironment(collection.root, currentEnv.id);
      props.onEnvSaved(undefined);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const single = sel.kind === 'globals';
  const isSel = (s: Selection) =>
    s.kind === sel.kind && (s.kind !== 'env' || (sel.kind === 'env' && s.id === sel.id));

  return (
    <Modal
      title="Variables"
      wide
      onClose={onClose}
      footer={
        <>
          {error && <span className="error-text">{error}</span>}
          {!error && saved && <span className="pass-text">{saved}</span>}
          <span className="spacer" />
          {currentEnv && (
            <button className="danger" onClick={removeEnv}>
              Delete environment
            </button>
          )}
          <button onClick={onClose}>Close</button>
          <button className="primary" onClick={save}>
            Save
          </button>
        </>
      }
    >
      <div className="env-layout">
        <ul className="env-list">
          <li className="env-list-heading">This machine</li>
          <li>
            <button className={isSel({ kind: 'globals' }) ? 'active' : ''} onClick={() => pick({ kind: 'globals' })}>
              Globals
            </button>
          </li>
          <li className="env-list-heading">This collection</li>
          <li>
            <button className={isSel({ kind: 'collection' }) ? 'active' : ''} onClick={() => pick({ kind: 'collection' })}>
              Collection variables
            </button>
          </li>
          <li className="env-list-heading">Environments</li>
          {envs.map((e) => (
            <li key={e.id}>
              <button className={isSel({ kind: 'env', id: e.id }) ? 'active' : ''} onClick={() => pick({ kind: 'env', id: e.id })}>
                {e.name}
              </button>
            </li>
          ))}
          <li>
            <button className={isSel({ kind: 'env', id: null }) ? 'active' : ''} onClick={() => pick({ kind: 'env', id: null })}>
              + New environment
            </button>
          </li>
        </ul>

        <div className="env-detail">
          {sel.kind === 'env' && (
            <label className="field">
              <span>Environment name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} />
            </label>
          )}
          <p className="hint">
            {sel.kind === 'globals' &&
              'Globals belong to this computer and apply to every collection, with the lowest priority. They are never written into a collection.'}
            {sel.kind === 'collection' && (
              <>
                Shared values are saved in <code>collection.yaml</code>. An environment or folder value with the same name wins. Folder variables are on each folder's page (click the folder).
              </>
            )}
            {sel.kind === 'env' && (
              <>
                Shared values are saved in <code>environments/</code> and committed.
              </>
            )}
            {!single && (
              <>
                {' '}
                Local values and secrets stay in <code>.apitest/local.yaml</code> on this computer, which git ignores.
              </>
            )}
          </p>

          <VariableTable
            rows={rows}
            single={single}
            onChange={(next) => {
              setSaved('');
              setRows(next);
            }}
          />

          <h4>Session variables</h4>
          <p className="hint">Values extracted by requests you sent in this session. They win over everything above.</p>
          {Object.keys(session).length === 0 ? (
            <p className="muted">None yet.</p>
          ) : (
            <>
              <table className="header-table">
                <tbody>
                  {Object.entries(session).map(([k, v]) => (
                    <tr key={k}>
                      <th>{k}</th>
                      <td>{typeof v === 'string' ? v : JSON.stringify(v)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button
                onClick={async () => {
                  await api.clearSessionVars(collection.root);
                  setSession({});
                }}
              >
                Clear session variables
              </button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
