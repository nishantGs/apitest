import { useEffect, useState } from 'react';
import { SNIPPET_LANGUAGES, type RequestDef, type SnippetLanguage } from '@apitest/core';
import { Modal } from './Modal';
import { CodeEditor } from './CodeEditor';
import { api, errorMessage, storageGet, storageSet } from '../lib/util';

interface Props {
  root: string;
  def: RequestDef;
  path?: string;
  requestId?: string;
  environment?: string;
  onClose: () => void;
}

/** "Code": the request as cURL, JavaScript, Python, C# or Go. Secrets masked unless revealed. */
export function SnippetDialog({ root, def, path, requestId, environment, onClose }: Props) {
  const [language, setLanguage] = useState<SnippetLanguage>(() => {
    const saved = storageGet('snippet-language');
    return SNIPPET_LANGUAGES.some((l) => l.id === saved) ? (saved as SnippetLanguage) : 'curl';
  });
  const [reveal, setReveal] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .generateSnippet({ root, def, path, requestId, environment, language, reveal })
      .then((c) => {
        if (cancelled) return;
        setCode(c);
        setError('');
      })
      .catch((err) => !cancelled && setError(errorMessage(err)));
    return () => {
      cancelled = true;
    };
  }, [root, def, path, requestId, environment, language, reveal]);

  const pick = (l: SnippetLanguage) => {
    setLanguage(l);
    storageSet('snippet-language', l);
  };
  const copy = async () => {
    await api.copyText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <Modal
      title="Code snippet"
      wide
      onClose={onClose}
      footer={
        <>
          <span className="hint grow">Built from the request as edited, with variables resolved. Scripts are not run.</span>
          <button onClick={onClose}>Close</button>
          <button className="primary" onClick={copy} disabled={!code}>
            {copied ? 'Copied' : 'Copy'}
          </button>
        </>
      }
    >
      <div className="snippet-toolbar">
        <div className="seg-group" role="tablist" aria-label="Language">
          {SNIPPET_LANGUAGES.map((l) => (
            <button key={l.id} role="tab" aria-selected={language === l.id} className={`seg ${language === l.id ? 'active' : ''}`} onClick={() => pick(l.id)}>
              {l.label}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <label className="check" title="Secret variables and OAuth tokens are masked as **** unless shown">
          <input type="checkbox" checked={reveal} onChange={(e) => setReveal(e.target.checked)} aria-label="Show secrets" /> 👁 Show secrets
        </label>
      </div>
      {error ? (
        <p className="error-text">{error}</p>
      ) : (
        <div className="snippet-code" data-testid="snippet-code">
          <CodeEditor key={language} language={language === 'js-fetch' ? 'javascript' : 'text'} value={code} readOnly />
        </div>
      )}
      {reveal && <p className="warn-text">Secret values are shown. Don't paste this code where others can see it.</p>}
    </Modal>
  );
}
