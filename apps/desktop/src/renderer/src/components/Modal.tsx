import { useEffect, useRef, useState, type ReactNode } from 'react';

interface ModalProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}

export function Modal({ title, onClose, children, footer, wide }: ModalProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-label={title}>
        <div className="modal-header">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} title="Close">
            ×
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
}

export interface PromptState {
  title: string;
  label: string;
  initial: string;
  resolve: (value: string | null) => void;
}

/** Electron has no window.prompt, so text input goes through this dialog. */
export function PromptDialog({ state, onDone }: { state: PromptState; onDone: () => void }) {
  const [value, setValue] = useState(state.initial);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const finish = (v: string | null) => {
    state.resolve(v);
    onDone();
  };
  const ok = () => value.trim() && finish(value.trim());
  return (
    <Modal
      title={state.title}
      onClose={() => finish(null)}
      footer={
        <>
          <button onClick={() => finish(null)}>Cancel</button>
          <button className="primary" onClick={ok} disabled={!value.trim()}>
            OK
          </button>
        </>
      }
    >
      <label className="field">
        <span>{state.label}</span>
        <input ref={input} value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && ok()} />
      </label>
    </Modal>
  );
}
