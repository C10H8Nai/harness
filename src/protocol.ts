import type { AgentId, Autonomy, Prefs, ViewState } from './core/types';

/** Webview → extension host. */
export type ToHost =
  | { type: 'ready' }
  | { type: 'focus' }
  | { type: 'send'; text: string; prefs: Prefs }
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
  /** A member was just added: put its @name in the input, ahead of what is there, for the user to send. */
  | { type: 'mention'; name: string }
  /** A request to bridge a CLI: goes after what the input holds, for the user to finish and send (P01S11C03). */
  | { type: 'draft'; text: string }
  /** The agents a member's CLI offers, or why they couldn't be listed or the choice couldn't be saved. */
  | { type: 'memberAgents'; agent: AgentId; agents?: { id: string; description?: string }[]; error?: string };
