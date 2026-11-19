import { useState } from 'react';
import type { ScriptSet, ScriptSource } from '@apitest/core';
import { CodeEditor } from './CodeEditor';

interface Props {
  scripts?: ScriptSet;
  onChange: (s: ScriptSet | undefined) => void;
  /** Where these scripts live, for the explanation of the run order. */
  level: 'request' | 'folder' | 'collection';
}

type Phase = 'pre' | 'post';

/** Small starting points, inserted at the end of the script. */
const SNIPPETS: Record<Phase, [string, string][]> = {
  pre: [
    ['Set a variable', `at.variables.set('requestId', at.uuid());`],
    ['Add a header', `at.request.headers['X-Request-Id'] = at.uuid();`],
    [
      'Sign with HMAC',
      `const timestamp = String(Date.now());\nat.request.headers['X-Timestamp'] = timestamp;\nat.request.headers['X-Signature'] = at.crypto.hmacSha256(at.environment.get('signingKey'), timestamp + '.' + at.request.body);`,
    ],
    ['Log', `console.log(at.request.method, at.request.url);`],
  ],
  post: [
    ['Status is 200', `at.test('status is 200', () => {\n  at.expect(at.response.status).toBe(200);\n});`],
    ['Check a field', `at.test('has an id', () => {\n  at.expect(at.response.json()).toHaveProperty('id');\n});`],
    ['Save a value', `at.environment.set('userId', at.response.json().id);`],
    ['Log', `console.log(at.response.status, at.response.text());`],
  ],
};

const ORDER: Record<Props['level'], string> = {
  request: 'Pre-request scripts run collection → folders → request; post-response scripts run request → folders → collection.',
  folder: 'Runs around every request in this folder (and its subfolders), after the collection’s pre-request script and before its post-response script.',
  collection: 'Runs around every request in the collection: its pre-request script first, its post-response script last.',
};

/** Pre-request and post-response scripts, inline or from a .js file in the collection. */
export function ScriptsEditor({ scripts, onChange, level }: Props) {
  const [phase, setPhase] = useState<Phase>('pre');
  const source = scripts?.[phase];
  const isFile = typeof source === 'object';

  const setSource = (s: ScriptSource | undefined) => {
    const next: ScriptSet = { ...scripts, [phase]: s };
    if (next[phase] === undefined || next[phase] === '') delete next[phase];
    onChange(next.pre === undefined && next.post === undefined ? undefined : next);
  };
  const code = typeof source === 'string' ? source : '';
  const insert = (snippet: string) => setSource(code.trim() ? `${code.replace(/\s*$/, '')}\n\n${snippet}\n` : `${snippet}\n`);

  const has = (p: Phase) => scripts?.[p] !== undefined;
  return (
    <div className="scripts-editor">
      <div className="radio-row">
        {(
          [
            ['pre', 'Pre-request'],
            ['post', 'Post-response'],
          ] as [Phase, string][]
        ).map(([p, label]) => (
          <button key={p} className={`seg ${phase === p ? 'active' : ''}`} onClick={() => setPhase(p)}>
            {label}
            {has(p) && <span className="dot" title="Has a script" />}
          </button>
        ))}
        <span className="spacer" />
        <label className="check">
          <input type="checkbox" checked={isFile} onChange={(e) => setSource(e.target.checked ? { file: `scripts/${phase}.js` } : '')} /> From a file
        </label>
      </div>
      {isFile ? (
        <label className="field">
          <span>File (relative to the collection folder)</span>
          <input
            value={source.file}
            spellCheck={false}
            placeholder="scripts/sign.js"
            onChange={(e) => setSource({ file: e.target.value })}
            aria-label="Script file"
          />
        </label>
      ) : (
        <>
          <div className="snippet-row">
            {SNIPPETS[phase].map(([label, snippet]) => (
              <button key={label} className="link-btn" onClick={() => insert(snippet)}>
                + {label}
              </button>
            ))}
          </div>
          <CodeEditor key={phase} language="javascript" value={code} onChange={(v) => setSource(v)} />
        </>
      )}
      <p className="hint">
        {phase === 'pre'
          ? 'Runs before the request is sent: change at.request (url, method, headers, body), set variables with at.variables.set. '
          : 'Runs after the response arrives: at.response.status, .json(), .text(), .header(name); tests with at.test(name, () => at.expect(x).toBe(y)). '}
        {ORDER[level]} Scripts run in a sandbox (no files, network or Node APIs) and stop after 5 s. console.log goes to the response’s Console tab.
      </p>
    </div>
  );
}
