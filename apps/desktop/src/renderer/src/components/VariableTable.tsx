import { emptyRow, type VarRow } from '../lib/var-rows';

interface Props {
  rows: VarRow[];
  onChange: (rows: VarRow[]) => void;
  /** Only one value per variable (globals). Otherwise a shared and a local value. */
  single?: boolean;
}

/** The variables table: on/off, name, shared and local value, secret, description. */
export function VariableTable({ rows, onChange, single = false }: Props) {
  const setRow = (i: number, patch: Partial<VarRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <>
      <table className="kv env-vars">
        <thead>
          <tr>
            <th title="Disabled variables are ignored">On</th>
            <th>Variable</th>
            {single ? (
              <th>Value</th>
            ) : (
              <>
                <th title="Saved in the shared file and committed to git">Shared value</th>
                <th title="Only on this computer. Wins over the shared value">Local value</th>
              </>
            )}
            <th title="Secret values are masked everywhere and never written to shared files">Secret</th>
            <th>Description</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {[...rows, emptyRow()].map((r, i) => {
            const isNew = i === rows.length;
            const set = (patch: Partial<VarRow>) => (isNew ? onChange([...rows, { ...r, ...patch }]) : setRow(i, patch));
            const secretInput = (field: 'shared' | 'local', placeholder: string) => (
              <div className="secret-cell">
                <input
                  type={r.secret && !r.reveal ? 'password' : 'text'}
                  value={r[field]}
                  placeholder={placeholder}
                  spellCheck={false}
                  onChange={(e) => set({ [field]: e.target.value })}
                  aria-label={field === 'local' ? 'Local value' : 'Value'}
                />
                {r.secret && (
                  <button className="icon-btn" title={r.reveal ? 'Hide' : 'Show'} onClick={() => setRow(i, { reveal: !r.reveal })}>
                    {r.reveal ? '🙈' : '👁'}
                  </button>
                )}
                {field === 'local' && !r.secret && r.local !== '' && (
                  <button
                    className="icon-btn copy-up"
                    title="Copy the local value to the shared value (it will be committed)"
                    aria-label={`Copy local value of ${r.key} to shared`}
                    onClick={() => setRow(i, { shared: r.local, local: '' })}
                  >
                    ⇤
                  </button>
                )}
              </div>
            );
            return (
              <tr key={i} className={r.enabled ? '' : 'disabled-row'}>
                <td className="center">
                  <input type="checkbox" checked={r.enabled} disabled={isNew} onChange={(e) => set({ enabled: e.target.checked })} aria-label="Enabled" />
                </td>
                <td>
                  <input value={r.key} placeholder="name" spellCheck={false} onChange={(e) => set({ key: e.target.value })} aria-label="Variable name" />
                </td>
                {single ? (
                  <td>{secretInput('shared', 'value')}</td>
                ) : (
                  <>
                    <td>
                      <input
                        value={r.secret ? '' : r.shared}
                        disabled={r.secret}
                        placeholder={r.secret ? 'secret: local only' : 'value'}
                        spellCheck={false}
                        onChange={(e) => set({ shared: e.target.value })}
                        aria-label="Shared value"
                      />
                    </td>
                    <td>{secretInput('local', r.secret ? 'value' : '(uses shared)')}</td>
                  </>
                )}
                <td className="center">
                  <input
                    type="checkbox"
                    checked={r.secret}
                    disabled={isNew}
                    aria-label="Secret"
                    onChange={(e) =>
                      single
                        ? set({ secret: e.target.checked, reveal: false })
                        : // Making a variable secret moves its shared value to local, so it leaves the shared file.
                          set(e.target.checked ? { secret: true, local: r.local || r.shared, shared: '', reveal: false } : { secret: false })
                    }
                  />
                </td>
                <td>
                  <input value={r.description} onChange={(e) => set({ description: e.target.value })} aria-label="Description" />
                </td>
                <td className="kv-actions">
                  {!isNew && (
                    <button className="icon-btn" title="Remove" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
                      ×
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {!single && (
        <div className="env-actions">
          <button onClick={() => onChange(rows.map((r) => ({ ...r, local: '' })))} disabled={!rows.some((r) => r.local)}>
            Reset local values
          </button>
        </div>
      )}
    </>
  );
}
