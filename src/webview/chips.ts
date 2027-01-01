import { Annotation, EditorState, Facet, StateEffect, StateField, type Extension, type Text, type Transaction, type TransactionSpec } from '@codemirror/state';
import { Decoration, EditorView, layer, RectangleMarker, WidgetType, type DecorationSet } from '@codemirror/view';
import { invertedEffects, isolateHistory } from '@codemirror/commands';
import type { DraftChip } from '../core/types';

/**
 * Chips in the draft (P01S36 D9): a stretch of its text drawn as one framed thing, which the caret, deleting and undo take
 * as a whole. A chip covers its complete plain text. What a kind of chip stands for, and what makes one
 * appear while typing, is that kind's own business.
 */
export type Chip = Pick<DraftChip, 'kind' | 'key' | 'label'>;

export interface ChipKind {
  /** What goes into the draft. */
  text(chip: Chip): string;
  /** A label derived from document order rather than the saved draft. */
  label?(key: string, numbers: Map<string, number>): string;
  /** A literal clipboard token can touch another word. Returned messages carry its locations explicitly. */
  literalPaste?: boolean;
  /** What shows inside the frame. */
  face(chip: Chip): HTMLElement;
  /** Chips named in a text that came in whole: a paste, a message taken back. Dropped unless `text` gives back the very same words. */
  find?(text: string): { from: number; to: number; chip: Chip }[];
}

const chipKinds = Facet.define<Record<string, ChipKind>, Record<string, ChipKind>>({ combine: (all) => Object.assign({}, ...all) });
/** All the chips there are now, placed in the text as it is after the change. */
const setChips = StateEffect.define<readonly DraftChip[]>({
  map: (list, changes) => list.map((c) => ({ ...c, from: changes.mapPos(c.from, 1), to: changes.mapPos(c.to, -1) })),
});
/** Marks text the page puts in on someone else's behalf, to be searched for chips as a paste is. */
export const broughtIn = Annotation.define<boolean>();

/** A letter or digit right after a chip, or another chip, would read as part of its name. An @ there would call no one. */
const runsOn = (next: string) => /^[\p{L}\p{N}@]/u.test(next);

/** The draft as it is sent. */
export function sentText(text: string, chips: readonly DraftChip[], render?: (chip: DraftChip) => string | undefined): string {
  let out = '';
  let at = 0;
  chips.forEach((chip, i) => {
    const { from, to } = chip;
    out += text.slice(at, from) + (render?.(chip) ?? text.slice(from, to));
    if (chips[i + 1]?.from === to || runsOn(text.slice(to, to + 2))) out += ' ';
    at = to;
  });
  return out + text.slice(at);
}

class ChipWidget extends WidgetType {
  constructor(readonly chip: Chip, readonly kind: ChipKind) {
    super();
  }
  override eq({ chip }: ChipWidget) {
    return chip.kind === this.chip.kind && chip.key === this.chip.key && chip.label === this.chip.label;
  }
  override toDOM() {
    const face = this.kind.face(this.chip);
    face.classList.add('chip');
    return face;
  }
  /** A click puts the caret beside it. */
  override ignoreEvent() {
    return false;
  }
}

/** Only where the text is what the chip sends: a kind this version doesn't know, or a place that doesn't match, stays text. */
function place(doc: Text, chips: readonly DraftChip[], kinds: Record<string, ChipKind>): DecorationSet {
  const numbers = new Map<string, number>();
  return Decoration.set([...chips].sort((a, b) => a.from - b.from).flatMap(({ from, to, kind: name, key, label }) => {
    const kind = Object.hasOwn(kinds, name) ? kinds[name] : undefined;
    const chip = { kind: name, key, label };
    const text = kind?.text(chip);
    if (!kind || !text || doc.sliceString(from, to) !== text) return [];
    if (kind.label) chip.label = kind.label(key, numbers);
    return [Decoration.replace({ widget: new ChipWidget(chip, kind), chip, text }).range(from, to)];
  }), true);
}

/** Those a change left whole. */
const carried = (tr: Transaction): DecorationSet =>
  tr.startState.field(chipField).map(tr.changes).update({ filter: (from, to, { spec }) => tr.newDoc.sliceString(from, to) === spec.text });

const chipField: StateField<DecorationSet> = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    // The last one: undoing several steps at once ends with the earliest.
    const given = tr.effects.filter((e) => e.is(setChips)).at(-1);
    if (given) return place(tr.newDoc, given.value, tr.startState.facet(chipKinds));
    if (!tr.docChanged) return set;
    const next = carried(tr);
    // Moving the ranges alone is enough unless a deletion changed their numbering.
    return next.size === set.size ? next : place(tr.newDoc, listed(next), tr.startState.facet(chipKinds));
  },
  provide: (field) => [EditorView.decorations.from(field), EditorView.atomicRanges.of((view) => view.state.field(field))],
});

