import { useEffect, useLayoutEffect, useRef } from 'react';
import { Compartment, EditorState, Prec, Transaction } from '@codemirror/state';
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  drawSelection,
  placeholder as placeholderText,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { autocompletion } from '@codemirror/autocomplete';
import {
  bracketMatching,
  syntaxHighlighting,
  HighlightStyle,
} from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { sql, PostgreSQL, MySQL } from '@codemirror/lang-sql';
import type { Engine, SchemaTree } from '../../api/types';
const editorTheme = EditorView.theme({
  '&': {
    fontSize: 'var(--editor-font-size, var(--text-sm))',
    backgroundColor: 'var(--surface)',
    color: 'var(--text)',
  },
  '.cm-content': {
    fontFamily: 'var(--font-mono)',
    padding: 'var(--space-4) 0',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--subtle)',
    color: 'var(--muted)',
    borderRight: 'var(--stroke) solid var(--border)',
  },
  '.cm-activeLine': { backgroundColor: 'var(--subtle)' },
  // The app's placeholder colour (4.5:1 or more on the surface and the
  // active line, in both themes), wrapped to the editor's width.
  '.cm-placeholder': { color: 'var(--label-secondary)' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--selection)',
    color: 'var(--ink)',
  },
  '&.cm-focused .cm-matchingBracket, &.cm-focused .cm-nonmatchingBracket, .cm-selectionMatch':
    {
      backgroundColor: 'var(--selection)',
      outline: '1px solid var(--graphite)',
    },
  '.cm-panels': {
    backgroundColor: 'var(--subtle)',
    color: 'var(--ink)',
  },
  '.cm-searchMatch': {
    backgroundColor: 'var(--selection)',
    outline: '1px solid var(--graphite)',
  },
  '.cm-searchMatch-selected': {
    backgroundColor: 'var(--selection)',
    outline: '2px solid var(--ink)',
  },
  '.cm-button, .cm-textfield': {
    background: 'var(--surface)',
    color: 'var(--ink)',
    border: '1px solid var(--rule)',
    borderRadius: '7px',
  },
  '.cm-activeLineGutter': { backgroundColor: 'var(--subtle)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor': { borderLeftColor: 'var(--text)' },
  '.cm-tooltip': {
    backgroundColor: 'var(--material)',
    border: 'var(--stroke) solid var(--border)',
    color: 'var(--text)',
    boxShadow: 'var(--shadow)',
  },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'var(--selection)',
  },
});
// Four quiet syntax colours. None is a risk colour: the verdict next to the
// Run button is the only place that speaks about risk.
const highlightStyle = syntaxHighlighting(
  HighlightStyle.define([
    { tag: tags.keyword, color: 'var(--syntax-keyword)' },
    {
      tag: [tags.string, tags.special(tags.string)],
      color: 'var(--syntax-string)',
    },
    { tag: [tags.number, tags.bool, tags.null], color: 'var(--syntax-number)' },
    { tag: tags.comment, color: 'var(--syntax-comment)' },
  ]),
);
const languageExtension = (engine: Engine, schema?: SchemaTree) => {
  const sqlSchema: Record<string, Record<string, string[]>> = {};
  for (const namespace of schema?.schemas ?? []) {
    sqlSchema[namespace.name] = Object.fromEntries(
      namespace.tables.map((table) => [
        table.name,
        table.columns.map((column) => column.name),
      ]),
    );
  }
  return sql({
    dialect: engine === 'mysql' ? MySQL : PostgreSQL,
    schema: sqlSchema,
    defaultSchema: engine === 'postgres' ? 'public' : undefined,
  });
};
const accessExtension = (readOnly: boolean) => [
  EditorState.readOnly.of(readOnly),
  EditorView.editable.of(!readOnly),
  EditorView.contentAttributes.of({
    'aria-label': readOnly ? 'SQL preview' : 'SQL editor',
    spellcheck: 'false',
  }),
  EditorView.theme({
    '.cm-content': {
      minHeight: readOnly
        ? 'var(--preview-height)'
        : 'var(--editor-height, var(--editor-default-height))',
    },
  }),
];
const placeholderExtension = (text?: string) =>
  text
    ? [
        placeholderText(text),
        // The drawn placeholder is hidden from assistive technology.
        EditorView.contentAttributes.of({ 'aria-placeholder': text }),
        // An empty editor wraps, so a placeholder longer than the editor is
        // wide reads in full instead of scrolling sideways. Typed SQL keeps
        // its lines.
        EditorView.contentAttributes.compute(
          ['doc'],
          (state): Record<string, string> =>
            state.doc.length ? {} : { class: 'cm-lineWrapping' },
        ),
      ]
    : [];
const viewportLabel = (readOnly: boolean) =>
  readOnly ? 'SQL preview viewport' : 'SQL editor viewport';
