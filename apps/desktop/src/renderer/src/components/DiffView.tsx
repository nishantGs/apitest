import { useMemo, useState } from 'react';
import { sideBySide } from '../lib/diff';

interface Side {
  title: string;
  /** e.g. "200 OK · 34 ms · 1.2 KB" */
  meta?: string;
  text: string;
}

interface Props {
  left: Side;
  right: Side;
}

const MAX_LINES = 20_000;

/** Side-by-side line diff. Unchanged runs can be collapsed to keep the changes in view. */
export function DiffView({ left, right }: Props) {
  const [onlyChanges, setOnlyChanges] = useState(false);
  const tooBig = left.text.split('\n').length + right.text.split('\n').length > MAX_LINES;
  const rows = useMemo(() => (tooBig ? [] : sideBySide(left.text, right.text)), [left.text, right.text, tooBig]);
  const changes = rows.filter((r) => r.kind !== 'same').length;

  // With "only changes", keep 2 lines of context around each change.
  const visible = useMemo(() => {
    if (!onlyChanges) return rows.map((r, i) => ({ r, i }));
    const keep = new Set<number>();
    rows.forEach((r, i) => {
      if (r.kind !== 'same') for (let j = i - 2; j <= i + 2; j++) keep.add(j);
    });
    return rows.map((r, i) => ({ r, i })).filter(({ i }) => keep.has(i));
  }, [rows, onlyChanges]);

  return (
    <div className="diff">
      <div className="diff-toolbar">
        <span className={changes ? 'fail-text' : 'pass-text'}>
          {tooBig ? 'Too large to compare line by line' : changes ? `${changes} changed line${changes === 1 ? '' : 's'}` : 'Bodies are identical'}
        </span>
        <span className="muted">JSON is compared with keys sorted.</span>
        <span className="spacer" />
        <label className="check">
          <input type="checkbox" checked={onlyChanges} onChange={(e) => setOnlyChanges(e.target.checked)} /> Only changes
        </label>
      </div>
      <div className="diff-head">
        <div>
          <b>{left.title}</b> {left.meta && <span className="muted">{left.meta}</span>}
        </div>
        <div>
          <b>{right.title}</b> {right.meta && <span className="muted">{right.meta}</span>}
        </div>
      </div>
      {!tooBig && (
        <div className="diff-body" role="table" aria-label="Differences">
          {visible.map(({ r, i }, n) => {
            const gap = onlyChanges && n > 0 && visible[n - 1].i !== i - 1;
            return (
              <div key={i} className={`diff-row ${r.kind}`} role="row">
                {gap && <div className="diff-gap">⋯</div>}
                <span className="diff-no">{r.leftNo ?? ''}</span>
                <span className="diff-cell left">{r.left ?? ''}</span>
                <span className="diff-no">{r.rightNo ?? ''}</span>
                <span className="diff-cell right">{r.right ?? ''}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
