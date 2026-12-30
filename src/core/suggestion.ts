import MarkdownIt from 'markdown-it';
import type { ChatMessage, Conversation } from './types';

export const PROMPT_SUGGESTION_LENGTH = 80;
/** Parsing tolerates longer, useful suggestions from a model that misses the requested length. */
export const MAX_SUGGESTION_LENGTH = 200;
const OPEN = '<!--';
const CLOSE = '-->';
const FIELD = 'next';
/** The name a member gives the chat's work (P01S34 D3), hidden the same way. */
const NAME_FIELD = 'work';
const FIELDS = `(${FIELD}|${NAME_FIELD})`;
const fieldPrefix = new RegExp(`^[ \\t]*${FIELDS}[ \\t]*:`, 'i');

/**
 * Agents reproduce an HTML comment reliably and it carries no @mention, and most Markdown viewers hide it.
 * Harness's own renderer escapes raw HTML (`html: false`), so the trailer must be stripped before display.
 * The suggested text itself can name an agent, so remove it before checking for handoffs.
 */
export const SUGGESTION_EXAMPLE = OPEN + ' ' + FIELD + ': … ' + CLOSE;
/** How a work name is written: the line goes before the suggestion's. */
export const WORK_NAME_EXAMPLE = OPEN + ' ' + NAME_FIELD + ': … ' + CLOSE;

/**
 * Sent in a turn that should end in a suggestion (P01S27 D4). Worded unlike the reminder it replaces, so a model doesn't
 * take an old reminder left in its history for one. The same in every language: the standing rules quote it.
 * It says what to do, since smaller models often ignore a bare cue whose meaning is only in the standing rules.
 */
export const PREDICT_TRIGGER = `[Harness] Predict next: end your reply with ${SUGGESTION_EXAMPLE}`;

/**
 * A marker anywhere in a reply, through its own close; one that never closes counts only from the start of a line, to
 * the end of it, so a prefix quoted in prose (`<!-- next:`) keeps the rest of its line. A close found past another
 * comment's start isn't its own.
 */
const MARKER_START = `${OPEN}[ \\t]*(?:${FIELD}|${NAME_FIELD})[ \\t]*:`;
const ANY_MARKER = new RegExp(`${MARKER_START}(?:(?!${OPEN})[\\s\\S])*?${CLOSE}|^[ \\t]*${MARKER_START}[^\\n]*`, 'gim');

/**
 * The text without any suggestion or work name marker, wherever the agent put it. A marker is a guess at the user's
 * next words, or a label for a tab, so the names in it call no one and its words don't make the work it asks for any
 * harder (P01S27 D5).
 */
export function withoutSuggestions(text: string): string {
  return text.replace(ANY_MARKER, ' ');
}

/** Reply metadata stands on a line of its own, or shares one only with more of its kind. */
function alone(before: string): boolean {
  return !withoutSuggestions(before.slice(before.lastIndexOf('\n') + 1)).trim();
}

/** Where a lead's machine-readable blocks begin (`plan.ts`): its prose, and any hidden line, comes before them. */
export const PLAN_FENCE = '```team-plan';
export const STATUS_FENCE = '```team-status';

/** The lead's prose without the machine-readable blocks (also while they are still streaming). */
export function stripPlanBlock(text: string): string {
  const cuts = [text.indexOf(PLAN_FENCE), text.indexOf(STATUS_FENCE)].filter((i) => i >= 0);
  return cuts.length ? text.slice(0, Math.min(...cuts)).trimEnd() : text;
}

/** Replies that end in those blocks. */
export function isLead(m: Pick<ChatMessage, 'kind'>): boolean {
  return m.kind === 'plan' || m.kind === 'report';
}

/** Reads only which lines are code, the way the panel shows a reply. */
const blocks = new MarkdownIt({ html: false });
blocks.core.ruler.enableOnly(['normalize', 'block']);

/** An example of a marker in a code block, fenced or indented, is the reply's own text. */
function inCode(text: string, at: number): boolean {
  const line = text.slice(0, at).split(/\r\n?|\n/).length - 1;
  return blocks.parse(text, {}).some((b) => (b.type === 'fence' || b.type === 'code_block') && !!b.map && b.map[0] <= line && line < b.map[1]);
}

