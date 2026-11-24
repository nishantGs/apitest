import { useEffect, useState } from 'react';
import {
  ASSERTION_OPS,
  HTTP_METHODS,
  type Assertion,
  type AssertionTarget,
  type Body,
  type HttpMethod,
  type RequestDef,
  type RequestOptions,
  type RetryPolicy,
} from '@apitest/core';
import { AuthEditor } from './AuthEditor';
import { CodeEditor } from './CodeEditor';
import { KeyValueEditor } from './KeyValueEditor';
import { ScriptsEditor } from './ScriptsEditor';
import { VarInput } from './VarInput';
import { formatExpected, METHOD_CLASS, parseExpected, type Draft } from '../lib/util';

interface Props {
  draft: Draft;
  onChange: (d: Draft) => void;
  onSend: () => void;
  onSave: () => void;
  /** Opens the code snippets dialog for this request. */
  onShowCode: () => void;
  sending: boolean;
  dirty: boolean;
  /** Path on disk, or undefined for an unsaved request (from history). */
  path?: string;
  root: string;
  environment?: string;
  /** Someone else is editing this request (shared collection): show it read-only. */
  lockedBy?: string;
  /** Others viewing this request right now (M12 presence). */
  alsoHere?: string[];
}

type Tab = 'params' | 'headers' | 'body' | 'auth' | 'scripts' | 'assert' | 'extract' | 'settings';

const count = (r?: Record<string, string>) => (r ? Object.keys(r).length : 0);

