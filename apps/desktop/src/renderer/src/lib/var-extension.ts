import { autocompletion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { EditorState, RangeSetBuilder, StateEffect, type Extension } from '@codemirror/state';
import { Decoration, EditorView, hoverTooltip, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { DYNAMIC_VARIABLES } from '@apitest/core';
import { describeDynamic, isDynamic, MASK, type VarLookup } from './vars';

/*
 * {{variable}} support for CodeMirror editors:
 *  - green when it resolves, red when it doesn't, blue for built-ins ({{$uuid}}),
 *  - hover shows the value (masked for secrets) and where it comes from,
 *  - typing {{ opens autocomplete.
 * The lookup changes when the environment switches; call refreshVariables(view)
 * to repaint.
 */

const VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const refreshEffect = StateEffect.define<null>();

export function refreshVariables(view: EditorView): void {
  view.dispatch({ effects: refreshEffect.of(null) });
}

const ok = Decoration.mark({ class: 'cm-var cm-var-ok' });
const missing = Decoration.mark({ class: 'cm-var cm-var-missing' });
const dynamic = Decoration.mark({ class: 'cm-var cm-var-dynamic' });

export function variableExtensions(getLookup: () => VarLookup, opts: { autocomplete?: boolean } = {}): Extension[] {
  const build = (view: EditorView): DecorationSet => {
    const builder = new RangeSetBuilder<Decoration>();
    const lookup = getLookup();
    for (const { from, to } of view.visibleRanges) {
      const text = view.state.doc.sliceString(from, to);
      for (const m of text.matchAll(VAR_RE)) {
        const name = m[1].trim();
        const start = from + m.index!;
        const deco = isDynamic(name) ? dynamic : lookup.get(name) ? ok : missing;
        builder.add(start, start + m[0].length, deco);
      }
    }
    return builder.finish();
  };

  const highlighter = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || u.transactions.some((t) => t.effects.some((e) => e.is(refreshEffect)))) {
          this.decorations = build(u.view);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );

  const hover = hoverTooltip((view, pos) => {
    const line = view.state.doc.lineAt(pos);
    for (const m of line.text.matchAll(VAR_RE)) {
      const from = line.from + m.index!;
      const to = from + m[0].length;
      if (pos < from || pos > to) continue;
      const name = m[1].trim();
      return {
        pos: from,
        end: to,
        above: true,
        create: () => ({ dom: tooltipDom(name, getLookup()) }),
      };
    }
    return null;
  });

  const exts: Extension[] = [highlighter, hover];
  if (opts.autocomplete !== false) {
    // One function for the editor's lifetime: CodeMirror matches results to
    // sources by identity, so a new function per call would drop every result.
    const source = (ctx: CompletionContext) => complete(ctx, getLookup());
    const data = [{ autocomplete: source }];
    exts.push(EditorState.languageData.of(() => data));
  }
  return exts;
}

function tooltipDom(name: string, lookup: VarLookup): HTMLElement {
  const dom = document.createElement('div');
  dom.className = 'var-tooltip';
  const title = document.createElement('div');
  title.className = 'var-tooltip-name';
  title.textContent = name;
  const body = document.createElement('div');
  if (isDynamic(name)) {
    body.textContent = describeDynamic(name);
    body.className = 'var-tooltip-source';
  } else {
    const info = lookup.get(name);
    if (!info) {
      body.className = 'var-tooltip-missing';
      body.textContent = 'Not defined. Pick an environment that has it, or add it to the variables.';
    } else {
      const value = document.createElement('div');
      value.className = 'var-tooltip-value';
      value.textContent = info.secret ? MASK : info.value.length > 200 ? info.value.slice(0, 200) + '…' : info.value || '(empty)';
      const src = document.createElement('div');
      src.className = 'var-tooltip-source';
      src.textContent = `from ${info.source}${info.secret ? ' · secret' : ''}`;
      body.append(value, src);
    }
  }
  dom.append(title, body);
  return dom;
}

function complete(ctx: CompletionContext, lookup: VarLookup): CompletionResult | null {
  const before = ctx.matchBefore(/\{\{\s*[\w.$:-]*$/);
  if (!before) return null;
  const nameStart = before.from + before.text.search(/[^{\s]|$/);
  // Close the braces unless they are already there.
  const after = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2);
  const close = after === '}}' ? '' : '}}';
  const options = [
    ...lookup.all().map((v) => ({
      label: v.name,
      detail: v.source,
      info: v.secret ? `${MASK} (secret)` : v.value.slice(0, 200),
      apply: v.name + close,
      type: 'variable',
      boost: 1,
    })),
    ...DYNAMIC_VARIABLES.map((d) => ({
      label: d.name,
      detail: 'built-in',
      info: d.description,
      apply: d.name + close,
      type: 'constant',
    })),
  ];
  return { from: nameStart, options, validFor: /^[\w.$:-]*$/ };
}

/** Autocompletion for editors that don't already have it (single-line inputs). */
export const variableAutocompletion = () => autocompletion({ activateOnTyping: true, icons: false });