function listed(set: DecorationSet): DraftChip[] {
  const list: DraftChip[] = [];
  for (let at = set.iter(); at.value; at.next()) list.push({ ...at.value.spec.chip, from: at.from, to: at.to });
  return list;
}
export const chipsIn = (state: EditorState): DraftChip[] => listed(state.field(chipField));
/** Where the last chip before `at` ends: its name isn't something the user typed. */
export const chipBefore = (chips: readonly DraftChip[], at: number): number => chips.filter((c) => c.to <= at).at(-1)?.to ?? 0;

/** Looks only at what a paste, a drop or a returned message put in. What was already there may be text the user wants as text. */
const findChips = EditorState.transactionExtender.of((tr) => {
  if (!tr.docChanged || !(tr.annotation(broughtIn) || ['input.paste', 'input.drop', 'move.drop'].some((kind) => tr.isUserEvent(kind)))) return null;
  const given = tr.effects.filter((e) => e.is(setChips)).at(-1);
  const here = given?.value ?? listed(carried(tr));
  const found: DraftChip[] = [];
  const kinds = tr.startState.facet(chipKinds);
  tr.changes.iterChanges((_from, _to, start, end) => {
    const text = tr.newDoc.sliceString(start, end);
    for (const kind of Object.values(kinds)) {
      // A returned draft already supplied its attachments, including deliberately plain paths.
      if (given && kind.literalPaste) continue;
      for (const { from, to, chip } of kind.find?.(text) ?? []) {
        if (!here.some((c) => c.from < start + to && c.to > start + from)) found.push({ ...chip, from: start + from, to: start + to });
      }
    }
  });
  // Sending puts a space after a chip that runs on into the next word or chip: there it would change what came in.
  const all = [...here, ...found];
  const same = found.filter((c) => kinds[c.kind].literalPaste || (
    !runsOn(tr.newDoc.sliceString(c.to, c.to + 2)) && !all.some((o) => o.from === c.to) && !here.some((o) => o.to === c.from)
  ));
  return same.length ? { effects: setChips.of([...here, ...same]) } : null;
});

/** Undoing a step brings back the chips there were before it. */
const undoChips = invertedEffects.of((tr) => {
  const before = tr.startState.field(chipField);
  return tr.effects.some((e) => e.is(setChips)) || before.size !== tr.state.field(chipField).size ? [setChips.of(listed(before))] : [];
});

/** CodeMirror draws the selection only behind what it holds visible, which leaves out 20 characters or more under one widget. */
const behindLongChips = layer({
  above: false,
  class: 'cm-selectionLayer',
  update: (u) => u.docChanged || u.selectionSet || u.geometryChanged,
  markers(view) {
    const { from, to } = view.state.selection.main;
    const { scrollDOM } = view;
    const frame = scrollDOM.getBoundingClientRect();
    return chipsIn(view.state).filter((c) => c.to - c.from >= 20 && c.from >= from && c.to <= to).flatMap((c) => {
      const start = view.coordsAtPos(c.from, 1);
      const end = view.coordsAtPos(c.to, -1);
      return start && end ? new RectangleMarker('cm-selectionBackground', start.left - frame.left + scrollDOM.scrollLeft, start.top - frame.top + scrollDOM.scrollTop, end.right - start.left, start.bottom - start.top) : [];
    });
  },
});

export const chips = (kinds: Record<string, ChipKind>, first: readonly DraftChip[] = []): Extension => [
  chipKinds.of(kinds),
  chipField.init((state) => place(state.doc, first, kinds)),
  findChips,
  undoChips,
  behindLongChips,
];

/** Puts back the chips a draft came with, together with its text. */
export const withChips = (list: readonly DraftChip[]) => setChips.of(list);

/** A step of its own to undo: `change` completes the chip's text, which starts at `from`. */
export function chipStep(state: EditorState, chip: Chip, from: number, change: { from: number; to: number; insert: string }): TransactionSpec {
  const changes = state.changes(change);
  const added = { ...chip, from, to: from + state.facet(chipKinds)[chip.kind].text(chip).length };
  return {
    changes,
    effects: setChips.of([...(setChips.of(chipsIn(state)).map(changes)?.value ?? []), added]),
    annotations: isolateHistory.of('full'),
    userEvent: 'input.complete',
    scrollIntoView: true,
  };
}
