import type { Locale } from '../i18n';

/** The agents Harness ships with: always registered, in this order, under these labels. */
export const BUILTIN_AGENT_IDS = ['claude', 'codex', 'gemini'] as const;
/** A member's id: a built-in one, or a lower-case one the user registered (core/roster). */
export type AgentId = string;

/**
 * Every registered member: the built-in three, then the user's own in settings order, enabled or not.
 * `registerMembers` (core/roster) rewrites it in place, so code that iterates it sees the current roster.
 */
export const AGENT_IDS: AgentId[] = [...BUILTIN_AGENT_IDS];

/**
 * Each registered member's label, kept in step with `AGENT_IDS`. A member removed from the roster since reads as its
 * id, so the messages it left still say who wrote them.
 */
export const AGENT_LABELS: Record<AgentId, string> = new Proxy<Record<AgentId, string>>(
  { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' },
  { get: (labels, id) => (typeof id !== 'string' ? undefined : Object.hasOwn(labels, id) ? labels[id] : id) },
);

/** A member the user added, as the roster knows it. */
export interface ExtraMember {
  id: AgentId;
  label: string;
  /** The router and unnamed brainstorms may call it without anyone naming it; off by default. */
  autoPick?: boolean;
}

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const TIERS = ['trivial', 'standard', 'hard', 'critical'] as const;
export type Tier = (typeof TIERS)[number];

export const DOMAINS = ['code', 'frontend', 'design', 'research', 'writing', 'marketing', 'planning', 'data', 'other'] as const;
export type Domain = (typeof DOMAINS)[number];

/** What the agent may do in the workspace. */
export type Autonomy = 'readonly' | 'auto' | 'full';
/** How the CEO's message is handled. */
export type Mode = 'auto' | 'team' | 'brainstorm';
/** Spend profile: shifts the routed tier down (eco) or up (max). */
export type Profile = 'eco' | 'balanced' | 'max';

export interface ModelChoice {
  model?: string;
  effort: Effort;
}

export interface LimitWindow {
  /** 0..100 */
  usedPercent: number;
  /** Unix seconds. */
  resetsAt?: number;
}

export interface AgentLimits {
  /** `null`: the plan has no such window (Codex on Pro only has a weekly one). */
  fiveHour?: LimitWindow | null;
  weekly?: LimitWindow | null;
  /**
   * A run failed on spent quota: the agent sits out until `until` (unix seconds) whatever the windows say,
   * because the CLI's own report can disagree with the server. `null` clears it.
   */
  exhausted?: Exhaustion | null;
  updatedAt: number;
}

export interface Exhaustion {
  until: number;
  /** The CLI's error, shown to the CEO. */
  message: string;
}

export interface Usage {
  input: number;
  output: number;
  cached?: number;
}

export interface Question {
  id: string;
  prompt: string;
  header?: string;
  options: { id: string; label: string; description?: string }[];
  multiple: boolean;
  allowOther: boolean;
  secret?: boolean;
}

export interface Selection {
  options: string[];
  text?: string;
}

export type QuestionReply = { cancel: true } | { answers: Record<string, Selection> };

export type MemberFailure = 'unsupported' | 'unavailable' | 'quota' | 'busy' | 'missed' | 'unconfirmed' | 'unanswered' | 'failed' | 'stopped';
export interface MemberQuestion {
  target: AgentId;
  work?: string;
  clarifies?: string;
  proxy?: boolean;
  failure?: MemberFailure;
}

export interface QuestionCard {
  member?: MemberQuestion;
  id: string;
  questions: Question[];
  status: 'waiting' | 'sending' | 'answered' | 'cancelled' | 'interrupted';
  invalid?: string;
  answers?: Record<string, Selection>;
}

/** Each invocation binds one live transport request. Writing is not an acknowledgement. */
export type MemberTool = (name: 'ask_member' | 'reply_member', args: unknown, send: (result: object) => boolean) =>
  (accepted: boolean) => void;
export type AskUser = (questions: Question[], send: (reply: QuestionReply) => boolean) => (accepted: boolean) => void;

/** A single call into an agent CLI. */
export interface RunRequest {
  /** Text-only question turn. Check the live owner immediately before sending. Never fall back to a new session. */
  textTurn?: () => boolean;
  /** Original input without the format hint. Never supplied for answers or cancellations. */
  textFallback?: string;
  memberTool?: MemberTool;
  /** A wake is useless without reply_member. Never degrade it to an ordinary prompt. */
  answering?: boolean;
  askUser?: AskUser;
  prompt: string;
  cwd: string;
  model?: string;
  effort?: Effort;
  autonomy: Autonomy;
  /** A title for a newly created session, without asking the model to generate one. */
  sessionTitle?: string;
  /** Resume this agent-native session/thread. */
  sessionId?: string;
  /** Extra system instructions (only applied when a new session starts). */
  systemPrompt?: string;
  /** Ask for structured output matching this JSON schema. */
  jsonSchema?: object;
  /** One-shot call: no tools, no saved session (router, synthesis). */
  ephemeral?: boolean;
  /** Takes messages for the turn in progress (P01S04C03); an adapter that can't leaves it alone. */
  inbox?: RunInbox;
}

export type SteerResult = 'adopted' | 'late' | 'missed' | 'unconfirmed';

/**
 * The adapter installs write while the run can take messages, and settles every write before returning. The CLI
 * read the message in this turn (adopted) or a later turn of the same run (late), definitely missed it (read once
 * after the run), or may have read it (unconfirmed: never resend automatically). Call taken at the read boundary,
 * before emitting subsequent output, so the view can split the run there (P01S04C06).
 */
export interface RunInbox {
  /** A running CLI can accept ordinary steering before its private return channel is ready. */
  memberReady?: Promise<boolean>;
  /** Directed input is separate from user steering for members that only implement questions. */
  writeMember?: (text: string) => Promise<SteerResult>;
  write?: (text: string, taken?: (late: boolean) => void) => Promise<SteerResult>;
  /**
   * Ends the turn in progress but not the run (P01S14C02): the CLI stops what it is doing in the foreground, its
   * background tasks go on and wake it with how they ended. Set while the turn can still be stopped this way.
   */
  interrupt?: () => Promise<TurnStop>;
}

/** How "Stop this turn only" went (P01S14C02): `reason` says why the turn may still be going. */
export type TurnStop = { ok: true } | { ok: false; reason: string };

/**
 * What Stop acts on (P01S14C02): every run in progress and the background tasks they left running. `turn`: one of the
 * runs with such tasks is in a turn of its own, which "Stop this turn only" can end without them.
 */
export interface StopWork {
  runs: string[];
  tasks: string[];
  turn: boolean;
}

export function stopWork(messages: ChatMessage[]): StopWork {
  const live = messages.filter((m) => m.status === 'streaming' || m.status === 'routing');
  const tasks = (m: ChatMessage) => (m.background ?? []).filter((x) => x.status === 'running').map((x) => x.id);
  return {
    runs: live.map((m) => m.id),
    tasks: live.flatMap(tasks),
    turn: live.some((m) => m.status === 'streaming' && !m.turnEnded && tasks(m).length > 0),
  };
}

/** The same runs and tasks: a choice made for one applies to the other. */
export function sameStopWork(a: Pick<StopWork, 'runs' | 'tasks'>, b: Pick<StopWork, 'runs' | 'tasks'>): boolean {
  const same = (x: string[], y: string[]) => x.length === y.length && x.every((id) => y.includes(id));
  return same(a.runs, b.runs) && same(a.tasks, b.tasks);
}

/** Normalised stream events emitted by every adapter. */
export type AgentEvent =
  | { kind: 'session'; id: string }
  | { kind: 'model'; model: string }
  /** `newBlock`: this text starts a new paragraph/turn, not a continuation. */
  | { kind: 'text'; delta: string; newBlock?: boolean }
  | { kind: 'tool'; id: string; name: string; detail?: string }
  /** `stopped`: it ended because the CEO stopped the turn (P01S14C02), not because it failed. */
  | { kind: 'tool_done'; id: string; ok: boolean; stopped?: boolean }
  /**
   * What the CLI said about a background task (P01S14): fields it didn't give are left out. `startedAt` only when the
   * CLI gave the time.
   */
  | { kind: 'background'; id: string; description?: string; startedAt?: number; status?: BackgroundTask['status']; toolId?: string }
  /** The agent's turn ended (`ended`), or a new one began in the same process, e.g. woken by a background task (P01S14). */
  | { kind: 'turn'; ended: boolean }
  | { kind: 'usage'; usage: Usage }
  | { kind: 'limits'; limits: AgentLimits }
  | { kind: 'error'; message: string };

export interface RunOutcome {
  ok: boolean;
  text: string;
  sessionId?: string;
  structured?: unknown;
  error?: string;
  usage?: Usage;
  /** Something the CEO should know about the run besides its answer (a member's config changed during it). */
  notice?: string;
  /**
   * The native session to resume is gone (true) or not (false). Undefined: the orchestrator guesses from the error,
   * which a CLI's other "not found" errors (a plugin, a model) can fool.
   */
  sessionLost?: boolean;
  /** The CEO stopped the turn (P01S14C02) and nothing answered after it: stopped, not failed. */
  stopped?: boolean;
}

export interface AgentStatus {
  id: AgentId;
  installed: boolean;
  version?: string;
  path?: string;
  error?: string;
}

export interface AgentAdapter {
  /** Opt-in only: can resume exactly, disable native forms, and emit session after the prompt is accepted. */
  readonly textQuestions?: boolean;
  /** Implements interactive questions for a custom member, subject to a live transport check. */
  readonly interactiveQuestions?: boolean;
  readonly id: AgentId;
  detect(): Promise<AgentStatus>;
  run(req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<RunOutcome>;
  /** Current subscription quota, read without a model call. */
  readLimits?(): Promise<AgentLimits | undefined>;
  /** Models the CEO can pin this agent to. */
  listModels?(): Promise<string[]>;
  /** Ends any process the adapter keeps between runs (the extension is going away). */
  dispose?(): void;
  /** The CLI's own agents (personas) a permission can be mapped to. */
  listAgents?(): Promise<string[]>;
}

// ---- Conversation model (shared with the webview) ----

export interface ToolPart {
  type: 'tool';
  id: string;
  name: string;
  detail?: string;
  /** `stopped`: cut off by Stop, a stopped turn or a reload, which isn't a failure (P01S14C02). */
  status: 'running' | 'ok' | 'error' | 'stopped';
  /** When the tool started and ended (P01S14): the view shows how long it has run, then how long it took. */
  startedAt?: number;
  endedAt?: number;
}

/** A task the agent left running in the background (Claude's `run_in_background`, P01S14), as the CLI reported it. */
export interface BackgroundTask {
  id: string;
  description?: string;
  /** The CLI's start time, or when the task was first seen. */
  startedAt: number;
  /** `unknown`: the run was cut off (a crash, a reload) before the CLI said how the task ended. */
  status: 'running' | 'completed' | 'failed' | 'stopped' | 'unknown';
  /** The tool call that started it. */
  toolId?: string;
}
export interface TextPart {
  type: 'text';
  text: string;
}
export type Part = TextPart | ToolPart;

export interface RouteInfo {
  agent: AgentId;
  model?: string;
  effort: Effort;
  tier: Tier;
  domain?: Domain;
  autonomy: Autonomy;
  reason: string;
  via: 'mention' | 'llm' | 'heuristic' | 'system';
  /** Full model id reported by the CLI (e.g. alias "opus" → "claude-opus-5-5"). */
  resolvedModel?: string;
}

export type MessageKind = 'answer' | 'brainstorm' | 'debate' | 'synthesis' | 'review' | 'fix' | 'plan' | 'task' | 'report' | 'notice';

export type TaskStatus = 'pending' | 'running' | 'done' | 'error' | 'stopped' | 'skipped';

/** The lead's verdict after a team iteration. */
export interface TeamStatus {
  status: 'done' | 'continue' | 'blocked';
  reason: string;
}

/** One assignment from the lead's team plan. */
export interface PlanTask {
  id: string;
  title: string;
  agent: AgentId;
  domain: Domain;
  tier: Tier;
  /** Self-contained brief for the assignee. */
  task: string;
  /** Files or folders this task owns, so colleagues working in parallel don't collide. */
  scope?: string;
  /** Tasks that must finish first. */
  dependsOn: string[];
  /** The agent that started the task and ran out of quota: the new assignee is told to pick up after it. */
  takeoverFrom?: AgentId;
  /** A model the lead asked for (the CEO's pin still wins); otherwise the tier decides. */
  model?: string;
  status: TaskStatus;
  /** The message that executes the task. */
  messageId?: string;
}
export type MessageStatus = 'routing' | 'streaming' | 'done' | 'error' | 'stopped';

export interface ChatMessage {
  questions?: QuestionCard[];
  /** IDs only: the original card owns the text, answer and delivery status. */
  incoming?: { id: string; source: string; from: AgentId }[];
  answering?: boolean;
  id: string;
  role: 'user' | 'agent' | 'system';
  agent?: AgentId;
  kind?: MessageKind;
  /** Message this one answers (user message, or the reviewed/brainstorm message). */
  replyTo?: string;
  /** Brainstorm round id: groups parallel answers and their synthesis. */
  round?: string;
  parts: Part[];
  status: MessageStatus;
  route?: RouteInfo;
  /** Short line under the header, e.g. a plan task title. */
  subtitle?: string;
  /** kind 'plan': the lead's assignments and their progress. */
  plan?: PlanTask[];
  /** kind 'task': which plan task this message executes (the plan is `replyTo`). */
  taskId?: string;
  /** kind 'task' | 'report': the brief the agent got, so the run can be repeated. */
  prompt?: string;
  /** Team runs: the CEO message that set the goal, and which iteration this belongs to. */
  goal?: string;
  iteration?: number;
  /** kind 'report': the lead's verdict. */
  teamStatus?: TeamStatus;
  usage?: Usage;
  error?: string;
  /** The run failed because the agent's subscription quota is spent. */
  outOfQuota?: boolean;
  /** A side question's answer (P01S04): read-only, in a CLI session of its own that is neither resumed nor kept. */
  side?: boolean;
  /** Reads what the CEO sent ahead during this agent's previous run (P01S04 D6): a retry keeps that run's permissions. */
  readAhead?: boolean;
  /**
   * A CEO message these members took into the turn they were running (P01S04C03): their sessions have it, so it isn't
   * shown to them again as chat context.
   */
  steered?: AgentId[];
  /** Of `steered`, those whose CLI read it only after the turn it was written into had ended (P01S14). */
  steeredLate?: AgentId[];
  /**
   * The CEO messages this run took in mid-turn (P01S04C06), in the order taken: `at` is the index of the first part
   * written after `message`. The view shows that message between the parts, where the agent read it; the answer
   * itself stays one message.
   */
  splits?: { at: number; message: string }[];
  /** Tasks this run left running in the background, and how each ended (P01S14). */
  background?: BackgroundTask[];
  /**
   * The agent's turn has ended while its process goes on, waiting for background tasks to wake it with how they ended
   * (P01S14).
   */
  turnEnded?: boolean;
  /** The CEO stopped this turn only (P01S14C02): its background tasks go on and wake it to report here. */
  turnStopped?: boolean;
  createdAt: number;
  endedAt?: number;
}

/**
 * A message sent ahead to a member who is busy (P01S04 D6): it doesn't wait in the queue but hangs under that member's
 * run and is read right after it. Kept with the chat until read, so a reload can hand it back to the input.
 */
export interface Followup {
  /** The message sent: copies for several busy members share it, and are taken back together. */
  id: string;
  text: string;
  /** Who reads it. None while the router is still choosing whom the message is for. */
  agent?: AgentId;
  /** The run it hangs under: that member's message. */
  work?: string;
  /** The CEO's message already in the chat (a free member answered it aside, or another recipient read it first). */
  posted?: string;
  /** When it was sent: copies, and one the router took a while to place, are read in this order. */
  createdAt: number;
  /**
   * Written into the member's turn in progress, waiting to hear whether it was taken in after the current step
   * (P01S04C03). Can't be taken back meanwhile: the CLI may be reading it.
   */
  steering?: boolean;
  /** Delivery may have succeeded. Only an explicit take-back can return this copy to the input. */
  unconfirmed?: boolean;
  /**
   * Taken back unread (D7 b): only its text is left, waiting for the input. Kept with the chat until the view says it
   * has it, so a reload in between doesn't lose it.
   */
  back?: boolean;
}

export interface AgentSession {
  id: string;
  /** Index of the last conversation message this agent has been shown. */
  seen: number;
}

export function waitingForUser(conv: Pick<Conversation, 'messages'>): boolean {
  return conv.messages.some((m) => m.status === 'streaming' && m.questions?.some((c) => !c.member && c.status === 'waiting'));
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  sessions: Partial<Record<AgentId, AgentSession>>;
  /** Messages sent ahead to busy members, not read yet, in the order sent (P01S04 D6). */
  followups?: Followup[];
}

export interface Prefs {
  mode: Mode;
  profile: Profile;
  autonomy: Autonomy;
  /** Team runs keep iterating (plan → tasks → check) until the lead says the goal is reached. */
  autopilot: boolean;
  /** Models the CEO pinned: every run of that agent uses it instead of the tier's model. */
  models?: Partial<Record<AgentId, string>>;
  /** The agents this chat works with (non-empty, known ids, each once); everyone usable when absent. */
  agents?: AgentId[];
}

export interface AgentView {
  id: AgentId;
  label: string;
  installed: boolean;
  /** The global switch (`harness.agents.<id>.enabled`). */
  enabled: boolean;
  /** Left out of this chat's members: `enabled` still tells about the settings. */
  excluded?: boolean;
  version?: string;
  error?: string;
  limits?: AgentLimits;
  busy: boolean;
  /** Background tasks this agent's runs in this chat still have running (P01S14). */
  background?: number;
  /** Models to pin, for the agent card's menu. */
  models: string[];
  /** A member whose CLI has agents of its own: the one each permission runs as (none: the CLI's default). */
  cliAgents?: Partial<Record<Autonomy, string>>;
}

export interface TelegramView {
  /** `pairing`: connected, waiting for the CEO's /start; `elsewhere`: another VS Code window serves the bot. */
  state: 'off' | 'pairing' | 'on' | 'elsewhere';
  bot?: string;
  window?: string;
}

/** A message waiting for its chat to be free. Those sent ahead never wait here (P01S04 D6). */
export interface QueuedView {
  handoff?: boolean;
  /** Given when it was queued: the view acts on this message even if the queue moved meanwhile. */
  id: string;
  text: string;
}

export interface ViewState {
  conversation: Conversation;
  history: { id: string; title: string; updatedAt: number }[];
  agents: AgentView[];
  running: boolean;
  /** Messages the CEO sent while the team was busy, in the order they will run. */
  queue: QueuedView[];
  prefs: Prefs;
  workspace?: string;
  /** False in VS Code's Restricted Mode: agents must not run until the folder is trusted. */
  trusted: boolean;
  /** UI language, resolved by the host. */
  locale: Locale;
  telegram: TelegramView;
  /** This panel came back after a reload, but its chat no longer exists: the draft in it was written for that chat. */
  chatMissing?: boolean;
  incomingDraft?: string;
  /** Text taken back from the chat (P01S04 D7 b) for the input, oldest first; the view says which ones it took. */
  returned?: { id: string; text: string }[];
  /** The user's own members, so the view knows the same roster as the host. */
  extraMembers?: ExtraMember[];
}

export function messageText(m: ChatMessage): string {
  return m.parts
    .filter((p): p is TextPart => p.type === 'text')
    .map((p) => p.text)
    .join('\n\n')
    .trim();
}
