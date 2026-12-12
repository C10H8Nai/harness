import type { AgentId, Autonomy, Prefs, QuestionReply, TurnStop, ViewState } from './core/types';

/** Webview → extension host. */
export type ToHost =
  | { type: 'answerQuestion'; cardId: string; reply: QuestionReply }
  | { type: 'ready' }
  | { type: 'focus' }
  | { type: 'sidebarDraft'; draft: string }
  | { type: 'draftReceived' }
  /** `priority`: "Send ahead" (P01S04), only for a busy chat; without it (older views, Telegram) — a plain send. */
  | { type: 'send'; text: string; prefs: Prefs; priority?: boolean }
  /**
   * `runs`, `tasks`: the work in progress the CEO chose for and the background tasks it left (P01S14C02); work changed
   * since makes the choice void. `turn`: "Stop this turn only", which ends no run and spares those tasks.
   */
  | { type: 'stop'; turn?: boolean; chat?: string; runs?: string[]; tasks?: string[] }
  | { type: 'prefs'; prefs: Prefs }
  | { type: 'newChat' }
  | { type: 'openChat'; id: string }
  | { type: 'deleteChat'; id: string }
  | { type: 'review'; id: string }
  | { type: 'fix'; id: string }
  | { type: 'rerun'; id: string; stronger: boolean }
  | { type: 'debate'; round: string }
  | { type: 'continueTeam'; id: string }
  | { type: 'unqueue'; id: string }
  /** A queued message sent ahead after all (P01S04 D5): same rules as "Send ahead". */
  | { type: 'sendQueued'; id: string }
  /** A message sent ahead taken back before it is read (P01S04 D7 b): every copy of it goes, the text returns to the input. */
  | { type: 'retract'; id: string }
  /** The view put these taken-back texts into its input. */
  | { type: 'returnedReceived'; ids: string[] }
  /** The draft a restored panel's note was about is gone (sent or cleared): drop the note for this view. */
  | { type: 'dropChatMissing' }
  /** The CEO says the agent has quota again (renewed or upgraded plan). */
  | { type: 'resetQuota'; agent: AgentId }
  | { type: 'openFile'; path: string }
  | { type: 'openLink'; url: string }
  | { type: 'copy'; text: string }
  /** A member's card menu opened: which agents its CLI offers, answered with a `memberAgents` message. */
  | { type: 'memberAgents'; agent: AgentId }
  /** The CLI agent one permission runs as; none: the CLI's default. */
  | { type: 'setMemberAgent'; agent: AgentId; permission: Autonomy; cliAgent?: string }
  | { type: 'command'; command: 'settings' | 'refresh' | 'limits' | 'log' | 'trust' | 'telegram' | 'addMember' };

/** Extension host → webview. */
export type ToWebview =
  | { type: 'state'; state: ViewState }
  | { type: 'takeDraft' }
  /** How "Stop this turn only" went (P01S14C02). */
  | ({ type: 'turnStop' } & TurnStop)
  /** A member was just added: put its @name in the input, ahead of what is there, for the user to send. */
  | { type: 'mention'; name: string }
  /** A request to bridge a CLI: goes after what the input holds, for the user to finish and send (P01S11C03). */
  | { type: 'draft'; text: string }
  /** The agents a member's CLI offers, or why they couldn't be listed or the choice couldn't be saved. */
  | { type: 'memberAgents'; agent: AgentId; agents?: { id: string; description?: string }[]; error?: string };
