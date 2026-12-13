import type { AgentId, Prefs, ViewState } from './core/types';

/** Webview → extension host. */
export type ToHost =
  | { type: 'syncHistory' }
  | { type: 'moreHistory'; section?: 'pinned' | 'archived' }
  | { type: 'retrySave'; id: string }
  | { type: 'ready' }
  | { type: 'send'; text: string; prefs: Prefs }
  | { type: 'stop' }
  | { type: 'prefs'; prefs: Prefs }
  | { type: 'newChat' }
  | { type: 'openChat'; id: string }
  | { type: 'historyAction'; id: string; project: string; action: 'rename' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete' }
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
  | { type: 'historyRejected'; text: string }
  | { type: 'state'; state: ViewState };
