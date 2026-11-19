import type { Variable } from '@apitest/core';

/* Rows of the variables table (VariableTable) and how they map to variables and local values. */

/** One editable variable. For globals (`single`), `shared` holds the only value. */
export interface VarRow {
  key: string;
  shared: string;
  local: string;
  secret: boolean;
  enabled: boolean;
  description: string;
  reveal: boolean;
}

export const emptyRow = (): VarRow => ({ key: '', shared: '', local: '', secret: false, enabled: true, description: '', reveal: false });

/** Rows from shared variables plus this machine's local values. */
export function toRows(vars: Variable[], local: Record<string, string>): VarRow[] {
  const rows: VarRow[] = vars.map((v) => ({
    key: v.key,
    // An old file may still hold a secret's value inline; show it as local, which is where saving moves it.
    shared: v.secret ? '' : (v.value ?? ''),
    local: local[v.key] ?? (v.secret ? (v.value ?? '') : ''),
    secret: !!v.secret,
    enabled: v.enabled !== false,
    description: v.description ?? '',
    reveal: false,
  }));
  for (const [key, value] of Object.entries(local)) {
    if (!vars.some((v) => v.key === key)) rows.push({ ...emptyRow(), key, local: value });
  }
  return rows;
}

export const globalRows = (vars: Variable[]): VarRow[] =>
  vars.map((v) => ({ ...emptyRow(), key: v.key, shared: v.value ?? '', secret: !!v.secret, enabled: v.enabled !== false, description: v.description ?? '' }));

/** Shared variables to write, from rows. Secrets never carry a shared value. */
export function toVariables(rows: VarRow[], withValues: 'shared' | 'all'): Variable[] {
  return rows.map((r) => ({
    key: r.key.trim(),
    ...(r.secret && withValues === 'shared' ? { secret: true } : { value: r.shared }),
    ...(r.secret && withValues === 'all' ? { secret: true } : {}),
    ...(r.enabled ? {} : { enabled: false }),
    ...(r.description.trim() ? { description: r.description.trim() } : {}),
  }));
}

/** The local-state patch that makes `before` equal to the local values in `rows`. */
export function localPatch(rows: VarRow[], before: Record<string, string>): Record<string, string | null> {
  const patch: Record<string, string | null> = {};
  for (const r of rows) if (r.local !== '') patch[r.key.trim()] = r.local;
  for (const k of Object.keys(before)) if (!(k in patch)) patch[k] = null;
  return patch;
}

/** Rows with a name, or an error message if a name is used twice. */
export function usedRows(rows: VarRow[]): { rows: VarRow[]; error?: string } {
  const used = rows.filter((r) => r.key.trim());
  const keys = used.map((r) => r.key.trim());
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  return dup ? { rows: used, error: `"${dup}" is listed twice` } : { rows: used };
}

/** What a list of rows means, for an unsaved-changes check (ignores the show/hide toggles). */
export const rowsKey = (rows: VarRow[]) =>
  JSON.stringify(rows.filter((r) => r.key.trim()).map(({ reveal: _reveal, ...r }) => ({ ...r, key: r.key.trim() })));
