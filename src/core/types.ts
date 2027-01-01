import type { Locale } from '../i18n';
import type { Looks } from './appearance';
import { hidePartialSuggestion, isLead, stripPlanBlock } from './suggestion';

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
  /**
   * The router and unnamed brainstorms may call it without anyone naming it. False: only when named, even with nobody
   * else to ask. Left out (settings written before the choice existed): only when named, unless nobody else is there.
   */
  autoPick?: boolean;
}

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const TIERS = ['trivial', 'standard', 'hard', 'critical'] as const;
export type Tier = (typeof TIERS)[number];

export const DOMAINS = ['code', 'frontend', 'design', 'research', 'writing', 'marketing', 'planning', 'data', 'other'] as const;
export type Domain = (typeof DOMAINS)[number];

/** What the agent may do in the workspace. */
export type Autonomy = 'readonly' | 'auto' | 'full';
/** What Enter does while a chat is busy (the `harness.sendMode` setting): wait in its queue, or steer the work. */
export type SendMode = 'queue' | 'steer';
/** How the CEO's message is handled. */
export type Mode = 'auto' | 'team' | 'brainstorm';
/**
 * Roles the CEO may hand-pick per chat (P01S08), one per mode: the owner answers unnamed messages in auto mode,
 * the lead plans and checks team work, the moderator sums up a discussion.
 */
export type Role = 'owner' | 'lead' | 'moderator';
export type PreferencePick = 'mode' | Role | 'reviewer';
/** Spend profile: shifts the routed tier down (eco) or up (max). */
export type Profile = 'eco' | 'balanced' | 'max';

export interface ModelChoice {
  model?: string;
  effort: Effort;
}

