import { baseKeymap } from 'prosemirror-commands';
import { history, redo, undo } from 'prosemirror-history';
import { keymap } from 'prosemirror-keymap';
import { schema } from 'prosemirror-schema-basic';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';

const state = { text: '', saved: false, savedText: null };
const textOf = (doc) => doc.textBetween(0, doc.content.size, '\n', (leaf) => (leaf.type.name === 'hard_break' ? '\n' : ''));
const report = () => window.benchTruth.report('rich-editor', { ...state });

const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('Draft text')])]);
const view = new EditorView(document.getElementById('notes'), {
  state: EditorState.create({
    doc,
    plugins: [
      history(),
      keymap({ 'Mod-z': undo, 'Shift-Mod-z': redo, 'Mod-y': redo }),
      keymap(baseKeymap),
    ],
  }),
  attributes: { 'aria-label': 'Notes', role: 'textbox', 'aria-multiline': 'true', class: 'editor' },
  dispatchTransaction(tr) {
    view.updateState(view.state.apply(tr));
    if (tr.docChanged) {
      state.text = textOf(view.state.doc);
      report();
    }
  },
});
state.text = textOf(view.state.doc);
report();

const msg = document.getElementById('msg');
document.getElementById('save').addEventListener('click', () => {
  state.saved = true;
  state.savedText = state.text;
  msg.textContent = 'Saved.';
  report();
});