/** What a reply ends with for Harness: a suggested next message, a name for the chat's work, or both in either order. */
export function splitSuggestion(text: string): { text: string; suggestion?: string; work?: string } {
  let visible = text;
  let rest = text;
  const found: { suggestion?: string; work?: string } = {};
  for (;;) {
    rest = rest.trimEnd();
    const start = rest.endsWith(CLOSE) ? rest.lastIndexOf(OPEN) : -1;
    if (start < 0) break;
    const body = rest.slice(start + OPEN.length, -CLOSE.length);
    const field = fieldPrefix.exec(body);
    if (!field || body.includes(CLOSE)) break;
    if (!alone(rest.slice(0, start)) || inCode(rest, start)) break;
    rest = rest.slice(0, start);
    visible = rest.trimEnd();
    const value = body.slice(field[0].length).trim().replace(/\s+/gu, ' ');
    if (!value) continue;
    // Read from the end, so of two alike the one written last counts.
    if (field[1].toLowerCase() === NAME_FIELD) found.work ??= value;
    else found.suggestion ??= Array.from(value).slice(0, MAX_SUGGESTION_LENGTH).join('').trimEnd();
  }
  return { text: visible, ...found };
}

/** Hide a potential trailer until the stream reveals whether ordinary prose follows it. */
export function hidePartialSuggestion(text: string): string {
  // The last comment may still be being written, or only opening (`<!-`); a finished one before it goes with it.
  let start = text.lastIndexOf(OPEN);
  if (start < 0 || text.includes(CLOSE, start + OPEN.length)) {
    const opening = text.lastIndexOf('<');
    start = opening >= 0 && OPEN.startsWith(text.slice(opening)) ? opening : -1;
  }
  const trailer = start >= 0 && alone(text.slice(0, start)) && !inCode(text, start);
  return splitSuggestion(trailer ? text.slice(0, start).trimEnd() : text).text;
}

/**
 * Keep tool parts in place. An interrupted reply may contain metadata but cannot offer a next message or a name.
 * Returns the work name a finished reply ends with, for the chat to take or leave.
 */
export function finishSuggestion(msg: ChatMessage, proseBeforeBlocks?: (text: string) => string): string | undefined {
  const parts = msg.parts.filter((p) => p.type === 'text');
  const raw = parts.map((p) => p.text).join('\n\n');
  const prose = proseBeforeBlocks ? proseBeforeBlocks(raw) : raw;
  // A second pass on a completed lead reply is only needed if removing a block exposed a new ending.
  if (proseBeforeBlocks && prose === raw && msg.status === 'done') return;
  const result = splitSuggestion(prose);
  // Only a turn asked for one keeps it: what follows a middle turn isn't the user's (P01S27 D4).
  if (msg.status === 'done' && msg.predict && result.suggestion) msg.suggestion ??= result.suggestion;
  const visible = msg.status === 'done' ? result.text : hidePartialSuggestion(prose);
  // Without a trailer, leave the original interrupted output available for diagnosis.
  if (msg.status !== 'done' && visible === prose) return;
  const work = msg.status === 'done' ? result.work : undefined;
  if (visible.length === raw.length) return work;
  // Text parts are separated by two newlines in the transcript, including when a tool splits a reply.
  let offset = 0;
  for (const part of parts) {
    const next = offset + part.text.length + 2;
    part.text = part.text.slice(0, Math.max(0, visible.length - offset));
    offset = next;
  }
  return work;
}

/**
 * The chat as it is saved now. A reply still being written may already show a line meant for Harness, and a window that
 * closes before the reply ends would leave it in the history.
 */
export function chatToSave(conv: Conversation): Conversation {
  if (!conv.messages.some((m) => m.status === 'streaming')) return conv;
  const messages = conv.messages.map((m) => {
    if (m.role !== 'agent' || m.status !== 'streaming') return m;
    const copy = { ...m, parts: m.parts.map((p) => ({ ...p })) };
    finishSuggestion(copy, isLead(m) ? stripPlanBlock : undefined);
    return copy;
  });
  return { ...conv, messages };
}
