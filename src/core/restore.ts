/**
 * What a chat webview remembers about itself in its VS Code state, next to the draft. VS Code hands it back when it
 * restores the editor panel after a window reload.
 * - `conversationId`: the chat on screen. A chat is saved once its first run starts, and the view may hear of that a
 *   moment later, so the id is kept even while the chat looks empty.
 * - `newChat`: the screen showed a chat with no messages yet. If that chat was never saved, a reload brings back an
 *   empty chat, not the last one.
 */
export interface PanelMemory {
  conversationId?: string;
  newChat?: boolean;
}

/** The webview's memory for the chat it shows now. Both keys are always set, so a stale one never lingers. */
export function panelMemory(conversationId: string, hasMessages: boolean): PanelMemory {
  return { conversationId, newChat: !hasMessages };
}

/** The memory VS Code passed back: anything else in the state (the draft…) is ignored, malformed values too. */
export function readPanelMemory(state: unknown): PanelMemory {
  if (!state || typeof state !== 'object') return {};
  const { conversationId, newChat } = state as Record<string, unknown>;
  return {
    ...(typeof conversationId === 'string' && conversationId ? { conversationId } : {}),
    ...(newChat === true ? { newChat: true } : {}),
  };
}

/**
 * The note under the input after a restore that couldn't find the panel's chat. It belongs to the draft written for
 * that chat, so the view keeps it next to the draft (`kept`) once the host has said so (`fromHost`): another reload,
 * a new chat or another chat picked elsewhere leave it alone. Once that draft is sent or cleared it is gone for good,
 * also for whatever is written next.
 */
export function chatMissingNote(kept: boolean, fromHost: boolean | undefined, draft: string): boolean {
  return draft.trim().length > 0 && (kept || !!fromHost);
}
