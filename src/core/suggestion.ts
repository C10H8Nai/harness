import type { ChatMessage } from './types';

export const PROMPT_SUGGESTION_LENGTH = 80;
/** Parsing tolerates longer, useful suggestions from a model that misses the requested length. */
export const MAX_SUGGESTION_LENGTH = 200;
const OPEN = '<!--';
const CLOSE = '-->';
const FIELD = 'next';
const fieldPrefix = new RegExp('^[ \\t]*' + FIELD + '[ \\t]*:', 'i');

/**
 * Agents reproduce an HTML comment reliably and it carries no @mention, and most Markdown viewers hide it.
 * Harness's own renderer escapes raw HTML (`html: false`), so the trailer must be stripped before display.
 * The suggested text itself can name an agent, so remove it before checking for handoffs.
 */
export const SUGGESTION_EXAMPLE = OPEN + ' ' + FIELD + ': … ' + CLOSE;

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
const MARKER_START = `${OPEN}[ \\t]*${FIELD}[ \\t]*:`;
const ANY_MARKER = new RegExp(`${MARKER_START}(?:(?!${OPEN})[\\s\\S])*?${CLOSE}|^[ \\t]*${MARKER_START}[^\\n]*`, 'gim');

/**
 * The text without any suggestion marker, wherever the agent put it. A marker is a guess at the user's next words,
 * so the names in it call no one and its words don't make the work it asks for any harder (P01S27 D5).
 */
export function withoutSuggestions(text: string): string {
  return text.replace(ANY_MARKER, ' ');
}

/** Only a comment starting on its own line can be reply metadata. */
function commentStart(text: string): number {
  const start = text.lastIndexOf(OPEN);
  if (start < 0) return -1;
  const lineStart = text.lastIndexOf('\n', start) + 1;
  return text.slice(lineStart, start).trim() ? -1 : start;
}

export function splitSuggestion(text: string): { text: string; suggestion?: string } {
  const start = commentStart(text);
  if (start < 0) return { text };
  const end = text.indexOf(CLOSE, start + OPEN.length);
  if (end < 0 || text.slice(end + CLOSE.length).trim()) return { text };
  const body = text.slice(start + OPEN.length, end);
  const prefix = fieldPrefix.exec(body);
  if (!prefix) return { text };
  const value = body.slice(prefix[0].length).trim().replace(/\s+/gu, ' ');
  const visible = text.slice(0, start).trimEnd();
  if (!value) return { text: visible };
  const suggestion = Array.from(value).slice(0, MAX_SUGGESTION_LENGTH).join('').trimEnd();
  return { text: visible, suggestion };
}

/** Hide a potential trailer until the stream reveals whether ordinary prose follows it. */
export function hidePartialSuggestion(text: string): string {
  const lastLine = text.slice(text.lastIndexOf('\n') + 1).trimStart();
  if (lastLine && OPEN.startsWith(lastLine)) return text.slice(0, text.lastIndexOf(lastLine)).trimEnd();
  const start = commentStart(text);
  if (start < 0) return text;
  const end = text.indexOf(CLOSE, start + OPEN.length);
  if (end >= 0 && (text.slice(end + CLOSE.length).trim() || !fieldPrefix.test(text.slice(start + OPEN.length)))) return text;
  return text.slice(0, start).trimEnd();
}

/** Keep tool parts in place. An interrupted reply may contain metadata but cannot offer a next message. */
export function finishSuggestion(msg: ChatMessage, proseBeforeBlocks?: (text: string) => string): void {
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
  if (visible.length === raw.length) return;
  // Text parts are separated by two newlines in the transcript, including when a tool splits a reply.
  let offset = 0;
  for (const part of parts) {
    const next = offset + part.text.length + 2;
    part.text = part.text.slice(0, Math.max(0, visible.length - offset));
    offset = next;
  }
}