/** What one run's model and effort are picked from. The page's two pins are independent of each other. */
export interface ModelRequest {
  /** The tier table's choice. */
  tier: ModelChoice;
  /** The model the user pinned for the agent on this page. */
  pinned?: string;
  pinnedEffort?: Effort;
  /** The model the lead gave this team task. A pin on the page wins over it. */
  assigned?: string;
  /** The agent's models as the host knows them now. */
  models: string[];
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
  unknown?: true;            // The CLI gave no reset time.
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
  /** A question about another chat. Never persist the transcript or its storage ID here. */
  chat?: {
    number: number;
    name?: string;
    state?: 'busy' | 'closed' | 'old';
    until?: number;
    from?: number;
    problem?: {
      why: 'unreachable' | 'unreadable' | 'absent' | 'unverified' | 'missing' | 'quota' | 'none' | 'timeout';
      others?: AgentId[];
      reset?: number;
    };
  };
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
export type MemberName = 'ask_member' | 'reply_member' | 'hand_over' | 'report_back';
export type MemberTool = (name: MemberName, args: unknown, send: (result: object) => boolean) =>
  (accepted: boolean) => void;
export type AskUser = (questions: Question[], send: (reply: QuestionReply) => boolean) => (accepted: boolean) => void;

/**
 * What one turn's message is made of, before the adapter adds anything (P01S27C02, `prompts/assemble.ts`). The order
 * the parts are sent in is P01S27 D1: notices, the team's messages, this turn's short lines, tools, then the task.
 */
export interface TurnParts {
  /** The names in the chat changed since the session last heard them. */
  renamed?: string;
  /** What changed in the standing rules or the roster since the session last heard them. */
  news?: string;
  chats?: string;
  /** What the team said since the member last read. */
  context?: string;
  /** Short lines about this turn, worded at dispatch: a side answer, replies in parallel. */
  notes?: string[];
  /** Asks for a name for the chat's work, with how to write one: only in the rounds that need it (P01S34 D3). */
  naming?: string;
  /** Asks for a suggested next message: only a turn with nothing known to follow it gets this (P01S27 D4). */
  predict?: string;
  /** The work itself: the user's words, a handoff, a review. */
  task: string;
}

/** A single call into an agent CLI. */
export interface RunRequest {
  /** A separate, verified read-only transcript lookup, never a normal session. */
  record?: boolean;
  /** Text-only question turn. Check the live owner immediately before sending. Never fall back to a new session. */
  textTurn?: () => boolean;
  /** Original input without the format hint. Never supplied for answers or cancellations. */
  textFallback?: string;
  memberTool?: MemberTool;
  memberTools?: MemberName[];
  once?: boolean;
  /** A wake is useless without reply_member. Never degrade it to an ordinary prompt. */
  answering?: boolean;
  askUser?: AskUser;
  prompt: string;
  /**
   * The parts `prompt` was put together from (P01S27C02). An adapter that adds to the message builds it from these with
   * `turnText`, so the order is decided in one place. Absent when the prompt was written whole.
   */
  turn?: TurnParts;
  cwd: string;
  model?: string;
  effort?: Effort;
  autonomy: Autonomy;
  /** Sent from the phone, where nothing about a run may change with what the panel gains. */
  fromPhone?: boolean;
  /**
   * Whether other members are in this chat, so what is said here reaches them too (P01S10C04). Asked at each CLI start:
   * the answer to a text question starts the CLI again, and someone may have joined meanwhile.
   */
  shared?: () => boolean;
  /** A title for a newly created session, without asking the model to generate one. */
  sessionTitle?: string;
  /** Resume this agent-native session/thread. */
  sessionId?: string;
  /** Standing instructions, given on every run. Without `AgentAdapter.standing` only a new session takes them. */
  systemPrompt?: string;
  /** Ask for structured output matching this JSON schema. */
  jsonSchema?: object;
  /** One-shot call: no saved session (router, synthesis). */
  ephemeral?: boolean;
  /** No tools at all (the router's classifier). A CLI that cannot drop its tools runs read-only. */
  noTools?: boolean;
  /** Takes messages for the turn in progress (P01S04C03); an adapter that can't leaves it alone. */
  inbox?: RunInbox;
  /** Runs one of the CLI's own commands as is: the adapter writes it in the CLI's syntax and adds nothing to it. */
  native?: { name: string; args: string };
  /** Timers of this session that ended with their process: resuming it brings them back (P01S31 D7). */
  restoredTimers?: BackgroundTask[];
}

export type SteerResult = 'adopted' | 'late' | 'missed' | 'unconfirmed';

/** Words for a run in progress. A function when they may change while they wait: called right before they are written. */
export type InboxText = string | (() => string);
export const inboxText = (text: InboxText): string => (typeof text === 'string' ? text : text());

/**
 * The adapter installs write while the run can take messages, and settles every write before returning. The CLI
 * read the message in this turn (adopted) or a later turn of the same run (late), definitely missed it (read once
 * after the run), or may have read it (unconfirmed: never resend automatically). Call taken at the read boundary,
 * before emitting subsequent output, so the view can split the run there (P01S04C06). A message may wait in the
 * adapter first: call claim right before writing it to the CLI. False means it was taken back meanwhile, so it isn't
 * written and counts as missed (P01S25C03).
 */
export interface RunInbox {
  /** A running CLI can accept ordinary steering before its private return channel is ready. */
  memberReady?: Promise<boolean>;
  /**
   * A teammate's question or answer, apart from the user's steering: some members take only these, and Claude takes them
   * only in the turn the run was started for, while the user may also break its wait for a timer (P01S31 D4).
   */
  writeMember?: (text: string) => Promise<SteerResult>;
  write?: (text: InboxText, taken?: (late: boolean) => void, claim?: () => boolean) => Promise<SteerResult>;
  /**
   * Calls taken now for what the CLI has confirmed, though its place in the output has not come yet (P01S04C05): a stop
   * takes the rest back, and that place may never come.
   */
  settle?: () => void;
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
  /** How many of `tasks` are timers waiting to go off (P01S31): the choice names them. One the turn itself waits for ends with it. */
  timers: number;
  turn: boolean;
}

export function stopWork(messages: ChatMessage[]): StopWork {
  const live = messages.filter((m) => m.status === 'streaming' || m.status === 'routing');
  const tasks = (m: ChatMessage) => (m.background ?? []).filter(outlivesTurn);
  return {
    runs: live.map((m) => m.id),
    tasks: live.flatMap(tasks).map((x) => x.id),
    timers: live.flatMap(tasks).filter((x) => x.timer).length,
    turn: live.some((m) => m.status === 'streaming' && !m.turnEnded && tasks(m).length > 0),
  };
}

/** A background task still running that goes on when its turn ends: not a timer the turn itself waits for (P01S31 D8). */
export function outlivesTurn(task: BackgroundTask): boolean {
  return task.status === 'running' && !task.timer?.turn;
}

/** The same runs and tasks: a choice made for one applies to the other. */
export function sameStopWork(a: Pick<StopWork, 'runs' | 'tasks'>, b: Pick<StopWork, 'runs' | 'tasks'>): boolean {
  const same = (x: string[], y: string[]) => x.length === y.length && x.every((id) => y.includes(id));
  return same(a.runs, b.runs) && same(a.tasks, b.tasks);
}

/**
 * How Harness runs a CLI's own command. `compact`: summarises the native session in place. `query`: answered by the CLI
 * without changing the session. `prompt`: a custom command or skill, run as a turn with the chat's permissions.
 * `builtin`, `reset`: listed by the CLI but not run from the panel (not verified there; would clear the chat).
 */
export type NativeCommandKind = 'compact' | 'query' | 'prompt' | 'builtin' | 'reset';

/** A command or skill a member's CLI offers for the current folder. */
export interface NativeCommand {
  name: string;
  description: string;
  argumentHint?: string;
  kind: NativeCommandKind;
}

export const runnableCommand = (c: NativeCommand | undefined): boolean => !!c && (c.kind === 'compact' || c.kind === 'query' || c.kind === 'prompt');

/**
 * `@member /name args`, or `/name args` with no member named, typed in the composer. `name` is empty when only the
 * slash was typed. A path such as `/src/a.ts` has another slash in it and stays text.
 */
export function parseNativeCommand(text: string): { mention?: string; name: string; args: string } | undefined {
  const m = COMMAND_LINE.exec(text.trim());
  return m ? { mention: m[1], name: m[2], args: (m[3] ?? '').trim() } : undefined;
}

/**
 * What a command's name may be made of, in any script (an OpenCode command may be `/摘要`, P01S16C02): the menu, the
 * composer and the parser go by the same letters, so a name picked from the menu is never sent as a prompt.
 */
const COMMAND_CHARS = '[\\p{L}\\p{M}\\p{N}_.:-]';
const COMMAND_LINE = new RegExp(`^(?:@([\\p{L}\\p{N}_-]+)\\s+)?\\/(${COMMAND_CHARS}*)(?:\\s+([\\s\\S]*))?$`, 'u');
/** `@member /query` up to the caret: the composer opens that member's commands. */
export const COMMAND_QUERY = new RegExp(`^@([\\p{L}\\p{N}_-]+)\\s+\\/(${COMMAND_CHARS}*)$`, 'u');
const COMMAND_NAME = new RegExp(`^${COMMAND_CHARS}+$`, 'u');
export const commandName = (name: string): boolean => COMMAND_NAME.test(name);

/** What compacting a native session ended with. `before`/`after`: context tokens the CLI reported, when it did. */
export interface CompactOutcome {
  ok: boolean;
  error?: string;
  before?: number;
  after?: number;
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
  /** A picture the agent's own tool made (P01S23C02), by its file. How an adapter learns the path is its own matter. */
  | { kind: 'image'; path: string }
  | { kind: 'reconnecting'; message: string }
  /** The stop asked for can't finish yet (P01S25C03): what it waits for. */
  | { kind: 'stopping'; message: string }
  /**
   * What the CLI said about a background task (P01S14): fields it didn't give are left out. `startedAt` only when the
   * CLI gave the time.
   */
  | { kind: 'background'; id: string; description?: string; startedAt?: number; status?: BackgroundTask['status']; toolId?: string; timer?: TaskTimer }
  /** The CLI no longer has this repeating or one-off job, so resuming the session can't bring it back (P01S31 D7). */
  | { kind: 'timer_gone'; id: string }
  /** A timer the agent set started the turn (P01S31). */
  | { kind: 'wake'; at: number }
  /** What the CLI said about a sub-agent the run started (P01S30): one update at a time, by the CLI's task id. */
  | { kind: 'subagent'; id: string; update: SubagentUpdate }
  /** The agent's turn ended (`ended`), or a new one began in the same process, e.g. woken by a background task (P01S14). */
  | { kind: 'turn'; ended: boolean }
  | { kind: 'usage'; usage: Usage }
  | { kind: 'limits'; limits: AgentLimits }
  | { kind: 'error'; message: string };

export interface RunOutcome {
  unsent?: true;
  unverified?: boolean;
  recordExit?: number | null;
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
  /** How full the session's context is after the run's latest model request, as far as the CLI tells. */
  context?: ContextUsage;
  /** The CEO stopped the turn (P01S14C02) and nothing answered after it: stopped, not failed. */
  stopped?: boolean;
}

/**
 * The context a session's latest model request took: what it sent in plus what it wrote, which the next request
 * carries on. Whole-run token sums don't count: each request resends the context, so they add it up many times.
 */
export interface ContextUsage {
  used?: number;
  /** The model's context window. */
  limit?: number;
  /** `used` is worked out from the latest request's tokens, not a figure the CLI gives as the context. */
  estimated?: boolean;
}

export function nearLimit(context?: ContextUsage): boolean {
  return !!context?.limit && context.limit > 0 && (context.used ?? 0) * 10 >= context.limit * 7;
}

export interface AgentStatus {
  id: AgentId;
  installed: boolean;
  version?: string;
  path?: string;
  error?: string;
}

/** Why a member can't work with an access. `recheck`: checking its CLI again may change that, in up to so many turns. */
export interface Barred {
  why: string;
  recheck?: number;
}

export interface AgentAdapter {
  handsOver?: false;
  /** Minimum tested CLI version, absent when record lookups are disabled. */
  readonly recordAnswers?: string;
  readonly id: AgentId;
  /**
   * How a run with this permission can put questions to the user, by the member's settings now; none: it can't. Only
   * what the CLI supports: the orchestrator's own limits come first, and the run still checks its transport.
   * `interactive`: a live channel during the run. `text`: the answer itself carries the form, so the adapter must
   * resume exactly, disable native forms, and emit session after the prompt is accepted.
   */
  userQuestions?(autonomy: Autonomy): 'interactive' | 'text' | undefined;
  /**
   * The CLI keeps `systemPrompt` apart from the chat, so it doesn't pile up there and outlives a compaction (P01S22).
   * `live`: a session under way also takes a changed text; otherwise it keeps the one it has until it is compacted.
   * `tools`: what the member needs to know about its own tools. `find`: how to look them up, for a CLI that leaves some
   * out of the list it gives the model.
   */
  readonly standing?: { live?: boolean; tools?: string; find?: string };
  /** The CLI tells the model its working directory itself, so the standing rules leave it out (P01S27 D2 A10). */
  readonly tellsCwd?: boolean;
  /**
   * Timers the member sets live in its CLI's process and end once its input closes (P01S31): a side answer keeps its
   * input too, so they go off there as well.
   */
  readonly inputKeepsTimers?: boolean;
  /**
   * Why the member can't work with this access now, nothing when it can. Without it, any access will do. Never raised for
   * it: work it can't do goes to someone else or isn't started (P01S32C02 D9).
   */
  barred?(access: Autonomy): Barred | undefined;
  /** Its CLI can't go on with an earlier session: every run opens one and is shown the chat from the start (P01S32C02 D10). */
  forgets?(): boolean;
  /** Can ask teammates and answer them during a run. Apart from `userQuestions`: a CLI may only reach the user. */
  readonly memberQuestions?: boolean;
  /** Picks the model and effort together, for a CLI whose models need more than the usual order (`usualModel`). */
  chooseModel?(request: ModelRequest): ModelChoice;
  detect(): Promise<AgentStatus>;
  run(req: RunRequest, onEvent: (e: AgentEvent) => void, signal: AbortSignal): Promise<RunOutcome>;
  /** Current subscription quota, read without a model call. */
  readLimits?(): Promise<AgentLimits | undefined>;
  /** Models the CEO can pin this agent to. */
  listModels?(): Promise<string[]>;
  /** The effort levels each model takes, when the CLI says so: model → levels, an empty list for a model that takes none. */
  modelEfforts?(): Record<string, string[]>;
  /** The CLI's own agents (personas) a permission can be mapped to. */
  listAgents?(): Promise<string[]>;
  /**
   * The CLI's own commands and skills for this folder, read without a model call. `autonomy`: the access they would
   * run with, for a CLI whose list depends on it.
   */
  listCommands?(cwd: string, autonomy: Autonomy): Promise<NativeCommand[]>;
  /** Compacts a native session and resolves once the CLI confirms it, or says it failed. */
  compact?(req: { sessionId: string; cwd: string; autonomy: Autonomy; model?: string; instructions?: string; systemPrompt?: string }, signal: AbortSignal): Promise<CompactOutcome>;
  /** Ends any process the adapter keeps between runs (the extension is going away). */
  dispose?(): void;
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
  /** Set when it is a timer the agent set for itself (P01S31): it runs until it has gone off for the last time. */
  timer?: TaskTimer;
}

/** A timer the agent set with its CLI's own tools (P01S31). */
export interface TaskTimer {
  /** One that goes off once (Claude's `ScheduleWakeup`, a sleep of Codex's), or a job on a schedule (`CronCreate`). */
  kind: 'wakeup' | 'cron';
  /**
   * Set by a member whose turn stays open for it (Codex, Gemini; D8), so it ends with the turn: whether the member has
   * nothing else to do until then, or still works. Claude's end the turn and wake it for another.
   */
  turn?: 'waits' | 'works';
  /** When it goes off next. Missing when that can't be told, as after the first run of a job with unequal gaps. */
  dueAt?: number;
  /** A job's schedule, whether it repeats, and how long after the scheduled minute the CLI runs it, if always the same. */
  cron?: string;
  recurring?: boolean;
  offset?: number;
  /** The session a job belongs to: resuming it brings the job back, unless the CLI no longer has it (`gone`). */
  session?: string;
  gone?: boolean;
}
/** One thing the CLI said about a sub-agent (P01S30). Fields it didn't give are left out. */
export type SubagentUpdate =
  | { type: 'start'; toolId?: string; parent?: string; agentType?: string; description?: string; prompt?: string; background?: boolean; startedAt?: number }
  | { type: 'progress'; activity?: string; tools?: number; tokens?: number }
  | { type: 'text'; text: string; uuid?: string }
  /** The report the sub-agent handed back with a tool, before the notice that it ended repeats it. */
  | { type: 'report'; text: string }
  | { type: 'tool'; toolId: string; name: string; detail?: string }
  | { type: 'tool_done'; toolId: string; ok: boolean }
  /**
   * `reportIds`: the sub-agent's own messages the report repeats; `reportTool`: the tool call that handed it back. Neither
   * is shown again as a step.
   */
  | { type: 'end'; status: BackgroundTask['status']; report?: string; reportIds?: string[]; reportTool?: string; tools?: number; tokens?: number };

/** A step a sub-agent took (P01S30): a tool, by its label, or text it wrote. Tool results aren't kept. */
export type SubagentStep =
  | { type: 'tool'; id: string; name: string; detail?: string; status: ToolPart['status'] }
  | { type: 'text'; text: string; uuid?: string };

/** A sub-agent a run started (Claude's Agent tool, P01S30), as the CLI reported it. */
export interface Subagent {
  /** The CLI's task id. */
  id: string;
  /** The Agent tool call that started it. */
  toolId?: string;
  /** The sub-agent that started this one, when nested. */
  parent?: string;
  /** Its kind, e.g. "Explore". */
  agentType?: string;
  description?: string;
  /** What it was asked, cut to its start. `promptCut`: characters left out. */
  prompt?: string;
  promptCut?: number;
  background?: boolean;
  status: BackgroundTask['status'];
  startedAt: number;
  endedAt?: number;
  /** What it is doing now, as the CLI words it. */
  activity?: string;
  tools?: number;
  tokens?: number;
  /** Its latest steps. `stepsCut`: earlier steps left out; `textCut`: characters of earlier text left out. */
  steps?: SubagentStep[];
  stepsCut?: number;
  textCut?: number;
  /** What it handed back at the end. */
  report?: string;
}
export interface TextPart {
  type: 'text';
  text: string;
}

/** A generated picture, where it was made. Only the path is kept: once the file is gone, nothing is shown. */
export interface ImagePart {
  type: 'image';
  path: string;
}

/** A timer the agent set woke it here (P01S31). */
export interface WakePart {
  type: 'wake';
  at: number;
}
export type Part = TextPart | ToolPart | ImagePart | WakePart;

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
  /** Who `blocked` waits for, as the chat addressed the user then; missing from before they picked a title (CEO). */
  who?: string;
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

export interface Job {
  later?: true;               // held for this chat to finish, not for user approval
  v: 1;
  id: string;                 // one job and one direct question per source message and destination
  rev: number;                // +1 on every write
  at: number;
  kind: 'work' | 'result' | 'settle' | 'ask';
  from: { chat: string; number: number; name: string; member: AgentId; message: string; reply: string; window: string; readonly?: true };
  to: { chat: string; number: number; name: string; member?: AgentId; named?: true; team?: true; session?: string };   // team: `member` leads it
  quote: string;              // his own words, whole
  task: string;               // the latest brief, up to 4,000 characters
  why?: string;               // how the member told which chat, when he gave no number
  of?: { message: string; who: AgentId; at: number; text: string };   // kind 'result': the work whose outcome is wanted
  readonly?: true;            // #2 may only read for this job
  once?: true;                // he said not to retry
  wake: 'go' | 'tell' | 'none';
  state: 'draft' | 'sent' | 'queued' | 'running' | 'returned' | 'judging' | 'taking' | 'ready' | 'closed';
  since: number;              // ms: when `state` last changed
  hold?: 'busy' | 'queue' | 'team' | 'user' | 'quota' | 'his' | 'restart';   // why the next step has not started
  until?: number;             // ms: when a quota hold ends; absent when unknown
  host?: string;              // the window that took it for #2
  quiet?: true;               // #2 has no tab: it runs in the background
  opened?: true;
  before?: AgentId;
  resumed?: true;
  targetReset?: number;      // Receiver's first reset in ms. Zero means unknown.
  sourceReset?: number;      // Keep the sender's deadline while probing the receiver.
  alarm?: { side: 'from' | 'to'; due: number; toDue?: number; probe?: true; both?: true };
  probing?: 'from' | 'to';
  waiting?: { cards: string[]; peer?: number };   // Public question IDs only, never their contents.
  // Preserve dispatch decisions across watcher refreshes, even before the next turn starts.
  fallback?: 'old' | 'mute' | 'busyyou';
  lostAt?: number;
  notices?: number;
  unsent?: number;
  nudge?: true;
  by?: 'from' | 'to';
  handler?: AgentId;
  turns: { to?: JobTurnNote; from?: JobTurnNote };   // what runs for it right now, one per side
  report?: { status: JobStatus; text: string; files: string[]; at: number };
  fails: { side: 'from' | 'to'; who: AgentId; why: JobWhy; text?: string; files: string[]; at: number; idle?: true }[];
  count: { runs: number; proposals: number; replies: number; questions: number; nudges: number; judges: number; probes: number };
  own?: { task: string; first?: true; state: 'waiting' | 'running' | 'done' | 'failed'; runs: number; unsent?: number; text?: string; files?: string[] };   // #1's share once settled
  ask?: { id: string; text: string; at: number; tries: number; answer?: string; delivered?: true; fallback?: true };   // beside `state`: #2 works on meanwhile
  settled?: 'agreed' | 'theirs' | 'ours';
  finalTask?: string;     // Retry instructions must not replace the agreed scope on the card.
  proposalReply?: string; // Keep the peer's rationale after its delivery replaces the proposal.
  stop?: { by: 'card' | 'there' | 'tab' | 'here'; at: number; tries: number };
  said?: { who: AgentId; session: string; upto: string };   // how far this member, in this session, has read what he said since
  notes?: { id: string; text: string; at: number; same?: true }[];
  answer?: { card: string; reply: QuestionReply; at: number; taken?: true };
  last?: { jobs: string[]; state: 'running' | 'done' | 'failed'; runs: number };   // only on the first job of a sentence
  end?: 'done' | 'failed' | 'stopped' | 'withdrawn' | 'taken' | 'declined';
  ended?: number;
}
export interface JobTurnNote { role: JobRole; who: AgentId; message: string; at: number; window: string; stopSeen?: number; swap?: number }
export type JobRole = 'do' | 'on' | 'talk' | 'nudge' | 'his' | 'judge' | 'weigh' | 'answer' | 'read' | 'take' | 'mine' | 'last';
export type JobStatus = 'done' | 'blocked' | 'question' | 'agree' | 'counter' | 'answer' | 'same' | 'swap';
export type JobWhy = 'exit' | 'timeout' | 'quota' | 'blocked' | 'silent' | 'unsaved' | 'gone' | 'mute' | 'his' | 'other';

export type JobSight =
  | 'draft'
  | 'sent'
  | 'queued'
  | 'behind'
  | 'team'
  | 'yourturn'
  | 'started'
  | 'quiet'
  | 'opened'
  | 'again'
  | 'resumed'
  | 'switched'
  | 'asks'
  | 'asking'
  | 'needsyou'
  | 'done'
  | 'unsaved'
  | 'silent'
  | 'blocked'
  | 'failed'
  | 'taking'
  | 'tookdone'
  | 'gaveup'
  | 'quota'
  | 'yours'
  | 'proposed'
  | 'agreed'
  | 'counter'
  | 'settled'
  | 'bothdone'
  | 'halfdone'
  | 'stopping'
  | 'nostop'
  | 'stopped'
  | 'stoppedthere'
  | 'withdrawn'
  | 'unwatched'
  | 'declined'
  | 'old' | 'mute' | 'busyyou'
  | 'notsaved'
  | 'absent'
  | 'paused';

/** For a newly created destination, fresh identifies the original user request across all its wakes. */
export interface JobCard { id: string; fresh?: string; number: number; name: string; kind: Job['kind']; task: string; why?: string; view: JobView }
export interface JobMark { id: string; number: number; name: string; what: 'job' | 'proposal' | 'final' | 'again' | 'answer'; kind: Job['kind']; task: string; view?: JobView }
export interface JobView {
  later?: true;
  state: JobSight;          // one of the codes in the two tables below
  who?: AgentId;            // the #2 member, only once it has started or he named them
  team?: true;              // #2 works as a team, and `who` leads it
  before?: AgentId;         // who had it until the quota ran out
  here?: AgentId;           // the #1 member; absent when #1 may not do it
  settled?: Job['settled']; // whose order was taken
  both?: true;              // quota: neither side has any
  side?: 'here';            // the run being stopped or the delivered result belongs to #1
  stage?: 'queued' | 'half' | 'done' | 'here';   // paused: where it had got to
  at?: number; until?: number;            // `at` of a closed job: when it closed
  run?: number; limit?: number;           // 2 of 3; for "gave up", how many really ran
  text?: string;                          // the outcome, a counter-proposal, a reason
  fails?: { who: AgentId; here?: true; why: JobWhy; text?: string; idle?: true }[];   // `idle`: out of quota before doing anything, so no attempt
  of?: string;               // original work bound at receipt, even without a task
  unwatched?: true;          // receiver only: the sender no longer wants a report
  ask?: { text: string; answer?: string };
  peer?: number;                          // another chat open in the window that runs it
  remote?: true;                          // it runs in another window, which can still be reached
  actions: ('send' | 'decline' | 'withdraw' | 'stop' | 'unwatch' | 'open')[];
}

export interface ChatMessage {
  jobs?: JobCard[];
  job?: JobMark;
  /** His words that went into a job already under way instead of starting one (P01S34C05): `who` of #`number` has it, when this chat hasn't. */
  joined?: { number: number; who?: AgentId };
  jobRun?: { id: string; role: JobRole };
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
  /** The next message the CEO may choose to send; it stays separate from the agent's visible reply. */
  suggestion?: string;
  /** The run was asked for a suggestion (P01S27 D4): a turn that wasn't keeps none it writes anyway. */
  predict?: boolean;
  /** The run was asked to name the chat's work, in this round of the chat (P01S34 D3): only then is a name taken. */
  naming?: number;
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
  reconnectNotice?: string;
  usage?: Usage;
  error?: string;
  /** The run failed because the agent's subscription quota is spent. */
  outOfQuota?: boolean;
  /** Run by an agent the CEO picked (the reviewer, or one hand-picked for its role, P01S08): a retry stays with them and nobody takes over. */
  picked?: boolean;
  /** A side question's answer (P01S04): read-only, in a CLI session of its own that is neither resumed nor kept. */
  side?: boolean;
  /** A colleague was addressed in a read-only side answer. No handoff was made. */
  sideMention?: boolean;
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
  /** Cards end the preceding stretch. The next one follows the last visible message and any earlier exchanges. */
  questionCuts?: { at: number; after: string; order: number; steers: number; card?: string }[];
  /** Stopped because the window went away (a crash, a reload) while it ran, not by the CEO (P01S13). */
  interrupted?: boolean;
  /** When the CEO asked to stop this run, until it has ended (P01S25C03). */
  stopping?: number;
  /** What that stop is waiting for, when the CLI's adapter knows. */
  stopNotice?: string;
  /** Tasks this run left running in the background, and how each ended (P01S14). */
  background?: BackgroundTask[];
  /** Sub-agents this run started, and what each did (P01S30). */
  subagents?: Subagent[];
  /**
   * The agent's turn has ended while its process goes on, waiting for background tasks to wake it with how they ended
   * (P01S14).
   */
  turnEnded?: boolean;
  /** Members whose CLI may do this work once it has been checked again, which is offered here with what it costs (P01S32C02 D7, D11). */
  recheck?: { agent: AgentId; calls: number }[];
  /** A CLI command the CEO ran directly, e.g. "/compact": no review, rerun or relay. */
  command?: string;
  /** The CEO stopped this turn only (P01S14C02): its background tasks go on and wake it to report here. */
  turnStopped?: boolean;
  createdAt: number;
  endedAt?: number;
}

/**
 * A message sent ahead to a busy member, bound to the run rather than the ordinary queue.
 * The composer groups unread copies by message ID (P01S04 D12).
 */
export interface Followup {
  /** The message sent: copies for several busy members share it, and are taken back together. */
  id: string;
  text: string;
  /** Who reads it. None while the router is still choosing whom the message is for. */
  agent?: AgentId;
  /**
   * The members it went to, when several (P01S25C04): each is told of the others. Settled as it was sent, whoever leaves
   * or joins the chat since; only one who turns out not to read it is taken off.
   */
  to?: AgentId[];
  /** The run this copy targets. */
  work?: string;
  /** The CEO's message already in the chat (a free member answered it aside, or another recipient read it first). */
  posted?: string;
  /** When it was sent: copies, and one the router took a while to place, are read in this order. */
  createdAt: number;
  /** Who won't read it after all: said under the message once someone has, since until then it can go back (P01S25C03). */
  notes?: string[];
  /** On its way into the member's turn in progress, to be read after the current step (P01S04C03). */
  steering?: boolean;
  /**
   * Written to the CLI, which may be reading it: it can't be taken back. Without this it still waits in Harness, behind
   * an earlier one or for the turn to begin (P01S25C03).
   */
  sent?: boolean;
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
  /** Confirmed directions shown across a gap in the transcript, until `seen` catches up. */
  seenSteers?: number[];
  /** The agents' names this session last heard of (`rosterKey`); a rename is announced on its next turn. */
  names?: string;
  /** The other members, as last told (`rosterKey` in `prompts/assemble.ts`). */
  teammates?: string;
  /** Digest of the last open-chat list accepted by this session. */
  chats?: string;
  /**
   * The version of the standing rules this session heard (`rulesVersion`). Absent in sessions from before P01S27C03:
   * they hear all the rules once.
   */
  rules?: string;
  /** After this session's latest run; a new session starts without one. */
  context?: ContextUsage;
}

export function waitingForUser(conv: Pick<Conversation, 'messages'>): boolean {
  return conv.messages.some((m) => m.status === 'streaming' && m.questions?.some((c) => !c.member && c.status === 'waiting'));
}

export interface Conversation {
  prefs?: Prefs;
  pinned?: boolean;
  archived?: boolean;
  id: string;
  /** From the first message, set by the orchestrator. */
  title: string;
  /** The name the user gave the chat's tab (P01S01C04): shown instead of `title`. Older chats don't have one. */
  name?: string;
  /**
   * What the members call this chat's work (P01S34 D3), the round it was named in, and whether the early correction was
   * used. Kept inside the chat: only the window holding it writes it, and 1.1.0 preserves it when it saves.
   */
  work?: { name: string; round: number; revised?: true };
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
  /** Efforts the CEO pinned: every run of that agent uses it instead of the tier's effort. */
  efforts?: Partial<Record<AgentId, Effort>>;
  /**
   * The agents this chat works with (known ids, each once); everyone usable when absent. Empty only when every member
   * picked here was removed from the settings: the chat then waits for a new pick rather than turning to everyone.
   */
  agents?: AgentId[];
  /** Who reviews when the CEO presses Review on the desktop: an agent of this chat; automatic when absent. */
  reviewer?: AgentId;
  /** Agents the CEO hand-picked for roles in this chat (P01S08); a role left out stays automatic. */
  roles?: Partial<Record<Role, AgentId>>;
}

/**
 * The access the composer's picker shows, which a member's own command runs with (P01S16C02 D0): the brainstorm
 * setting in brainstorm mode, the chat's access otherwise.
 */
export function shownAutonomy(prefs: Pick<Prefs, 'mode' | 'autonomy'>, discussion: Autonomy | undefined): Autonomy {
  return prefs.mode === 'brainstorm' ? (discussion ?? 'readonly') : prefs.autonomy;
}

/** What a member's own CLI was seen to do when Harness checked it (P01S32C02 D7), for its card. */
export interface CliAccessView {
  /** Why the last check no longer holds: no work until the next one. */
  stale?: string;
  access?: Record<Autonomy, { verdict: 'passed' | 'failed' | 'unverified' | 'skipped'; why?: string }>;
  /** Why no access works although one passed: the CLI couldn't be stopped. */
  stop?: string;
  /** It goes on with its session; otherwise every turn is told the chat anew. */
  resumes?: boolean;
  /** How many turns a check gives the CLI at most; none when there is nothing to check. */
  calls?: number;
  checking?: boolean;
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
  /** The effort levels a model takes, when its CLI says so: the effort slider only offers those. */
  efforts?: Record<string, string[]>;
  /** A member whose CLI has agents of its own: the one each permission runs as (none: the CLI's default). */
  cliAgents?: Partial<Record<Autonomy, string>>;
  /** The CLI lists its own commands and skills: `@member /` opens them (P01S16C01). */
  commands?: boolean;
  /** A member the user added: whether it takes work nobody named it for, as things stand now (P01S32C01). */
  autoPick?: boolean;
  /** Why it can't work with an access, by that access; an access left out is fine (P01S32C02 D9). */
  barred?: Partial<Record<Autonomy, string>>;
  /** A member on a CLI descriptor: what its check found. */
  cliAccess?: CliAccessView;
}

export interface TelegramView {
  /** `pairing`: connected, waiting for the CEO's /start; `elsewhere`: another VS Code window serves the bot. */
  state: 'off' | 'pairing' | 'on' | 'elsewhere';
  bot?: string;
  window?: string;
}

/** A stretch of a draft's text shown as one thing (P01S36). Kept beside the text, which reads the same without it. */
export interface DraftChip {
  from: number;
  to: number;
  kind: string;
  key: string;
  label: string;
}

export interface ComposerDraft {
  text: string;
  attachments: string[];
  chips?: DraftChip[];
}

/** A message waiting for its chat to be free. Those sent ahead never wait here (P01S04 D6). */
export interface QueuedView {
  job?: { id: string; number: number; name: string; direct?: true };
  /** Display only. Ordinary messages are still routed when the queue drains. */
  recipients?: AgentId[] | 'all';
  handoff?: boolean;
  /** Given when it was queued: the view acts on this message even if the queue moved meanwhile. */
  id: string;
  text: string;
}

export interface ViewState {
  jobs?: Record<string, JobView>;
  /**
   * Another window works here on a job (P01S34C05), and can be reached: its questions are answered and it is stopped from
   * here too, though the rest stays closed. `peer`: another chat open in that window, to tell it by.
   */
  away?: { peer?: number };
  historyBlock?: 'busy' | 'conflict' | 'broken' | 'removed';
  historyProblem?: boolean;
  externalHistory?: boolean;
  conversation: Conversation;
  /** `name` and `blank`: see the store's index (P01S01C04). */
  saveStatus?: 'failed' | 'retrying' | 'retryFailed';
  historyProject?: string;
  historyRunning?: string[];
  historyUnsaved?: string[];
  historyFocus?: import('./historySearch').SearchFocus;
  moreHistory?: boolean;
  morePinned?: boolean;
  moreArchived?: boolean;
  /** This chat's number in the project's shared history (P01S34 D1). */
  number?: number;
  /** The numbers can't be read, so new chats get none for now. */
  numbersBroken?: boolean;
  history: { id: string; blocked?: 'busy' | 'conflict' | 'broken' | 'removed'; title: string; work?: string; number?: number; pinned?: boolean; archived?: boolean; updatedAt: number; name?: string; blank?: true; unsaved?: boolean; running?: boolean }[];
  /** The members this computer has, or had: a built-in one never found here is left out (P01S32C01). */
  agents: AgentView[];
  /** The first look for the CLIs isn't over: whether there is a team can't be told yet. */
  checking?: boolean;
  running: boolean;
  /** Stop was pressed for everything, and something hasn't ended yet (P01S25C03). */
  stopping?: boolean;
  /** Messages the CEO sent while the team was busy, in the order they will run. */
  queue: QueuedView[];
  prefs: Prefs;
  workspace?: string;
  /** False in VS Code's Restricted Mode: agents must not run until the folder is trusted. */
  trusted: boolean;
  /** UI language, resolved by the host. */
  locale: Locale;
  telegram: TelegramView;
  /** Permissions for brainstorms and their discussion (the `harness.brainstorm.autonomy` setting). */
  discussionAutonomy?: Autonomy;
  /** What Enter does in every chat (the `harness.sendMode` setting). */
  sendMode?: SendMode;
  /** The CEO's names, colors and pictures for the agents (pictures as URIs the webview can load). */
  looks?: Looks;
  /** This panel came back after a reload, but its chat no longer exists: the draft in it was written for that chat. */
  chatMissing?: boolean;
  incomingDraft?: ComposerDraft;
  /** Text taken back from the chat (P01S04 D7 b) for the input, oldest first; the view says which ones it took. */
  returned?: { id: string; text: string }[];
  /** The user's own members, so the view knows the same roster as the host. */
  extraMembers?: ExtraMember[];
}

/** A chat worth keeping: it has messages, or the user named it (P01S01C04). Any other is just a blank new chat. */
export function keptChat(conv: Pick<Conversation, 'name' | 'messages'>): boolean {
  return conv.messages.length > 0 || !!conv.name;
}

/** The chat's name on screen: the user's own, else what members call its work, else its first message, else `untitled`. */
export function chatName(conv: Pick<Conversation, 'name' | 'work' | 'title' | 'messages'>, untitled: string): string {
  return conv.name || conv.work?.name || (conv.messages.length ? conv.title : untitled);
}

/** The same name for a row of the history list. */
export function rowName(row: Pick<ViewState['history'][number], 'name' | 'work' | 'title'>, untitled: string): string {
  return row.name || row.work || row.title || untitled;
}

/** What a team tab's title says about its chat (P01S01C03 D11). */
export type TabStatus = 'running' | 'waiting' | 'done' | 'stopped' | 'error' | 'interrupted';

/**
 * A team tab's status: running, or how the work since the CEO's last request ended as a whole. Stopped if any of it
 * was stopped, failed if any failed, waiting for the CEO when the lead's last report asks to go on or is blocked,
 * else done. An answer done over (a rerun by the same member, or a colleague taking over when its quota ran out)
 * no longer counts. A chat no one has answered yet has none.
 */
export function tabStatus(conv: Pick<Conversation, 'messages'>, running: boolean): TabStatus | undefined {
  if (running && waitingForUser(conv)) return 'waiting';
  if (running) return 'running';
  const msgs = conv.messages;
  let from = msgs.length;
  // A steer is appended after the answer it changes. Walk back to that work, past any intervening side questions.
  let sideQuestions: Set<string> | undefined;
  while (from > 0) {
    const m = msgs[from - 1];
    if (m.role === 'user') {
      if (m.steered?.length) sideQuestions ??= new Set();
      else if (!sideQuestions?.has(m.id)) break;
    } else if (m.side && m.replyTo) sideQuestions?.add(m.replyTo);
    from--;
  }
  const answers = msgs.slice(from).filter((m) => m.role === 'agent');
  const last = answers[answers.length - 1];
  if (!last) return undefined;
  const current = answers.filter((m, i) => !answers.slice(i + 1).some((n) => n.replyTo === m.replyTo && (n.agent === m.agent || m.outOfQuota)));
  // Cut off only by a crash or a reload (P01S13): interrupted, not stopped by the CEO.
  const stopped = current.filter((m) => m.status === 'stopped');
  if (stopped.length) return stopped.every((m) => m.interrupted) ? 'interrupted' : 'stopped';
  if (current.some((m) => m.status === 'error')) return 'error';
  if (last.kind === 'report' && last.teamStatus && last.teamStatus.status !== 'done') return 'waiting';
  return last.status === 'done' ? 'done' : undefined;
}

export function messageText(m: ChatMessage): string {
  const text = m.parts
    .filter((p): p is TextPart => p.type === 'text')
    .map((p) => p.text)
    .join('\n\n')
    .trim();
  // A colleague may read an in-progress reply as context before the trailer has been extracted. A lead's stands before
  // its blocks.
  return m.role === 'agent' && m.status === 'streaming' ? hidePartialSuggestion(isLead(m) ? stripPlanBlock(text) : text) : text;
}
