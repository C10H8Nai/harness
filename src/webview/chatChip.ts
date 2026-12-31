import { MapMode, StateEffect, StateField, type EditorState, type TransactionSpec } from '@codemirror/state';
import { chatColor } from '../core/chatLabel';
import { parseMentions } from '../core/mentions';
import { chipBefore, chipsIn, chipStep, type Chip, type ChipKind } from './chips';
import { markdown } from './replyImages';

/** Chips for other chats, and what `#` does while typing (P01S36 D2). */

/** The colors a number is drawn in: the stylesheet picks the half that suits the theme. */
export const chatStyle = (number: number): string => {
  const { light, dark } = chatColor(number);
  return `--chat-light:${light};--chat-dark:${dark}`;
};
/** Inside the frame, in the draft and in a sent message. The space is there for copying. */
export const chatFace = (number: string | number, name: string): string =>
  `<span class="chat-number">#${number} </span><span class="chip-name">${markdown.utils.escapeHtml(name)}</span>`;

/** `names`: the chats that can be asked, by number, as this page was told of them. */
export function chatKind(names: ReadonlyMap<string, string>): ChipKind {
  // A name that calls a member, or everyone, must not add to who gets the message.
  const text = ({ key, label }: Chip) => {
    const called = parseMentions(label, true);
    return label && !called.all && !called.agents.length ? `#${key} ${label}` : `#${key}`;
  };
  return {
    text,
    face({ key, label }) {
      const face = document.createElement('span');
      face.style.cssText = chatStyle(Number(key));
      face.title = `#${key} ${label}`;
      face.innerHTML = chatFace(key, label);
      return face;
    },
    find(whole) {
      const found: ReturnType<NonNullable<ChipKind['find']>> = [];
      for (const { index: from, 0: tag, 1: key } of whole.matchAll(/#([1-9]\d*) /g)) {
        const label = names.get(key);
        const to = from + tag.length + (label?.length ?? 0);
        if (!label || from < (found.at(-1)?.to ?? 0) || whole.slice(from, to) !== text({ kind: 'chat', key, label }) || !tagAt(whole.slice(0, from + 1))) continue;
        found.push({ from, to, chip: { kind: 'chat', key, label } });
      }
      return found;
    },
  };
}

/** What ends a number: a space, a new line, punctuation. Not a period, hyphen or slash, which `#2.5` and `#2-1` go on with. */
const ENDS = /[\s\p{Ps}\p{Pe}\p{Pi}\p{Pf}，。、；：！？…—～,;:!?]/u;
const ENDED = new RegExp(`^\\d+${ENDS.source}`, 'u');
export const endsTag = (char: string): boolean => ENDS.test(char);

/**
 * The `#` that `before` ends in, with what follows it. As @, at the start, after a space or after Chinese, and after an
 * opening bracket or full-width punctuation too: `C#` and the # of an address stay text.
 */
export function tagAt(before: string): { start: number; query: string } | undefined {
  const query = /(?:^|[\s\p{Lo}\p{Ps}\p{Pi}\u3000-\u303f\uff00-\uff65])#([^\s#@]*)$/u.exec(before)?.[1];
  if (query === undefined || ENDED.test(query)) return undefined;
  const start = before.length - query.length - 1;
  // An address can have Chinese in it too. It ends at a space or at full-width punctuation.
  return /:\/\/[^\s\u3000-\u303f\uff00-\uff65]*$/.test(before.slice(0, start)) ? undefined : { start, query };
}

/** This `#` stays text from now on. */
export const keepTag = StateEffect.define<number>();
/** A finished number waits here for the list of chats, and leaves once it is known what it is. */
export const holdTag = StateEffect.define<number>();
const settled = StateEffect.define<number>();

export const chatTags = StateField.define<{ kept: readonly number[]; held: readonly number[] }>({
  create: () => ({ kept: [], held: [] }),
  update(tags, tr) {
    let { kept, held } = tags;
    if (tr.docChanged) {
      // Gone with its `#`: one typed anew starts over.
      const move = (list: readonly number[]) => list.flatMap((at) => tr.changes.mapPos(at, 1, MapMode.TrackAfter) ?? []);
      kept = move(kept);
      held = move(held);
      // Undoing a chip leaves the text it was made of, which must not turn into one again.
      if (tr.isUserEvent('undo')) {
        const chips = new Set(chipsIn(tr.state).map((c) => c.from));
        kept = [...kept, ...move(chipsIn(tr.startState).filter((c) => c.kind === 'chat').map((c) => c.from)).filter((at) => !chips.has(at))];
      }
    }
    for (const e of tr.effects) {
      if (e.is(keepTag)) kept = [...kept, e.value];
      if (e.is(holdTag) && !held.includes(e.value)) held = [...held, e.value];
      if (e.is(keepTag) || e.is(settled)) held = held.filter((at) => at !== e.value);
    }
    return kept === tags.kept && held === tags.held ? tags : { kept, held };
  },
});

/** The `#` being typed up to `at`, unless it is to stay text. A chip before it counts as the start of a line. */
export function openTag(state: EditorState, at: number): { start: number; query: string } | undefined {
  const from = chipBefore(chipsIn(state), at);
  const tag = tagAt(state.sliceDoc(from, at));
  return tag && !state.field(chatTags).kept.includes(from + tag.start) ? { ...tag, start: from + tag.start } : undefined;
}

/** The finished numbers that still wait. Not one edited since, turned into a chip or kept as text by the user. */
export const waitingTags = (state: EditorState): { start: number; number: string }[] =>
  state.field(chatTags).held.flatMap((start) => {
    const number = /^#(\d+)/.exec(state.sliceDoc(start, start + 20))?.[1] ?? '';
    const end = start + 1 + number.length;
    const still = endsTag(state.sliceDoc(end, end + 1)) && openTag(state, end)?.start === start && !chipsIn(state).some((c) => c.from === start);
    return still ? [{ start, number }] : [];
  });

type Chat = { number: number; name: string };
const chipOf = ({ number, name }: Chat): Chip => ({ kind: 'chat', key: String(number), label: name });
/** Written after the `#`, which stays: what is remembered about it stays with it. */
const written = (kind: ChipKind, chat: Chat) => kind.text(chipOf(chat)).slice(1);

/** A chat picked for the tag from `start` to `end`: its chip and one space, or the space already there. */
export function pickChat(state: EditorState, kind: ChipKind, chat: Chat, start: number, end: number): TransactionSpec {
  const next = state.sliceDoc(end, end + 1);
  const insert = written(kind, chat) + (/\s/.test(next) ? '' : ' ');
  // Past the space, but not down to the next line.
  const caret = start + 1 + insert.length + (/[^\S\n]/.test(next) ? 1 : 0);
  return { ...chipStep(state, chipOf(chat), start, { from: start + 1, to: end, insert }), selection: { anchor: caret } };
}

/** What becomes of the number waiting at `start`: the chip of its chat, or nothing when it is none of `chats`. Left waiting when they aren't all. */
export function settleTag(state: EditorState, kind: ChipKind, chats: readonly Chat[], start: number, unreadable = false): TransactionSpec {
  const tag = waitingTags(state).find((w) => w.start === start);
  const chat = tag && chats.find((c) => String(c.number) === tag.number);
  const done = settled.of(start);
  if (!chat) return tag && unreadable ? {} : { effects: done };
  const step = chipStep(state, chipOf(chat), start, { from: start + 1, to: start + 1 + tag.number.length, insert: written(kind, chat) });
  return { ...step, effects: [step.effects as StateEffect<unknown>, done] };
}
