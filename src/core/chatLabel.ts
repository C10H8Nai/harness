import type { TabJobs } from './jobs';
import type { ChatNames } from '../protocol';
import { withoutAddressees } from './mentions';
import { tabStatus, type Conversation, type TabStatus } from './types';

/*
 * How a chat is told apart on screen (P01S34 D2, D4): the color its number gives it, and the text and icon of its tab.
 * No Node or VS Code APIs, since the panel shows the same colors.
 */

/** A color for each kind of theme: it draws thin lines and small text straight on the theme's background. */
export interface ThemeColor {
  light: string;
  dark: string;
}

/**
 * Six muted colors, in the order numbers take them: a strong one on every tab was too much color for VS Code. The third
 * and fifth lean away from the yellow and red below, which must not be taken for a chat's own.
 */
export const CHAT_COLORS: ThemeColor[] = [
  { light: '#3D6CB0', dark: '#7FA6DC' },
  { light: '#4B7F3C', dark: '#86B37A' },
  { light: '#9F5C3B', dark: '#D09879' },
  { light: '#7552AE', dark: '#AE93DA' },
  { light: '#9B4C7C', dark: '#D58EB6' },
  { light: '#1F7C84', dark: '#5FB3B3' },
];
/** A chat without a number (no shared history, or a new page): no color of its own to confuse with another chat's. */
export const NO_COLOR: ThemeColor = { light: '#6B6B6B', dark: '#A6A6A6' };
/** The two states that need the user look the same in every chat, so that they stand out among its colors. */
export const ALERT_COLORS: Partial<Record<TabStatus, ThemeColor>> = {
  waiting: { light: '#8A5D00', dark: '#D9A938' },
  error: { light: '#C4314B', dark: '#F27878' },
};

/** Derived rather than stored, so every window agrees on it. */
export function chatColor(number?: number): ThemeColor {
  return number ? CHAT_COLORS[(number - 1) % CHAT_COLORS.length] : NO_COLOR;
}

/** Characters drawn a full column wide: CJK, kana, hangul, full-width forms and emoji. */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f000}-\u{3fffd}\u20e3]|\p{Extended_Pictographic}/u;
/** What the reader sees as one character: an emoji may be several joined together (`👩‍💻`). */
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const charsOf = (text: string) => Array.from(graphemes.segment(text), (s) => s.segment);
const charWidth = (char: string) => (WIDE.test(char) ? 1 : 0.5);

/** How much of a tab a text takes, in full-width characters: two Latin letters fill the space of one Chinese one. */
export function textWidth(text: string): number {
  let width = 0;
  for (const char of charsOf(text)) width += charWidth(char);
  return width;
}

/** The start of the text that fits `max`, its closing ellipsis included. */
export function fitWidth(text: string, max: number): string {
  if (textWidth(text) <= max) return text;
  let kept = '';
  let width = charWidth('…');
  for (const char of charsOf(text)) {
    width += charWidth(char);
    if (width > max) break;
    kept += char;
  }
  return `${kept.trimEnd()}…`;
}

/** The user chose their own name's length; a first message was never meant as a name, so it gives way to the number. */
const OWN_NAME_CHARS = 24;
const FIRST_MESSAGE_WIDTH = 12;
/** All is well: the icon says so, and the tab keeps its room for the name. */
const QUIET = new Set<TabStatus>(['running', 'done']);

type Label = { title: string; name?: string; work?: string | { name: string }; blank?: boolean };
const manual = (name?: string) => name && (name.length > OWN_NAME_CHARS ? `${name.slice(0, OWN_NAME_CHARS)}…` : name);
const work = (c: Label) => typeof c.work === 'string' ? c.work : c.work?.name;
const first = (c: Label) => fitWidth(withoutAddressees(c.title), FIRST_MESSAGE_WIDTH);

export function chatName(c: Label, untitled = ''): string {
  return manual(c.name) || work(c) || (c.blank ? untitled : first(c));
}

/** Former work and first-message names still occur in earlier replies. Try the longest prefix first. */
export function chatAliases(c: Label): string[] {
  return [...new Set([manual(c.name), c.name, work(c), !c.blank && first(c)]
    .filter((name): name is string => !!name))].sort((a, b) => b.length - a.length);
}

