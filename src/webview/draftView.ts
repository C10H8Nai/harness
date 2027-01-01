import { Compartment, EditorState, Prec, Text, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, drawSelection, placeholder, runScopeHandlers, keymap, type KeyBinding, type ViewUpdate } from '@codemirror/view';
import { history, insertNewline, redo, standardKeymap, undo } from '@codemirror/commands';
import { chips, type ChipKind } from './chips';
import type { DraftChip } from '../core/types';

/**
 * The composer's text field (P01S36): CodeMirror set up as a plain text box. What is made for writing code stays out:
 * moving, copying or commenting whole lines, indenting a new line, taking a line nobody selected.
 */

/** Our keys run from one handler, after the composer's own and never while an input method is at work. CodeMirror runs the `editor` scope by itself. */
const SCOPE = 'draft';
const keys: KeyBinding[] = [
  // Stopped here: VS Code hears the same key from the page and would undo once more.
  { key: 'Mod-z', run: undo, preventDefault: true, stopPropagation: true },
  { key: 'Mod-y', mac: 'Mod-Shift-z', run: redo, preventDefault: true, stopPropagation: true },
  { key: 'Mod-Shift-z', run: redo, preventDefault: true, stopPropagation: true },
  ...standardKeymap.filter((k) => k.key !== 'Enter'),
].map((k) => ({ ...k, scope: SCOPE }));

export interface DraftEvents {
  /** The text changed, by the user or by `view.dispatch`. A chip comes or goes only with a change to its text. */
  change(update: ViewUpdate): void;
  /** Only the caret or the selection moved. */
  move(update: ViewUpdate): void;
  /** An input method is done with the words it wrote from `from` on. The next ones may already have begun. */
  composed(from: number): void;
  /** True when the key is taken. Not called for the keys of an input method. */
  key(event: KeyboardEvent, view: EditorView): boolean;
  /** True when the paste is taken: a picture or a file. */
  paste(event: ClipboardEvent): boolean;
  /** Files the page attaches: their text must not land in the draft as well. */
  takesDrop(data: DataTransfer): boolean;
  blur(): void;
}

/** An input method is at work: before the first change it makes only `compositionStarted` says so, and some keys come marked by their code alone. */
export const composing = (view: EditorView, event?: KeyboardEvent): boolean =>
  view.composing || view.compositionStarted || !!event && (event.isComposing || event.keyCode === 229);

/** Shown in an empty field. `drawn`: something else is drawn there, and only its words are given to a screen reader. */
export interface Hint { text: string; drawn?: boolean }
const hinted = (hint: Hint): Extension => (hint.drawn ? EditorView.contentAttributes.of({ 'aria-placeholder': hint.text }) : placeholder(hint.text));

/**
 * The caret blinks by a timer, at CodeMirror's own pace. Its CSS animation has the page drawn with every frame of the
 * screen, also while nobody types (P01S35C03); the styles turn it off.
 */
const blinking = ViewPlugin.define((view) => {
  let timer: ReturnType<typeof setInterval> | undefined;
  const restart = () => {
    const layer = view.scrollDOM.querySelector<HTMLElement>('.cm-cursorLayer')!;
    clearInterval(timer);
    layer.style.visibility = '';
    if (view.hasFocus) timer = setInterval(() => { layer.style.visibility = layer.style.visibility ? '' : 'hidden'; }, 600);
  };
  return {
    update: (update: ViewUpdate) => { if (update.docChanged || update.selectionSet || update.focusChanged) restart(); },
    destroy: () => clearInterval(timer),
  };
});

export interface DraftField {
  view: EditorView;
  hint(hint: Hint): void;
  /** Empties the field and forgets what could be undone, as sending does. */
  clear(): void;
}

/** `events` is asked anew for each event, so it always sees the page as last rendered. */
export function createDraftField(
  parent: HTMLElement,
  draft: { text: string; chips: readonly DraftChip[] },
  hint: Hint,
  kinds: Record<string, ChipKind>,
  events: () => DraftEvents,
  more: Extension = [],
): DraftField {
  const hints = new Compartment();
  const undoing = new Compartment();
  const takesNothing = (_: Event, view: EditorView) => view.state.selection.main.empty;
  let composedFrom = 0;
  const doc = Text.of(draft.text.split(/\r\n?|\n/));
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: { anchor: doc.length },
      extensions: [
        Prec.highest(EditorView.domEventHandlers({
          keydown(event, view) {
            if (composing(view, event)) return false;
            if (events().key(event, view)) return true;
            if (event.key === 'Enter') return insertNewline(view);
            // Kept from CodeMirror: for two seconds after it, Tab would leave the field instead of taking the suggestion.
            if (event.key === 'Escape') return true;
            return runScopeHandlers(view, event, SCOPE);
          },
          paste: (event) => events().paste(event),
          drop: (event) => !!event.dataTransfer && events().takesDrop(event.dataTransfer),
          // CodeMirror would take the whole line.
          copy: takesNothing,
          cut: takesNothing,
          blur: () => events().blur(),
          compositionstart: (_, view) => void (composedFrom = view.state.selection.main.from),
          // After CodeMirror has read the last of it from the page.
          compositionend: () => void setTimeout((from) => events().composed(from), 0, composedFrom),
        })),
        chips(kinds, draft.chips),
        more,
        undoing.of(history()),
        keymap.of(keys),
        EditorView.lineWrapping,
        drawSelection(),
        blinking,
        hints.of(hinted(hint)),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) events().change(update);
          else if (update.selectionSet) events().move(update);
        }),
      ],
    }),
  });
  return {
    view,
    hint: (next) => view.dispatch({ effects: hints.reconfigure(hinted(next)) }),
    clear() {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length }, effects: undoing.reconfigure([]) });
      view.dispatch({ effects: undoing.reconfigure(history()) });
    },
  };
}
