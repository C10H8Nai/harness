import type { LookChange, LookOwner } from './core/appearance';
import type { MediaLook, MediaProblem, MediaRequest, MediaSource, Volume } from './core/media';
import type { AgentId, Autonomy, QuestionReply, ComposerDraft, NativeCommand, PreferencePick, Prefs, SendMode, TurnStop } from './core/types';
import type { StateFrame } from './viewSync';

export interface ChatMenuRow {
  number: number;
  name: string;
  state: 'running' | 'open' | 'closed';
}
export type ChatStop = 'stopped' | 'newer' | 'pending' | 'unresponsive' | 'idle';
type ChatRequest = { project: string; chat: string; request: string };
export type ChatNames = Partial<Record<number, string[]>>;

/** Webview → extension host. */
export type ToHost =
  | { type: 'job'; chat: string; job: string; action: 'send' | 'decline' | 'withdraw' | 'stop' | 'unwatch' | 'open' }
  | ({ type: 'listChats' } & ChatRequest)
  | ({ type: 'lookupChats'; numbers: number[] } & ChatRequest)
  | ({ type: 'stopChat'; number: number; at: number } & ChatRequest)
  | { type: 'revealChat'; project: string; chat: string; number: number }
  | { type: 'syncHistory' }
  | { type: 'searchHistory'; project: string; request: string; query: string }
  | { type: 'openHistoryHit'; project: string; request: string; id: string; hit: import('./core/historySearch').SearchHit }
  | { type: 'historyLocated'; token: string }
  | { type: 'answerQuestion'; cardId: string; reply: QuestionReply }
  | { type: 'ready' }
  | { type: 'syncState'; revision: number }
  | { type: 'focus' }
  | { type: 'sidebarDraft'; draft: ComposerDraft }
  | { type: 'draftReceived' }
  /**
   * `priority`: "Send ahead" (P01S04), only for a busy chat; without it (older views, Telegram) — a plain send.
   * `to`: the members the panel showed for a message naming nobody (P01S25C02, C04), instead of the owner or the router's pick.
   */
  | { type: 'send'; at?: number; text: string; prefs: Prefs; to?: AgentId[]; priority?: boolean; /** Sent from Telegram (P01S08). */ phone?: boolean }
  /** `@member /name args`: one of the member's own CLI commands (P01S16C01). */
  | { type: 'nativeCommand'; text: string; agent: AgentId; name: string; args: string; prefs: Prefs; chat: string }
  /** The slash menu opened for this member: list its commands for the workspace folder. */
  | { type: 'listCommands'; agent: AgentId; autonomy: Autonomy }
  /**
   * `runs`, `tasks`: the work in progress the CEO chose for and the background tasks it left (P01S14C02); work changed
   * since makes the choice void. `turn`: "Stop this turn only", which ends no run and spares those tasks.
   * `only`: just these runs; everything else goes on, the queue too (P01S25).
   */
  | { type: 'stop'; only?: string[]; turn?: boolean; chat?: string; runs?: string[]; tasks?: string[] }
  | { type: 'prefs'; prefs: Prefs; picked?: PreferencePick }
  | { type: 'newChat' }
  | { type: 'openChat'; id: string }
  | { type: 'historyAction'; id: string; project: string; action: 'rename' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'delete' }
  | { type: 'moreHistory'; section?: 'pinned' | 'archived' }
  | { type: 'retrySave'; id: string }
  | { type: 'review'; id: string; reviewer?: AgentId }
  | { type: 'fix'; id: string }
  | { type: 'rerun'; id: string; stronger: boolean; phone?: boolean }
  | { type: 'debate'; round: string; phone?: boolean }
  | { type: 'continueTeam'; id: string; phone?: boolean }
  | { type: 'unqueue'; id: string }
  /** Brainstorm mode's access picker writes the `harness.brainstorm.autonomy` setting. */
  | { type: 'discussionAutonomy'; autonomy: Autonomy }
  /** The send menu writes the `harness.sendMode` setting: one choice for every chat. */
  | { type: 'sendMode'; mode: SendMode }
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
  /** `exact`: the path is the file's own, as for a picture on screen; when it is gone, no other is looked for. */
  | { type: 'openFile'; path: string; exact?: boolean }
  | { type: 'openLink'; url: string }
  | { type: 'copy'; text: string }
  /**
   * Files dropped or pasted into the composer: `uris` exist on disk, `files` carry their bytes as base64 (empty when too
   * large). `image` is a picture picked from a reply, by the path the reply shows it under.
   */
  | { type: 'attach'; id: number; uris: string[]; files: { name: string; data: string }[]; image?: string }
  /** Pictures for image paths: attachments above the input, images a message names. */
  | { type: 'preview'; chat: string; paths: string[] }
  /** What a media file holds and its first picture, for the player a message shows. */
  | { type: 'lookMedia'; chat: string; path: string }
  | { type: 'openMedia'; path: string; id: number; request: MediaRequest }
  /** Takes back an `openMedia`, answered or not. */
  | { type: 'closeMedia'; id: number }
  /** The user set how loud a file plays. */
  | { type: 'mediaVolume'; path: string; volume: Volume }
  /** A change to an agent's name, other names or color; the picture comes from pickAvatar. */
  | { type: 'look'; agent: LookOwner; change: LookChange }
  | { type: 'pickAvatar'; agent: LookOwner }
  /** Back to the CLI's name and look, or only drop the picture. */
  | { type: 'resetLook'; agent: LookOwner; part?: 'avatar' }
  /** A member's card menu opened: which agents its CLI offers, answered with a `memberAgents` message. */
  | { type: 'memberAgents'; agent: AgentId }
  /** The CLI agent one permission runs as; none: the CLI's default. */
  | { type: 'setMemberAgent'; agent: AgentId; permission: Autonomy; cliAgent?: string }
  /** Check a member's CLI again (P01S32C02 D11): it calls the CLI's model a few times. */
  | { type: 'recheck'; agent: AgentId }
  /** Whether a member the user added takes work nobody named it for. */
  | { type: 'setAutoPick'; agent: AgentId; on: boolean }
  | { type: 'command'; command: 'settings' | 'refresh' | 'limits' | 'log' | 'trust' | 'telegram' | 'addMember' };

