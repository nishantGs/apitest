import { METHOD_CLASS } from '../lib/util';
import { isDirty, isPage, tabName, type AnyTab } from '../lib/tabs';

interface Props {
  tabs: AnyTab[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onNew: () => void;
}

export function TabBar({ tabs, activeKey, onSelect, onClose, onNew }: Props) {
  return (
    <div className="tab-bar" role="tablist">
      {tabs.map((t) => {
        const dirty = isDirty(t);
        const name = tabName(t);
        const page = isPage(t);
        return (
          <div
            key={t.key}
            role="tab"
            aria-selected={t.key === activeKey}
            className={`req-tab ${page ? 'page-tab' : ''} ${t.key === activeKey ? 'active' : ''} ${page || t.requestId ? '' : 'unsaved'}`}
            title={page ? (t.path ? `Folder ${t.path}` : 'Collection') : (t.path ?? 'Not saved yet')}
            onClick={() => onSelect(t.key)}
            onMouseDown={(e) => {
              // Middle click closes, like a browser tab.
              if (e.button === 1) {
                e.preventDefault();
                onClose(t.key);
              }
            }}
          >
            {page ? (
              <span className="page-tag" aria-hidden>
                {t.folderId ? '📁' : '▣'}
              </span>
            ) : (
              <span className={`method-tag ${METHOD_CLASS[t.draft.def.method]}`}>{t.draft.def.method === 'DELETE' ? 'DEL' : t.draft.def.method}</span>
            )}
            <span className="req-tab-name">{name}</span>
            {!page && t.sending && <span className="req-tab-busy" title="Sending" />}
            <button
              className={`icon-btn req-tab-close ${dirty ? 'dirty' : ''}`}
              title={dirty ? 'Unsaved changes. Close (Ctrl+W)' : 'Close (Ctrl+W)'}
              aria-label={`Close ${name}`}
              onClick={(e) => {
                e.stopPropagation();
                onClose(t.key);
              }}
            >
              <span className="dot">●</span>
              <span className="x">×</span>
            </button>
          </div>
        );
      })}
      <button className="icon-btn tab-new" title="New request (Ctrl+N)" onClick={onNew}>
        +
      </button>
    </div>
  );
}
