import { validMembers, withValidMembers, withValidReviewer } from './members';
import { withValidRoles } from './roles';
import { AGENT_IDS, type ComposerDraft, type Prefs } from './types';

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
  prefs?: Prefs;
}

/** The webview's memory for the chat it shows now. Both keys are always set, so a stale one never lingers. */
export function panelMemory(conversationId: string, hasMessages: boolean, prefs?: Prefs): PanelMemory {
  return { conversationId, newChat: !hasMessages, ...(prefs && { prefs }) };
}

/**
 * The memory VS Code passed back: anything else in the state (the draft…) is ignored, malformed values too. A malformed
 * pick of agents only drops that pick: the chat keeps its other prefs and works with everyone. A member removed from
 * the settings only drops what named it (P01S10): its pinned model, its roles, its place in the pick.
 */
export function readPanelMemory(state: unknown): PanelMemory {
  if (!state || typeof state !== 'object') return {};
  const { conversationId, newChat, prefs: saved } = state as Record<string, unknown>;
  const prefs = saved && typeof saved === 'object' ? withValidPrefs(saved as Partial<Prefs>) : saved;
  return {
    ...(typeof conversationId === 'string' && conversationId ? { conversationId } : {}),
    ...(validPrefs(prefs) && { prefs }),
    ...(newChat === true ? { newChat: true } : {}),
  };
}

/**
 * Prefs with every part that names an agent checked against the roster: the pick, the reviewer, the roles, the pinned
 * models and efforts. What names a removed member goes; the rest stays. Tabs, the sidebar and new chats all use it.
 */
export function withValidPrefs<T extends Partial<Prefs>>(prefs: T): T {
  return withValidRoles(withValidReviewer(withValidMembers(withKnownPins(prefs))));
}

/** Prefs without pinned models or efforts of agents no longer in the roster; a malformed map stays for `validPrefs`. */
function withKnownPins<T extends Partial<Prefs>>(prefs: T): T {
  const known = (map: unknown) =>
    map && typeof map === 'object' && !Array.isArray(map) ? Object.fromEntries(Object.entries(map).filter(([id]) => AGENT_IDS.includes(id))) : map;
  return {
    ...prefs,
    ...(prefs.models !== undefined && { models: known(prefs.models) }),
    ...(prefs.efforts !== undefined && { efforts: known(prefs.efforts) }),
  };
}

function validPrefs(value: unknown): value is Prefs {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<Prefs>;
  return (p.mode === 'auto' || p.mode === 'team' || p.mode === 'brainstorm')
    && (p.profile === 'eco' || p.profile === 'balanced' || p.profile === 'max')
    && (p.autonomy === 'readonly' || p.autonomy === 'auto' || p.autonomy === 'full')
    && typeof p.autopilot === 'boolean'
    && (p.models === undefined || (p.models !== null && typeof p.models === 'object' && !Array.isArray(p.models)
      && Object.entries(p.models).every(([id, model]) => AGENT_IDS.some((agent) => agent === id) && typeof model === 'string')))
    && (p.agents === undefined || validMembers(p.agents))
    && (p.reviewer === undefined || AGENT_IDS.some((id) => id === p.reviewer));
}

export function acceptDraft(current: string, incoming?: string): string {
  return current || incoming || '';
}

/**
 * Text taken back from the chat (P01S04 D7 b) goes after the draft as a paragraph of its own: into an empty input as
 * it is, otherwise after a blank line. It never replaces what is there.
 */
export function appendDraft(current: string, text: string): string {
  const kept = current.trimEnd();
  return kept ? `${kept}\n\n${text}` : text;
}

/**
 * A message taken back into the composer (P01S04 D7 b). The files it carried were sent as its last paragraph, one
 * `path` per line (the composer's send): they go back to the draft's attachments, the rest to its text.
 */
export function draftOf(message: string): ComposerDraft {
  const pathsIn = (block: string) => {
    const paths = block.split('\n').map((line) => /^`([^`\n]+)`$/.exec(line.trim())?.[1]);
    return paths.every((p): p is string => !!p) ? paths : undefined;
  };
  const whole = pathsIn(message);
  if (whole) return { text: '', attachments: whole };
  const cut = message.lastIndexOf('\n\n');
  const files = cut < 0 ? undefined : pathsIn(message.slice(cut + 2));
  return files ? { text: message.slice(0, cut), attachments: files } : { text: message, attachments: [] };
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
