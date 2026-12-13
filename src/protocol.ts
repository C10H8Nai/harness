import type { AgentId, Prefs, ViewState } from './core/types';

/** Webview → extension host. */
export type ToHost =
  | { type: 'syncHistory' }
  | { type: 'searchHistory'; project: string; request: string; query: string }
  | { type: 'openHistoryHit'; project: string; request: string; id: string; hit: import('./core/historySearch').SearchHit }
  | { type: 'historyLocated'; token: string }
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
  | { type: 'historyResults'; project: string; request: string; rows: import('./core/historySearch').SearchRow[];
      removed: string[]; done: boolean; partial: boolean }
  | { type: 'historyOpened'; request: string }
  | { type: 'historyRejected'; text: string }
  | { type: 'state'; state: ViewState };