export function RequestEditor({ draft, onChange, onSend, onSave, onShowCode, sending, dirty, path, root, environment, lockedBy, alsoHere }: Props) {
  const locked = !!lockedBy;
  const [tab, setTab] = useState<Tab>('params');
  const def = draft.def;
  const set = (patch: Partial<RequestDef>) => onChange({ ...draft, def: { ...def, ...patch } });
  const setOption = (patch: Partial<RequestOptions>) => {
    const options: RequestOptions = { ...def.options, ...patch };
    for (const k of Object.keys(options) as (keyof RequestOptions)[]) if (options[k] === undefined) delete options[k];
    set({ options: Object.keys(options).length ? options : undefined });
  };
  const scriptCount = (def.scripts?.pre !== undefined ? 1 : 0) + (def.scripts?.post !== undefined ? 1 : 0);

  const tabs: [Tab, string, number?][] = [
    ['params', 'Params', count(def.params)],
    ['headers', 'Headers', count(def.headers)],
    ['body', 'Body'],
    ['auth', 'Auth'],
    ['scripts', 'Scripts', scriptCount],
    ['assert', 'Assertions', def.assert?.length],
    ['extract', 'Extract', count(def.extract)],
    ['settings', 'Settings'],
  ];

  return (
    <section className={`request-editor ${locked ? 'locked' : ''}`}>
      {locked && (
        <div className="lock-notice" role="status">
          🔒 <b>{lockedBy}</b> is editing this request. You can read and send it; editing opens up when they are done.
        </div>
      )}
      <div className="request-title" inert={locked}>
        <input
          className="name-input"
          value={def.name}
          onChange={(e) => set({ name: e.target.value })}
          spellCheck={false}
          aria-label="Request name"
        />
        {alsoHere && alsoHere.length > 0 && (
          <span className="also-here" role="status">
            Also here: {alsoHere.join(', ')}
          </span>
        )}
        <span className="muted path-label">{path ?? 'unsaved'}</span>
      </div>
      <div className="url-bar">
        <div className="url-fields" inert={locked}>
        <select
          className={`method-select ${METHOD_CLASS[def.method]}`}
          value={def.method}
          onChange={(e) => set({ method: e.target.value as HttpMethod })}
          aria-label="Method"
        >
          {HTTP_METHODS.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
        <VarInput
          className="url-input"
          value={def.url}
          placeholder="{{baseUrl}}/path"
          onChange={(url) => set({ url })}
          onEnter={onSend}
          ariaLabel="URL"
        />
        </div>
        <button className="primary" onClick={onSend} disabled={sending} title="Send (Ctrl+Enter)">
          {sending ? 'Sending…' : 'Send'}
        </button>
        <button onClick={onSave} disabled={(!dirty && !!path) || locked} title={locked ? `${lockedBy} is editing this request` : 'Save (Ctrl+S)'}>
          Save
        </button>
        <button className="code-btn" onClick={onShowCode} title="Code snippets: cURL, JavaScript, Python, C#, Go">
          {'</>'}
        </button>
      </div>

      <div className="tabs">
        {tabs.map(([id, label, n]) => (
          <button key={id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>
            {label}
            {n ? <span className="badge">{n}</span> : null}
          </button>
        ))}
      </div>

      <div className="tab-body" inert={locked}>
        {tab === 'params' && (
          <>
            <p className="hint">Query parameters, added to the URL when sent. Values can use {'{{variables}}'}.</p>
            <KeyValueEditor value={def.params} onChange={(params) => set({ params })} />
          </>
        )}
        {tab === 'headers' && <KeyValueEditor value={def.headers} onChange={(headers) => set({ headers })} keyPlaceholder="Header" />}
        {tab === 'body' && <BodyEditor draft={draft} onChange={onChange} />}
        {tab === 'auth' && (
          <AuthEditor
            auth={def.auth}
            onChange={(auth) => set({ auth })}
            inheritLabel="Uses the auth of the closest folder that sets one, else the collection's (folder and collection settings, in the sidebar's ⋯ menu)."
            oauth={{ root, environment, path }}
          />
        )}
        {tab === 'scripts' && <ScriptsEditor scripts={def.scripts} onChange={(scripts) => set({ scripts })} level="request" />}
        {tab === 'assert' && <AssertionsEditor list={def.assert ?? []} onChange={(a) => set({ assert: a.length ? a : undefined })} />}
        {tab === 'extract' && (
          <>
            <p className="hint">
              Save values from the response as variables for later requests. Use a JSONPath like <code>$.id</code>,{' '}
              <code>header:location</code> or <code>status</code>.
            </p>
            <KeyValueEditor value={def.extract} onChange={(extract) => set({ extract })} keyPlaceholder="Variable" valuePlaceholder="$.path" plainValues />
          </>
        )}
        {tab === 'settings' && (
          <div className="request-settings">
            <label className="field inline">
              <span>Timeout (ms)</span>
              <input
                type="number"
                min={0}
                placeholder="30000"
                value={def.timeoutMs ?? ''}
                onChange={(e) => set({ timeoutMs: e.target.value === '' ? undefined : Number(e.target.value) })}
              />
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={def.options?.cookies !== false}
                onChange={(e) => setOption({ cookies: e.target.checked ? undefined : false })}
                aria-label="Use cookies"
              />{' '}
              Send cookies from the cookie jar and keep the cookies this response sets
            </label>
            <label className="field inline">
              <span>Verify TLS certificates</span>
              <select
                value={def.options?.verifyTls === undefined ? 'default' : def.options.verifyTls ? 'on' : 'off'}
                onChange={(e) => setOption({ verifyTls: e.target.value === 'default' ? undefined : e.target.value === 'on' })}
                aria-label="Verify TLS certificates"
              >
                <option value="default">As in Settings → Network</option>
                <option value="on">Always verify</option>
                <option value="off">Don't verify (self-signed test servers)</option>
              </select>
            </label>
            <RetryFields value={def.retries} onChange={(retries) => set({ retries })} />
            <p className="hint">These are saved in the request file, so the CLI uses them too.</p>
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * The request's own `retries:` setting. Empty count = use the run's setting
 * (CLI --retries, the runner's Retries field).
 */
function RetryFields({ value, onChange }: { value?: RetryPolicy; onChange: (v: RetryPolicy | undefined) => void }) {
  // Typed text, so "502, " can be on its way to "502, 503".
  const [statusText, setStatusText] = useState((value?.statuses ?? []).join(', '));
  const shownStatuses = (value?.statuses ?? []).join(', ');
  useEffect(() => {
    // Another source changed the value (reload from disk, undo): show it.
    setStatusText((t) => (parseStatusList(t)?.join(', ') === shownStatuses ? t : shownStatuses));
  }, [shownStatuses]);
  const statusesValid = parseStatusList(statusText) !== null;

  const update = (patch: Partial<RetryPolicy>) => {
    const next: RetryPolicy = { count: value?.count ?? 0, ...value, ...patch };
    if (next.delayMs === undefined) delete next.delayMs;
    if (!next.statuses?.length) delete next.statuses;
    onChange(next);
  };

  return (
    <div className="retry-fields">
      <label className="field inline" title="Send again after a network error or one of the statuses below">
        <span>Retries</span>
        <input
          type="number"
          min={0}
          max={10}
          aria-label="Request retries"
          placeholder="run setting"
          value={value?.count ?? ''}
          onChange={(e) => {
            if (e.target.value === '') return onChange(undefined);
            update({ count: Math.min(10, Math.max(0, Math.floor(Number(e.target.value) || 0))) });
          }}
        />
      </label>
      {value && value.count > 0 && (
        <>
          <label className="field inline">
            <span>on status</span>
            <input
              aria-label="Request retry on status"
              className={`mono ${statusesValid ? '' : 'invalid'}`}
              placeholder="502, 503"
              value={statusText}
              onChange={(e) => {
                setStatusText(e.target.value);
                const list = parseStatusList(e.target.value);
                if (list) update({ statuses: list });
              }}
            />
          </label>
          <label className="field inline">
            <span>first wait (ms)</span>
            <input
              type="number"
              min={0}
              aria-label="Request retry delay"
              placeholder="500"
              value={value.delayMs ?? ''}
              onChange={(e) => update({ delayMs: e.target.value === '' ? undefined : Math.max(0, Number(e.target.value) || 0) })}
            />
          </label>
        </>
      )}
      <span className="muted">Network errors are always retried; the wait doubles each time.</span>
    </div>
  );
}

/** "502, 503" -> [502, 503]; null if something isn't a status code. */
function parseStatusList(text: string): number[] | null {
  const codes = text.split(/[\s,]+/).filter(Boolean).map(Number);
  return codes.every((n) => Number.isInteger(n) && n >= 100 && n <= 599) ? codes : null;
}

const BODY_TYPES: Body['type'][] =['none', 'json', 'text', 'form', 'multipart'];

function BodyEditor({ draft, onChange }: { draft: Draft; onChange: (d: Draft) => void }) {
  const body: Body = draft.def.body ?? { type: 'none' };
  const setBody = (b: Body) => onChange({ ...draft, def: { ...draft.def, body: b.type === 'none' ? undefined : b } });

  const switchType = (type: Body['type']) => {
    if (type === body.type) return;
    switch (type) {
      case 'none':
        return setBody({ type: 'none' });
      case 'json':
        return onChange({ ...draft, def: { ...draft.def, body: { type: 'json', content: {} } }, jsonText: draft.jsonText || '{\n  \n}' });
      case 'text':
        return setBody({ type: 'text', content: '' });
      case 'form':
        return setBody({ type: 'form', fields: {} });
      case 'multipart':
        return setBody({ type: 'multipart' });
    }
  };

  let jsonError = '';
  if (body.type === 'json' && draft.jsonText.trim()) {
    try {
      JSON.parse(draft.jsonText);
    } catch (e) {
      jsonError = (e as Error).message;
    }
  }

  return (
    <div className="body-editor">
      <div className="radio-row">
        {BODY_TYPES.map((t) => (
          <label key={t}>
            <input type="radio" checked={body.type === t} onChange={() => switchType(t)} /> {t}
          </label>
        ))}
      </div>
      {body.type === 'none' && <p className="muted">This request has no body.</p>}
      {body.type === 'json' && (
        <>
          <CodeEditor key="json" language="json" variables value={draft.jsonText} onChange={(jsonText) => onChange({ ...draft, jsonText })} />
          {jsonError ? (
            <p className="error-text">Invalid JSON: {jsonError}</p>
          ) : (
            <p className="hint">Put variables inside strings, e.g. "{'{{userId}}'}".</p>
          )}
        </>
      )}
      {body.type === 'text' && (
        <>
          <label className="field inline">
            <span>Content-Type</span>
            <input
              value={body.contentType ?? ''}
              placeholder="text/plain"
              onChange={(e) => setBody({ ...body, contentType: e.target.value || undefined })}
            />
          </label>
          <CodeEditor key="text" variables value={body.content} onChange={(content) => setBody({ ...body, content })} />
        </>
      )}
      {body.type === 'form' && <KeyValueEditor value={body.fields} onChange={(fields) => setBody({ type: 'form', fields: fields ?? {} })} />}
      {body.type === 'multipart' && (
        <>
          <h4>Fields</h4>
          <KeyValueEditor value={body.fields} onChange={(fields) => setBody({ ...body, fields })} />
          <h4>Files</h4>
          <p className="hint">File paths are relative to the collection folder.</p>
          <KeyValueEditor value={body.files} onChange={(files) => setBody({ ...body, files })} keyPlaceholder="Field" valuePlaceholder="files/photo.png" />
        </>
      )}
    </div>
  );
}

const TARGETS: AssertionTarget[] = ['status', 'responseTime', 'header', 'jsonpath', 'body'];
const needsPath = (t: AssertionTarget) => t === 'header' || t === 'jsonpath';

function AssertionsEditor({ list, onChange }: { list: Assertion[]; onChange: (a: Assertion[]) => void }) {
  // Expected values are edited as text; keep the raw text so "1." or "[1," can be typed.
  const [texts, setTexts] = useState<string[]>(() => list.map((a) => formatExpected(a.expected)));

  const setAt = (i: number, patch: Partial<Assertion>, text?: string) => {
    const next = list.map((a, j) => (j === i ? { ...a, ...patch } : a));
    if (text !== undefined) setTexts((t) => t.map((x, j) => (j === i ? text : x)));
    onChange(next);
  };

  const add = () => {
    setTexts((t) => [...t, '200']);
    onChange([...list, { target: 'status', op: 'equals', expected: 200 }]);
  };

  const remove = (i: number) => {
    setTexts((t) => t.filter((_, j) => j !== i));
    onChange(list.filter((_, j) => j !== i));
  };

  return (
    <div>
      <table className="assert-table">
        <colgroup>
          <col className="assert-target-col" />
          <col className="assert-path-col" />
          <col className="assert-op-col" />
          <col />
          <col className="kv-actions-col" />
        </colgroup>
        <thead>
          <tr>
            <th>Target</th>
            <th>Header / JSONPath</th>
            <th>Operator</th>
            <th>Expected</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((a, i) => (
            <tr key={i}>
              <td>
                <select
                  value={a.target}
                  onChange={(e) => {
                    const target = e.target.value as AssertionTarget;
                    setAt(i, { target, path: needsPath(target) ? (a.path ?? (target === 'jsonpath' ? '$.' : '')) : undefined });
                  }}
                >
                  {TARGETS.map((t) => (
                    <option key={t}>{t}</option>
                  ))}
                </select>
              </td>
              <td>
                {needsPath(a.target) ? (
                  <input
                    value={a.path ?? ''}
                    spellCheck={false}
                    placeholder={a.target === 'header' ? 'content-type' : '$.data[0].id'}
                    onChange={(e) => setAt(i, { path: e.target.value })}
                  />
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td>
                <select
                  value={a.op}
                  onChange={(e) => {
                    const op = e.target.value as Assertion['op'];
                    if (op === 'exists') setAt(i, { op, expected: true }, 'true');
                    else setAt(i, { op });
                  }}
                >
                  {ASSERTION_OPS.map((o) => (
                    <option key={o}>{o}</option>
                  ))}
                </select>
              </td>
              <td>
                <VarInput
                  value={texts[i] ?? formatExpected(a.expected)}
                  placeholder={a.op === 'in' ? '[200, 201]' : a.op === 'type' ? 'string' : ''}
                  onChange={(text) => setAt(i, { expected: parseExpected(text) }, text)}
                  ariaLabel="Expected value"
                />
              </td>
              <td className="kv-actions">
                <button className="icon-btn" title="Remove" onClick={() => remove(i)}>
                  ×
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button onClick={add}>+ Add assertion</button>
      <p className="hint">
        Numbers, true/false and [lists] are typed values; anything else is text. <code>matches</code> takes a regular expression,{' '}
        <code>type</code> takes string, number, boolean, array, object or null.
      </p>
    </div>
  );
}
