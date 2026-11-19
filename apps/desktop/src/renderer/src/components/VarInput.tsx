import { useEffect, useRef } from 'react';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, placeholder as placeholderExt } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { completionKeymap } from '@codemirror/autocomplete';
import { useVariables } from '../lib/vars';
import { refreshVariables, variableAutocompletion, variableExtensions } from '../lib/var-extension';

interface Props {
  value: string;
  onChange: (value: string) => void;
  /** Enter (when the autocomplete list is closed). */
  onEnter?: () => void;
  placeholder?: string;
  className?: string;
  ariaLabel?: string;
}

/**
 * A one-line text field that understands {{variables}}: highlighting, hover
 * and autocomplete. Looks and behaves like an <input> otherwise.
 */
export function VarInput({ value, onChange, onEnter, placeholder, className = '', ariaLabel }: Props) {
  const lookup = useVariables();
  const lookupRef = useRef(lookup);
  lookupRef.current = lookup;
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onEnterRef = useRef(onEnter);
  onEnterRef.current = onEnter;

  useEffect(() => {
    const state = EditorState.create({
      doc: value,
      extensions: [
        // One line: pasted or typed line breaks become spaces.
        EditorState.transactionFilter.of((tr) => {
          if (!tr.docChanged || tr.newDoc.lines === 1) return tr;
          const changes: { from: number; to: number; insert: string }[] = [];
          tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
            changes.push({ from: fromA, to: toA, insert: inserted.toString().replace(/\r?\n/g, ' ') });
          });
          // A CRLF becomes one character, so let CodeMirror map the selection itself.
          return { changes, effects: tr.effects, scrollIntoView: tr.scrollIntoView };
        }),
        variableAutocompletion(),
        keymap.of([
          // Ctrl+Enter sends (handled by the app); don't let the editor insert a line first.
          { key: 'Mod-Enter', run: () => true },
          ...completionKeymap,
          {
            key: 'Enter',
            run: () => {
              onEnterRef.current?.();
              return true;
            },
          },
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        history(),
        ...variableExtensions(() => lookupRef.current),
        ...(placeholder ? [placeholderExt(placeholder)] : []),
        EditorView.contentAttributes.of({ spellcheck: 'false', ...(ariaLabel ? { 'aria-label': ariaLabel } : {}) }),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) onChangeRef.current(u.state.doc.toString());
        }),
      ],
    });
    view.current = new EditorView({ state, parent: host.current! });
    return () => {
      view.current?.destroy();
      view.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Value changed from outside (another request, a reload).
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
  }, [value]);

  // Environment switched or variables edited: repaint the highlighting.
  useEffect(() => {
    if (view.current) refreshVariables(view.current);
  }, [lookup]);

  return <div className={`var-input ${className}`} ref={host} />;
}
