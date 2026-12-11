import type { AgentId, NativeCommand, Prefs, ViewState } from './core/types';

/** Webview → extension host. */
export type ToHost =
  | { type: 'ready' }
  | { type: 'send'; text: string; prefs: Prefs }
  /** `@member /name args`: one of the member's own CLI commands (P01S16C01). */
  | { type: 'nativeCommand'; text: string; agent: AgentId; name: string; args: string; prefs: Prefs; chat: string }
  /** The slash menu opened for this member: list its commands for the workspace folder. */
  | { type: 'listCommands'; agent: AgentId }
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
  | { type: 'command'; command: 'settings' | 'refresh' | 'limits' | 'log' | 'trust' | 'telegram' };

/** Extension host → webview. */
export type ToWebview =
  | { type: 'state'; state: ViewState }
  /** A member's commands for the slash menu, or why they couldn't be read. */
  | { type: 'commands'; agent: AgentId; commands?: NativeCommand[]; error?: string };