/** Call on plain text nodes only, never code or existing links. Offsets are half-open. */
export function chatLinks(text: string, names: ChatNames, currentNumber?: number) {
  const links: { start: number; end: number; number: number }[] = [];
  const tag = /#([1-9]\d*) /g;
  let hit: RegExpExecArray | null;
  while ((hit = tag.exec(text))) {
    const number = Number(hit[1]);
    if (number === currentNumber || !Number.isSafeInteger(number)) continue;
    const match = names[number]?.find(name => name && text.startsWith(name, tag.lastIndex));
    if (!match) continue;
    tag.lastIndex += match.length;
    links.push({ start: hit.index, end: tag.lastIndex, number });
  }
  return links;
}

// Parallel messages can start in a different order than their questions.
function waitingOn(conv: Pick<Conversation, 'messages'>): string {
  let best = Infinity, mark = '';
  for (const m of conv.messages) {
    if (m.status !== 'streaming') continue;
    for (const card of m.questions ?? []) {
      if (!card.member?.chat || card.status !== 'waiting') continue;
      const order = m.questionCuts?.find(cut => cut.card === card.id)?.order ?? Infinity;
      if (!mark || order < best) {
        best = order;
        mark = ` ⇄ #${card.member.chat.number}`;
      }
    }
  }
  return mark;
}

/** A team tab's title: number, name, and its status in words when it needs the user. `untitled`: a new page. */
export function tabTitle(
  conv: Pick<Conversation, 'name' | 'work' | 'title' | 'messages'>,
  o: { jobs?: TabJobs; number?: number; running: boolean; untitled: string; words: Record<TabStatus, string> },
): string {
  const name = chatName({ title: conv.title, name: conv.name, work: conv.work, blank: !conv.messages.length }, o.untitled);
  const base = tabStatus(conv, o.running);
  const status = o.jobs?.word ?? (o.jobs?.icon === 'stopped' && base === 'error' || o.jobs?.with.length && base === 'stopped' ? 'done' : base);
  const pending = o.jobs?.with;
  const suffix = status && !QUIET.has(status) ? ` · ${o.words[status]}` :
    pending?.length ? ` ⇄ #${pending[0]}${pending.length > 1 ? '…' : ''}` : status === 'running' ? waitingOn(conv) : '';
  return `${o.number ? `#${o.number} ` : ''}${name}${suffix}`;
}

/** Drawn in lines, as the file icons beside them are, on a 20 × 20 grid. */
const GLYPHS: Record<TabStatus | 'pending' | 'none', string> = {
  pending: '<path d="M4 10h.01M10 10h.01M16 10h.01" stroke-width="3.4"/>',
  // A still ring with a gap. Turning it on five tabs made VS Code use a third more CPU (P01S34 D4), as it repaints without a pause.
  running: '<path d="M10 3a7 7 0 1 0 7 7"/>',
  waiting: '<circle cx="10" cy="10" r="8"/><path d="M10 5.8v5M10 14.1v.1" stroke-width="2.2"/>',
  done: '<path d="M3.4 10.6 7.8 15 16.6 5.4"/>',
  // Lines as thick as the square is wide fill it.
  stopped: '<rect x="7.25" y="7.25" width="5.5" height="5.5" stroke-width="5.5"/>',
  error: '<circle cx="10" cy="10" r="8"/><path d="M7.1 7.1l5.8 5.8M12.9 7.1l-5.8 5.8"/>',
  interrupted: '<path d="M6.6 4v12M13.4 4v12"/>',
  // The team, as on the activity bar: nobody has answered in this chat yet.
  none:
    '<g transform="translate(0 .6) scale(.8333)"><circle cx="12" cy="6.5" r="2.6"/><circle cx="5.5" cy="16" r="2.6"/>' +
    '<circle cx="18.5" cy="16" r="2.6"/><path d="M10.6 8.7 7 13.8M13.4 8.7 17 13.8M8.2 16h7.6"/></g>',
};

/**
 * A team tab's icon as SVG, one for light themes and one for dark ones: an icon file can't follow the theme itself
 * (`currentColor` draws black in a dark one). The shape is the status, and the color the chat, unless the status needs
 * the user. The `id` names what it shows.
 */
export function tabIcon(status: TabStatus | undefined, number?: number, jobs?: TabJobs): ThemeColor {
  status = jobs?.word ?? (jobs?.icon === 'stopped' && status === 'error' ? 'stopped' : status);
  const shown = status === 'waiting' || status === 'error' ? status : jobs?.icon ?? status ?? 'none';
  const color = (status && ALERT_COLORS[status]) ?? chatColor(number);
  const draw = (stroke: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" id="${shown}" width="20" height="20" viewBox="0 0 20 20">` +
    `<g fill="none" stroke="${stroke}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${GLYPHS[shown]}</g></svg>`;
  return { light: draw(color.light), dark: draw(color.dark) };
}
