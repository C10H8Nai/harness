import { withoutAddressees } from './mentions';
import { tabStatus, type Conversation, type TabStatus } from './types';

/*
 * How a chat is told apart on screen (P01S34 D2, D4): the color its number gives it, and the text and icon of its tab.
 * No Node or VS Code APIs, since the panel shows the same colors.
 */

/** Six colors that carry white text on light and dark themes, in the order numbers take them. */
export const CHAT_COLORS = ['#2563EB', '#15803D', '#C2410C', '#7C3AED', '#BE185D', '#0E7490'];
/** A chat without a number (no shared history, or a new page): no color of its own to confuse with another chat's. */
const NO_COLOR = '#6B7280';

/** Derived rather than stored, so every window agrees on it. */
export function chatColor(number?: number): string {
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

/** A team tab's title: number, name, and its status in words when it needs the user. `untitled`: a new page. */
export function tabTitle(
  conv: Pick<Conversation, 'name' | 'work' | 'title' | 'messages'>,
  o: { number?: number; running: boolean; untitled: string; words: Record<TabStatus, string> },
): string {
  const own = conv.name && (conv.name.length > OWN_NAME_CHARS ? `${conv.name.slice(0, OWN_NAME_CHARS)}…` : conv.name);
  const name = own || conv.work?.name || (conv.messages.length ? fitWidth(withoutAddressees(conv.title), FIRST_MESSAGE_WIDTH) : o.untitled);
  const status = tabStatus(conv, o.running);
  return `${o.number ? `#${o.number} ` : ''}${name}${status && !QUIET.has(status) ? ` · ${o.words[status]}` : ''}`;
}

const GLYPHS: Record<TabStatus | 'none', string> = {
  // A still ring. Turning it on five tabs made VS Code use a third more CPU (P01S34 D4), as it repaints without a pause.
  running: '<circle cx="10" cy="10" r="5" stroke-opacity=".35"/><path d="M10 5a5 5 0 0 1 5 5"/>',
  waiting: '<path d="M10 4.8v6.4M10 15v.1" stroke-width="2.6"/>',
  done: '<path d="M5.2 10.4 8.6 13.8 14.8 6.6"/>',
  stopped: '<rect x="6.6" y="6.6" width="6.8" height="6.8" rx="1" fill="#fff"/>',
  error: '<path d="M6 6l8 8M14 6l-8 8"/>',
  interrupted: '<path d="M7.6 6v8M12.4 6v8"/>',
  // The team, as on the activity bar: nobody has answered in this chat yet.
  none:
    '<g transform="translate(2 2.4) scale(.6667)" stroke-width="2"><circle cx="12" cy="6.5" r="2.6"/><circle cx="5.5" cy="16" r="2.6"/>' +
    '<circle cx="18.5" cy="16" r="2.6"/><path d="M10.6 8.7 7 13.8M13.4 8.7 17 13.8M8.2 16h7.6"/></g>',
};

/**
 * A team tab's icon as SVG: the chat's color with its status in white on it. An icon file can't follow the theme
 * (`currentColor` draws black in a dark one), so it brings its own background. The `id` names what it shows.
 */
export function tabIcon(status: TabStatus | undefined, number?: number): string {
  const shown = status ?? 'none';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" id="${shown}" width="20" height="20" viewBox="0 0 20 20">` +
    `<rect width="20" height="20" rx="5" fill="${chatColor(number)}"/>` +
    `<g fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${GLYPHS[shown]}</g></svg>`
  );
}
