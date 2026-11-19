import { useEffect, useState } from 'react';
import type { AppNetworkSettings, ClientCertSetting, FileKind } from '@shared/ipc';
import { Modal } from './Modal';
import { api, errorMessage } from '../lib/util';

const DEFAULTS: AppNetworkSettings = {
  proxyMode: 'system',
  proxyUrl: '',
  noProxy: 'localhost, 127.0.0.1',
  verifyTls: true,
  caFiles: [],
  clientCerts: [],
};

/** Settings → Network: proxy, TLS verification, CA certificates, client certificates. This machine only. */
export function SettingsDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [s, setS] = useState<AppNetworkSettings | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void api.getSettings().then((settings) => setS({ ...DEFAULTS, ...settings.network }));
  }, []);
  if (!s) return null;

  const set = (patch: Partial<AppNetworkSettings>) => setS({ ...s, ...patch });
  const setCert = (i: number, patch: Partial<ClientCertSetting>) => set({ clientCerts: s.clientCerts.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const pick = async (kind: FileKind) => api.pickFile(kind).catch(() => null);

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await api.saveNetworkSettings(s);
      onSaved();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title="Settings · Network"
      wide
      onClose={onClose}
      footer={
        <>
          <span className="hint grow">Saved in the app's settings on this machine; collections are not changed.</span>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={save} disabled={saving}>
            Save
          </button>
        </>
      }
    >
      {error && <p className="error-text">{error}</p>}
      <section className="settings-section">
        <h3>Proxy</h3>
        <div className="radio-col">
          <label className="check">
            <input type="radio" name="proxy" checked={s.proxyMode === 'system'} onChange={() => set({ proxyMode: 'system' })} /> Use the system proxy
            settings (including PAC scripts)
          </label>
          <label className="check">
            <input type="radio" name="proxy" checked={s.proxyMode === 'custom'} onChange={() => set({ proxyMode: 'custom' })} /> Use this proxy
          </label>
          {s.proxyMode === 'custom' && (
            <input
              className="indent"
              value={s.proxyUrl}
              placeholder="http://user:password@proxy.local:8080"
              onChange={(e) => set({ proxyUrl: e.target.value })}
              aria-label="Proxy URL"
              spellCheck={false}
            />
          )}
          <label className="check">
            <input type="radio" name="proxy" checked={s.proxyMode === 'none'} onChange={() => set({ proxyMode: 'none' })} /> No proxy
          </label>
        </div>
        {s.proxyMode !== 'none' && (
          <label className="field">
            <span>Don't use the proxy for (comma-separated; *.example.com and .example.com match subdomains)</span>
            <input value={s.noProxy} onChange={(e) => set({ noProxy: e.target.value })} aria-label="Proxy bypass list" spellCheck={false} />
          </label>
        )}
      </section>

      <section className="settings-section">
        <h3>TLS</h3>
        <label className="check">
          <input type="checkbox" checked={s.verifyTls} onChange={(e) => set({ verifyTls: e.target.checked })} aria-label="Verify TLS certificates" /> Verify TLS
          certificates
        </label>
        {!s.verifyTls && <p className="warn-text">Any certificate is accepted, so a man-in-the-middle can read your requests. Use this for test servers only.</p>}
        <p className="hint">A request can override this in its Settings tab.</p>

        <h4>Extra CA certificates</h4>
        <p className="hint">Trusted on top of the built-in ones, e.g. your company's root CA (PEM).</p>
        {s.caFiles.map((f, i) => (
          <div key={i} className="file-row">
            <span className="mono grow" title={f}>
              {f}
            </span>
            <button className="icon-btn" title="Remove" onClick={() => set({ caFiles: s.caFiles.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button
          onClick={async () => {
            const f = await pick('ca');
            if (f && !s.caFiles.includes(f)) set({ caFiles: [...s.caFiles, f] });
          }}
        >
          + Add CA certificate…
        </button>

        <h4>Client certificates</h4>
        <p className="hint">
          Sent only to the host they are set for (mutual TLS): api.example.com, api.example.com:8443, *.example.com, or * for every host. A .pfx/.p12
          file, or a PEM certificate with its key.
        </p>
        {s.clientCerts.length > 0 && (
          <table className="cert-table">
            <thead>
              <tr>
                <th>Host</th>
                <th>Certificate</th>
                <th>Key (PEM)</th>
                <th>Passphrase</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {s.clientCerts.map((c, i) => {
                const pfx = /\.(pfx|p12)$/i.test(c.certFile);
                return (
                  <tr key={i}>
                    <td>
                      <input value={c.host} placeholder="api.example.com:443" onChange={(e) => setCert(i, { host: e.target.value })} aria-label="Host" spellCheck={false} />
                    </td>
                    <td>
                      <FileButton file={c.certFile} onPick={async () => setCert(i, { certFile: (await pick('certificate')) ?? c.certFile })} />
                    </td>
                    <td>
                      {pfx ? (
                        <span className="muted">in the .pfx</span>
                      ) : (
                        <FileButton file={c.keyFile ?? ''} onPick={async () => setCert(i, { keyFile: (await pick('key')) ?? c.keyFile })} />
                      )}
                    </td>
                    <td>
                      <input type="password" value={c.passphrase ?? ''} placeholder="(none)" onChange={(e) => setCert(i, { passphrase: e.target.value || undefined })} aria-label="Passphrase" />
                    </td>
                    <td className="kv-actions">
                      <button className="icon-btn" title="Remove" onClick={() => set({ clientCerts: s.clientCerts.filter((_, j) => j !== i) })}>
                        ×
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        <button onClick={() => set({ clientCerts: [...s.clientCerts, { host: '', certFile: '' }] })}>+ Add client certificate</button>
        <p className="hint">The passphrase is stored in the app's settings file on this machine.</p>
      </section>
    </Modal>
  );
}

function FileButton({ file, onPick }: { file: string; onPick: () => void }) {
  const name = file.split(/[\\/]/).pop();
  return (
    <button className="file-btn" onClick={onPick} title={file || 'Choose a file'}>
      {name || 'Choose…'}
    </button>
  );
}
