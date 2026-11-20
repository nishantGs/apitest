import { useEffect, useRef, useState } from 'react';
import { VarInput } from './VarInput';

interface Row {
  key: string;
  value: string;
}

interface Props {
  value: Record<string, string> | undefined;
  onChange: (value: Record<string, string> | undefined) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  /** Plain text values (no {{variable}} support), e.g. JSONPath expressions. */
  plainValues?: boolean;
}

const toRows = (v?: Record<string, string>): Row[] => Object.entries(v ?? {}).map(([key, value]) => ({ key, value }));

function toRecord(rows: Row[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const r of rows) if (r.key.trim()) out[r.key.trim()] = r.value;
  return Object.keys(out).length ? out : undefined;
}

/**
 * Edits a key/value map as rows. Rows are kept locally so half-typed or
 * duplicate keys don't jump around; the map is emitted on every change.
 */
export function KeyValueEditor({ value, onChange, keyPlaceholder = 'Key', valuePlaceholder = 'Value', plainValues = false }: Props) {
  const [rows, setRows] = useState<Row[]>(() => toRows(value));
  const lastEmitted = useRef(JSON.stringify(value ?? null));

  // Reset when a different value arrives from outside (e.g. another request opened).
  useEffect(() => {
    const incoming = JSON.stringify(value ?? null);
    if (incoming !== lastEmitted.current) {
      lastEmitted.current = incoming;
      setRows(toRows(value));
    }
  }, [value]);

  const update = (next: Row[]) => {
    setRows(next);
    const rec = toRecord(next);
    lastEmitted.current = JSON.stringify(rec ?? null);
    onChange(rec);
  };

  const shown = [...rows, { key: '', value: '' }];

  return (
    <table className="kv">
      {/* Fixed column widths (table-layout: fixed): a long key or value scrolls inside its own field instead of widening the table. */}
      <colgroup>
        <col className="kv-key-col" />
        <col />
        <col className="kv-actions-col" />
      </colgroup>
      <tbody>
        {shown.map((row, i) => {
          const isNew = i === rows.length;
          const set = (patch: Partial<Row>) => {
            const next = [...rows];
            if (isNew) next.push({ ...row, ...patch });
            else next[i] = { ...row, ...patch };
            update(next);
          };
          return (
            <tr key={i}>
              <td>
                <input value={row.key} placeholder={keyPlaceholder} spellCheck={false} onChange={(e) => set({ key: e.target.value })} />
              </td>
              <td>
                {plainValues ? (
                  <input value={row.value} placeholder={valuePlaceholder} spellCheck={false} onChange={(e) => set({ value: e.target.value })} />
                ) : (
                  <VarInput value={row.value} placeholder={valuePlaceholder} onChange={(value) => set({ value })} ariaLabel={valuePlaceholder} />
                )}
              </td>
              <td className="kv-actions">
                {!isNew && (
                  <button className="icon-btn" title="Remove" onClick={() => update(rows.filter((_, j) => j !== i))}>
                    ×
                  </button>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
