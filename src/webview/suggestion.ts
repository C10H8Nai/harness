import type { KeyboardEvent } from 'react';
import { hidePartialSuggestion } from '../core/suggestion';
import type { Part, ViewState } from '../core/types';

/**
 * The next-message suggestion the page offers, or undefined.
 *
 * It is derived from the conversation rather than stored by the host: once the CEO sends anything,
 * the last message is no longer the reply that carried it, so it disappears by itself; after a reload
 * it comes back from the saved chat. The reply's author wrote it (see `src/core/suggestion.ts`).
 */
export function pageSuggestion(state: Pick<ViewState, 'conversation' | 'running' | 'queue'>): string | undefined {
  // A busy page or a pending queue means the CEO's next message is already decided.
  if (state.running || state.queue.length > 0) return undefined;
  // A message taken into a turn (P01S04C03) joins the chat while that turn runs, so it comes before the reply's end
  // only in time: the reply that took it in still answers last.
  const last = state.conversation.messages.filter((m) => !(m.role === 'user' && m.steered?.length)).at(-1);
  return last?.role === 'agent' && last.status === 'done' ? last.suggestion : undefined;
}

/** The composer offers the suggestion only over an empty draft: anything typed, even a space, is the CEO's own text. */
export function offeredSuggestion(suggestion: string | undefined, draft: string): string | undefined {
  return draft === '' ? suggestion : undefined;
}

/**
 * Plain Tab accepts the suggestion. Shift+Tab, chords and keys pressed while an IME is composing keep
 * their usual meaning, so keyboard navigation and CJK input are not hijacked.
 */
export function acceptsSuggestion(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
  return e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.nativeEvent.isComposing;
}

/**
 * While a reply streams, its last text part may end in a half-written `<!-- next: … -->` trailer.
 * The host strips the trailer only when the run ends, so hide it here to keep it from flashing.
 */
export function hideStreamingSuggestion(parts: Part[]): Part[] {
  let last = -1;
  for (let i = parts.length - 1; i >= 0 && last < 0; i--) if (parts[i].type === 'text') last = i;
  if (last < 0) return parts;
  const part = parts[last];
  if (part.type !== 'text') return parts;
  const text = hidePartialSuggestion(part.text);
  return text === part.text ? parts : parts.map((p, i) => (i === last ? { ...part, text } : p));
}