/** Extension host → webview. */
export type ToWebview =
  | ({ type: 'chatStopped'; result: ChatStop } & ChatRequest)
  | ({ type: 'chatMenu'; rows: ChatMenuRow[]; unreadable?: true } & ChatRequest)
  | ({ type: 'chatNames'; names: ChatNames } & ChatRequest)
  | { type: 'historyResults'; project: string; request: string; rows: import('./core/historySearch').SearchRow[];
      removed: string[]; done: boolean; partial: boolean }
  | { type: 'historyOpened'; request: string }
  | { type: 'historyRejected'; text: string }
  | StateFrame
  | { type: 'takeDraft' }
  /** The answer to `attach`, for the view that asked: paths to attach to the draft. */
  | { type: 'attached'; id: number; paths: string[] }
  /**
   * The answer to `preview`: a data URL per path, empty when there is no picture to show, and the file it is of.
   * `pending`: the project is being searched for it, and another answer follows. The same goes for `mediaLook`.
   */
  | { type: 'previews'; chat: string; pending?: boolean; items: { path: string; data: string; file?: string }[] }
  | { type: 'mediaLook'; chat: string; path: string; pending?: boolean; file?: string; look: MediaLook | MediaProblem; volume?: { key: string; own?: Volume; level: number } }
  /** A file was set in another view. */
  | { type: 'mediaVolumes'; key: string; volume: Volume }
  /** Another chat started playing. */
  | { type: 'stopMedia' }
  /** The answer to `openMedia`, by its id. */
  | { type: 'mediaSource'; id: number; source: MediaSource | MediaProblem | 'same' }
  /** A member was just added: put its @name in the input, ahead of what is there, for the user to send. */
  | { type: 'mention'; name: string }
  /** A request to bridge a CLI: goes after what the input holds, for the user to finish and send (P01S11C03). */
  | { type: 'draft'; text: string }
  /** The agents a member's CLI offers, or why they couldn't be listed or the choice couldn't be saved. */
  | { type: 'memberAgents'; agent: AgentId; agents?: { id: string; description?: string }[]; error?: string }
  /** A member's commands for the slash menu, or why they couldn't be read. */
  | { type: 'commands'; agent: AgentId; autonomy: Autonomy; commands?: NativeCommand[]; error?: string }
  /** How "Stop this turn only" went (P01S14C02). */
  | ({ type: 'turnStop' } & TurnStop);