/** CodeMirror SQL editor with dialect and schema-aware completions. */
export function SqlEditor({
  value,
  onChange,
  onRun,
  engine = 'postgres',
  schema,
  readOnly = false,
  placeholder,
  starter,
  docId,
  docIds,
  onFocus,
  wrap = false,
}: {
  value: string;
  onChange?: (value: string) => void;
  /** Bound to Mod-Enter; takes precedence over CodeMirror's insertBlankLine. */
  onRun?: () => void;
  engine?: Engine;
  schema?: SchemaTree;
  readOnly?: boolean;
  /** Shown while the editor is empty. */
  placeholder?: string;
  /** SQL the app writes, not the person (the starter query): when `value`
   * becomes this text, the change is not an undo step. */
  starter?: string;
  /** Which document `value` is (a query tab). Each one keeps its own undo
   * history while the editor lives: undo never brings back another tab's
   * text, and coming back to a tab brings back its history. */
  docId?: string;
  /** The documents that still exist (the open tabs): the saved state of any
   * other is dropped. */
  docIds?: string[];
  /** Called when the person moves focus into the editor. */
  onFocus?: () => void;
  /** Wrap long lines (on a phone, where a line's start would scroll away). */
  wrap?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null),
    view = useRef<EditorView | null>(null),
    change = useRef(onChange),
    runQuery = useRef(onRun),
    focused = useRef(onFocus),
    initial = useRef(value),
    first = useRef({ engine, schema, readOnly, placeholder, wrap }),
    language = useRef(new Compartment()),
    access = useRef(new Compartment()),
    hint = useRef(new Compartment()),
    wrapping = useRef(new Compartment()),
    undo = useRef(new Compartment()),
    latest = useRef({ engine, schema, readOnly, placeholder, wrap }),
    // The editor state of each document shown before, with its undo history.
    states = useRef(new Map<string, EditorState>());
  useLayoutEffect(() => {
    latest.current = { engine, schema, readOnly, placeholder, wrap };
  });
  useEffect(() => {
    change.current = onChange;
    runQuery.current = onRun;
    focused.current = onFocus;
  }, [onChange, onRun, onFocus]);
  // The view is created once so undo history, selection and focus survive run
  // state changes and schema refetches; those reconfigure compartments instead.
  useEffect(() => {
    if (!host.current) return;
    const options = first.current;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: initial.current,
        extensions: [
          lineNumbers(),
          undo.current.of(history()),
          drawSelection(),
          highlightActiveLine(),
          bracketMatching(),
          highlightStyle,
          language.current.of(
            languageExtension(options.engine, options.schema),
          ),
          autocompletion({ icons: false }),
          Prec.highest(
            keymap.of([
              {
                key: 'Mod-Enter',
                run: () => {
                  if (!runQuery.current) return false;
                  runQuery.current();
                  return true;
                },
              },
            ]),
          ),
          keymap.of([...defaultKeymap, ...historyKeymap]),
          access.current.of(accessExtension(options.readOnly)),
          EditorView.updateListener.of((update) => {
            if (update.docChanged)
              change.current?.(update.state.doc.toString());
          }),
          EditorView.domEventHandlers({
            focus: () => {
              focused.current?.();
            },
          }),
          editorTheme,
          hint.current.of(placeholderExtension(options.placeholder)),
          wrapping.current.of(options.wrap ? EditorView.lineWrapping : []),
        ],
      }),
    });
    editor.scrollDOM.tabIndex = 0;
    editor.scrollDOM.setAttribute(
      'aria-label',
      viewportLabel(options.readOnly),
    );
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
  }, []);
  useEffect(() => {
    view.current?.dispatch({
      effects: language.current.reconfigure(languageExtension(engine, schema)),
    });
  }, [engine, schema]);
  useEffect(() => {
    view.current?.dispatch({
      effects: wrapping.current.reconfigure(
        wrap ? EditorView.lineWrapping : [],
      ),
    });
  }, [wrap]);
  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    editor.dispatch({
      effects: access.current.reconfigure(accessExtension(readOnly)),
    });
    editor.scrollDOM.setAttribute('aria-label', viewportLabel(readOnly));
  }, [readOnly]);
  useEffect(() => {
    view.current?.dispatch({
      effects: hint.current.reconfigure(placeholderExtension(placeholder)),
    });
  }, [placeholder]);
  const starterText = useRef(starter),
    shownDoc = useRef(docId);
  useLayoutEffect(() => {
    starterText.current = starter;
  });
  useEffect(() => {
    initial.current = value;
    const editor = view.current;
    if (!editor) return;
    const left = shownDoc.current;
    const switched = left !== docId;
    shownDoc.current = docId;
    if (switched) {
      if (left !== undefined) states.current.set(left, editor.state);
      const saved = docId === undefined ? undefined : states.current.get(docId);
      if (saved && saved.doc.toString() === value) {
        editor.setState(saved);
        // The saved state has the settings of its time: bring them up to
        // date.
        const now = latest.current;
        editor.dispatch({
          effects: [
            language.current.reconfigure(
              languageExtension(now.engine, now.schema),
            ),
            access.current.reconfigure(accessExtension(now.readOnly)),
            hint.current.reconfigure(placeholderExtension(now.placeholder)),
            wrapping.current.reconfigure(
              now.wrap ? EditorView.lineWrapping : [],
            ),
          ],
        });
        return;
      }
    }
    if (value !== editor.state.doc.toString())
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: value },
        // Undo must not remove text the person did not write, or show
        // another tab's text.
        annotations:
          switched || (value && value === starterText.current)
            ? Transaction.addToHistory.of(false)
            : [],
      });
    if (switched) {
      // Removing the history field and adding it again empties it.
      editor.dispatch({ effects: undo.current.reconfigure([]) });
      editor.dispatch({ effects: undo.current.reconfigure(history()) });
    }
  }, [value, docId]);
  // After the effect above, which saves the state of the document it
  // leaves, even one just closed.
  const live = docIds?.join('\n');
  useEffect(() => {
    if (live === undefined) return;
    const keep = new Set(live.split('\n'));
    for (const id of [...states.current.keys()])
      if (!keep.has(id)) states.current.delete(id);
  }, [live]);
  return <div className="sql-editor" ref={host} />;
}
