import { useEffect, useRef } from 'react';
import { basicSetup } from 'codemirror';
import { EditorState, Prec } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { json } from '@codemirror/lang-json';
import { javascript } from '@codemirror/lang-javascript';
import { oneDark } from '@codemirror/theme-one-dark';
import { useTheme } from '../lib/theme';
import { useVariables } from '../lib/vars';
import { refreshVariables, variableExtensions } from '../lib/var-extension';

interface Props {
  value: string;
  onChange?: (value: string) => void;
  language?: 'json' | 'javascript' | 'text';
  readOnly?: boolean;
  placeholder?: string;
  /** Highlight {{variables}}, show their values on hover, autocomplete after {{. */
  variables?: boolean;
}

/** CodeMirror 6 wrapper. Remount (change `key`) to switch language. */
export function CodeEditor({ value, onChange, language = 'text', readOnly = false, variables = false }: Props) {
  const { theme } = useTheme();
  const lookup = useVariables();
  const lookupRef = useRef(lookup);
  lookupRef.current = lookup;
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    const state = EditorState.create({
      doc: value,
      extensions: [
        basicSetup,
        ...(theme === 'dark' ? [oneDark] : []),
        EditorView.lineWrapping,
        ...(language === 'json' ? [json()] : language === 'javascript' ? [javascript()] : []),
        EditorState.readOnly.of(readOnly),
        // Ctrl+S and Ctrl+Enter belong to the app (save, send); the default
        // keymap would insert a blank line on Ctrl+Enter first.
        Prec.highest(keymap.of([{ key: 'Mod-Enter', run: () => true }])),
        ...(variables ? variableExtensions(() => lookupRef.current) : []),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) onChangeRef.current?.(u.state.doc.toString());
        }),
      ],
    });
    view.current = new EditorView({ state, parent: host.current! });
    return () => {
      view.current?.destroy();
      view.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language, readOnly, theme, variables]);

  useEffect(() => {
    if (variables && view.current) refreshVariables(view.current);
  }, [lookup, variables]);

  // Replace the document when the value changes from outside (another request opened, new response).
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) {
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
    }
  }, [value]);

  return <div className="code-editor" ref={host} />;
}
