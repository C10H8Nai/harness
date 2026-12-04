import type { AgentId, Prefs, ViewState } from './core/types';

/** Webview → extension host. */
export type ToHost =
  | { type: 'ready' }
  | { type: 'focus' }
  | { type: 'sidebarDraft'; draft: string }
  | { type: 'draftReceived' }
  /** `priority`: "Send ahead" (P01S04), only for a busy chat; without it (older views, Telegram) — a plain send. */
  | { type: 'send'; text: string; prefs: Prefs; priority?: boolean }
  | { type: 'stop' }
  | { type: 'prefs'; prefs: Prefs }
  | { type: 'newChat' }
  | { type: 'openChat'; id: string }
  | { type: 'deleteChat'; id: string }
  | { type: 'review'; id: string }
  | { type: 'fix'; id: string }
  | { type: 'rerun'; id: string; stronger: boolean }
  | { type: 'debate'; round: string }
  | { type: 'continueTeam'; id: string }
  | { type: 'unqueue'; index: number }
  /** A queued message sent ahead after all (P01S04 D5): same rules as "Send ahead". */
  | { type: 'sendQueued'; id: string }
  /** The draft a restored panel's note was about is gone (sent or cleared): drop the note for this view. */
  | { type: 'dropChatMissing' }
  /** The CEO says the agent has quota again (renewed or upgraded plan). */
  | { type: 'resetQuota'; agent: AgentId }
  | { type: 'openFile'; path: string }
  | { type: 'openLink'; url: string }
  | { type: 'copy'; text: string }
  | { type: 'command'; command: 'settings' | 'refresh' | 'limits' | 'log' | 'trust' | 'telegram' };

/** Extension host → webview. */
export type ToWebview = { type: 'state'; state: ViewState } | { type: 'takeDraft' };
