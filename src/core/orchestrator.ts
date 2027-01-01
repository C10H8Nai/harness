import { acceptsQuestions, interruptQuestions, questionCuts, Questions } from './questions';
import { randomUUID } from 'node:crypto';
import { formatReset, t } from '../i18n';
import { addressed, agentName, mentionLabel, mentionTarget, nameProblem, rosterKey, rosterLine, userName } from './appearance';
import { handoffMentions, parseMentions, type Addressees } from './mentions';
import { messageRows } from './messageOrder';
import { parsePlan, parseStatus } from './plan';
import { isBuiltIn, manualMembers } from './roster';
import { prompts } from './prompts';
import { chatNotice, rosterNotice, rulesVersion, standingRules, teamKey, turnText, type StandingInput } from './prompts/assemble';
import type { Teammate } from './prompts/en';
import { runLocalQuestion } from './localQuestions';
import { assignee, handTools, type JobRoleHere } from './jobs';
import { nearLimit, type JobMark } from './types';
import type { ChatRead, ChatPeer } from './chatRecord';
import { MemberQuestions, type Across } from './memberQuestions';
import type { Logger } from './proc';
import { truncate } from './proc';
import { exhaustedUntil, quotaError, spentUntil } from './quota';
import { ROLE_OF_MODE, accessBlocked, pickedFor, roleAccess, roleBlocked } from './roles';
import { finishSuggestion, isLead, PREDICT_TRIGGER, splitSuggestion, stripPlanBlock, withoutSuggestions } from './suggestion';
import { chatRound, namingAsk, takeWorkName, type NamingAsk } from './workName';
import { type Router, bumpTier, effectiveUsage, heuristicAssessment, quotaPenalty, shiftTier, type RouteContext } from './router';
import {
  AGENT_IDS,
  TIERS,
  messageText,
  type AgentAdapter,
  type AgentEvent,
  type AgentId,
  type AgentLimits,
  type Autonomy,
  type Barred,
  type AgentSession,
  type BackgroundTask,
  type ChatMessage,
  type ContextUsage,
  type Conversation,
  type Domain,
  type Exhaustion,
  type Followup,
  type SteerResult,
  type MessageKind,
  type NativeCommand,
  type Part,
  type PlanTask,
  type Subagent,
  type Prefs,
  type Profile,
  type Role,
  type RouteInfo,
  type RunInbox,
  type RunOutcome,
  type RunRequest,
  type TurnParts,
  type Tier,
  type ToolPart,
  type StopWork,
  type TurnStop,
  sameStopWork,
  shownAutonomy,
  outlivesTurn,
  stopWork,
} from './types';

export interface JobTurn {
  job: string; role: JobRoleHere; text: string; to?: AgentId; who: AgentId; prefs: Prefs;
  replyTo?: string; mark?: JobMark; message: string;
  once?: boolean;
  userText?: string;
  ordered?: boolean;
  afterQuestion?: boolean;
  retrySend?: boolean;
  decide?: (args: unknown) => Promise<object>;
  reportedBy?: () => string | undefined;
  report?: (args: unknown, message: string) => Promise<object>;
}
export interface OrchestratorDeps {
  scheduled?: {
    list(c: Conversation): Promise<{ id: string; from: { reply: string; message: string }; to: { number: number }; task: string }[]>;
    release(owner: ChatMessage, id: string, args: unknown): Promise<object>;
  };
  jobs?: (owner: ChatMessage, source: ChatMessage, args: unknown, readonly: boolean, sentAt?: number) => Promise<object>;
  adapters: Record<AgentId, AgentAdapter>;
  router: Router;
  log: Logger;
  cwd: () => string;
  /** Installed and enabled agents. */
  available: () => AgentId[];
  version?: (agent: AgentId) => string | undefined;
  chats?: {
    list(id: string): Promise<ChatPeer[] | undefined>;
    read(id: string, number: number): Promise<ChatRead>;
    number(id: string): number | undefined;
  };
  /** Agents usable elsewhere that this chat leaves out (its members): told apart from unavailable ones. */
  excluded?: () => AgentId[];
  limits: () => Partial<Record<AgentId, AgentLimits>>;
  onLimits: (agent: AgentId, limits: AgentLimits) => void;
  /** A run hit the agent's quota (or, with `null`, a run succeeded after that). */
  onExhausted: (agent: AgentId, exhaustion: Exhaustion | null) => void;
  /** An agent finished a run started at `startedAt` (its quota has moved). */
  onRunEnd: (agent: AgentId, startedAt: number) => void;
  /** Conversation changed (stream tick, new message…). */
  onChange: () => void;
  /** A run finished: persist. */
  onSettled: (conv: Conversation) => void;
  /**
   * A message started running (its bubble is in the conversation already): persist now, so a window reload before
   * the first token, during routing or mid-relay doesn't lose it or the replies before it.
   */
  onRunStart?: () => void;
  /** Runs in progress wrote something: persist, at most every few seconds, so a crash loses little (P01S13). */
  onJobQuestion?: () => void;
  onCheckpoint?: (conv: Conversation) => void;
  /** Autopilot: how many plan → tasks → check iterations one team run may take. */
  maxIterations: () => number;
  /** The CEO queued a message: autopilot yields to it at the next iteration boundary. */
  hasQueued: () => boolean;
  enqueueHandoff?: (label: string, recipient: AgentId, run: (current: Prefs) => Promise<void>) => void;
  /** Private Telegram chats keep their original mention rules. */
  fromPhone?: () => boolean;
  currentPrefs?: () => Prefs;
  /** How many rounds in a row agents may hand the turn to each other by @mention (0 — never). */
  maxHandoffs: () => number;
  /** Permissions for brainstorms, discussion rounds and their synthesis (the panel's setting is for other work). */
  discussionAutonomy?: () => Autonomy;
  /**
   * Messages sent ahead went back unread (P01S04 D7 b): taken back, Stop, another chat loaded, one left over in a chat
   * just loaded, a member out of quota. `conv` now holds their text for the input (`returned`): persist it.
   */
  onReturned?: (conv: Conversation) => void;
}

interface DispatchOpts {
  source?: ChatMessage;
  relayed?: boolean;
  route: RouteInfo;
  task: string;
  kind: MessageKind;
  /** Highest message index the agent may be shown as chat context. */
  contextUntil: number;
  /** After the run the agent counts as having seen up to here. */
  seenAfter: number;
  /** Messages quoted in `task` already — don't repeat them as context. */
  excludeIds?: string[];
  replyTo?: string;
  round?: string;
  ephemeral?: boolean;
  /** Reuse a placeholder (e.g. the "routing…" bubble). */
  message?: ChatMessage;
  subtitle?: string;
  taskId?: string;
  goal?: string;
  iteration?: number;
  /** Kept on the message so the run can be repeated (plan tasks, the lead's report). */
  prompt?: string;
  /** If the agent runs out of quota, a colleague (not one of `exclude`) takes the run over. */
  failover?: { prefs: Prefs; exclude?: AgentId[] };
  /** Run by an agent the CEO picked (the reviewer, or one hand-picked for its role, P01S08): kept so a retry stays with them. */
  picked?: boolean;
  /**
   * A side question (P01S04): a CLI session of its own, neither resumed nor kept, so it can't clash with the agent's
   * session in this chat. It is shown the chat so far, the agent's own replies included.
   */
  side?: boolean;
  /** A side question's own session to go on with: the follow-up to a side answer (P01S04 D6). Still not kept. */
  resume?: AgentSession;
  /** Reads what was sent ahead during the agent's previous run (P01S04 D6). */
  readAhead?: boolean;
  /** A CLI command sent as typed, without chat context (P01S16C01). */
  native?: { name: string; args: string };
  answering?: boolean;
  /**
   * Nothing known follows this turn, so it asks for a suggested next message (P01S27 D4). Said by the caller: the same
   * kind of turn can be the last or have more to come (a follow-up during a plan or after a summary).
   */
  predict?: boolean;
  /** Whom the user sent the message to: several reply in parallel, and each is told who they are. */
  parallel?: AgentId[];
  /** Messages the user sent while the member was still on its previous run (P01S04 D6). */
  followup?: boolean;
}

/** Kinds of work that change the project: whoever takes over checks what the first agent already did. */
const WORK_KINDS = new Set<MessageKind | undefined>(['answer', 'task', 'fix']);

const CONTEXT_CHAR_BUDGET = 24_000;
/** How often a chat with runs in progress is saved at most (P01S13): a crash loses no more than this. */
const CHECKPOINT_MS = 3000;
const PER_MESSAGE_CHARS = 4_000;
/** Most files listed as changed by one message. */
const PER_MESSAGE_FILES = 12;

/** How a tool still running ends with its run: stopped with a stopped run, not failed (P01S14C02). */
function toolEnd(run: ChatMessage['status']): ToolPart['status'] {
  return run === 'done' ? 'ok' : run === 'stopped' ? 'stopped' : 'error';
}

/**
 * Folds what the CLI said about a background task into the run's list (P01S14): its first word adds the task; a time
 * the CLI gave replaces the one first seen; an end, once reported, stays (a late start or a repeated notice changes
 * nothing).
 */
export function mergeBackground(msg: ChatMessage, ev: Extract<AgentEvent, { kind: 'background' }>, now = Date.now()): void {
  const list = (msg.background ??= []);
  let task = list.find((x) => x.id === ev.id);
  if (!task) {
    task = { id: ev.id, startedAt: ev.startedAt ?? now, status: 'running' };
    list.push(task);
  }
  if (ev.description && !task.description) task.description = ev.description;
  if (ev.toolId && !task.toolId) task.toolId = ev.toolId;
  if (ev.startedAt) task.startedAt = ev.startedAt;
  if (ev.timer && task.status === 'running') {
    // Set again, a wakeup takes the place of the one before it: a check every 20 minutes stays one line (P01S31 D2).
    if (ev.timer.kind === 'wakeup' && !task.timer) msg.background = list.filter((x) => x === task || x.timer?.kind !== 'wakeup' || x.status === 'running');
    task.timer = { ...ev.timer };
  }
  if (ev.status && task.status === 'running') task.status = ev.status;
}

/** How much of a sub-agent a reply keeps (P01S30 D6): the start of its prompt, its latest steps and text. */
export const SUBAGENT_PROMPT_CHARS = 4000;
export const SUBAGENT_STEPS = 200;
export const SUBAGENT_TEXT_CHARS = 20000;

/**
 * Folds what the CLI said about a sub-agent into the run's list (P01S30): its first word adds it; an end, once
 * reported, stays; the report the notification brings replaces the text it repeats.
 */
export function mergeSubagent(msg: ChatMessage, ev: Extract<AgentEvent, { kind: 'subagent' }>, now = Date.now()): void {
  const list = (msg.subagents ??= []);
  let sub = list.find((x) => x.id === ev.id);
  if (!sub) {
    sub = { id: ev.id, status: 'running', startedAt: now };
    list.push(sub);
  }
  const u = ev.update;
  switch (u.type) {
    case 'start':
      if (u.toolId) sub.toolId ??= u.toolId;
      if (u.parent) sub.parent ??= u.parent;
      if (u.agentType) sub.agentType ??= u.agentType;
      if (u.description) sub.description ??= u.description;
      if (u.prompt && sub.prompt === undefined) {
        sub.prompt = u.prompt.slice(0, SUBAGENT_PROMPT_CHARS);
        if (u.prompt.length > SUBAGENT_PROMPT_CHARS) sub.promptCut = u.prompt.length - SUBAGENT_PROMPT_CHARS;
      }
      if (u.background) sub.background = true;
      if (u.startedAt) sub.startedAt = u.startedAt;
      break;
    case 'progress':
      if (u.activity) sub.activity = u.activity;
      counts(sub, u);
      break;
    case 'text':
      (sub.steps ??= []).push({ type: 'text', text: u.text, ...(u.uuid && { uuid: u.uuid }) });
      capSubagent(sub);
      break;
    case 'report':
      if (u.text) sub.report = u.text;
      break;
    case 'tool':
      if (!sub.steps?.some((x) => x.type === 'tool' && x.id === u.toolId)) {
        (sub.steps ??= []).push({ type: 'tool', id: u.toolId, name: u.name, ...(u.detail && { detail: u.detail }), status: 'running' });
        capSubagent(sub);
      }
      break;
    case 'tool_done': {
      const step = sub.steps?.find((x) => x.type === 'tool' && x.id === u.toolId);
      if (step?.type === 'tool' && step.status === 'running') step.status = u.ok ? 'ok' : 'error';
      break;
    }
    case 'end':
      if (sub.status === 'running') {
        sub.status = u.status;
        sub.endedAt = now;
        delete sub.activity;
        for (const x of sub.steps ?? []) if (x.type === 'tool' && x.status === 'running') x.status = u.status === 'completed' ? 'ok' : u.status === 'failed' ? 'error' : 'stopped';
      }
      counts(sub, u);
      if (u.report) sub.report = u.report;
      // The report came first as the sub-agent's own text, or as the tool call that handed it back: shown once, as the
      // report. What is left is held to the bounds now that no step is still to turn out to be the report.
      if (u.report && sub.steps) {
        sub.steps = sub.steps.filter((x) => !(x.type === 'text' ? x.uuid && u.reportIds?.includes(x.uuid) : x.id === u.reportTool));
      }
      if (sub.steps) capSubagent(sub, true);
      break;
  }
}

function counts(sub: Subagent, u: { tools?: number; tokens?: number }): void {
  if (u.tools !== undefined) sub.tools = u.tools;
  if (u.tokens !== undefined) sub.tokens = u.tokens;
}

/**
 * Keeps a sub-agent's latest steps and text within bounds (P01S30 D6), counting what was left out. Until it ends, its
 * last message may be the report the notice repeats, which is no step: that message doesn't count yet, so a report
 * can't push out the steps before it.
 */
function capSubagent(sub: Subagent, ended = false): void {
  const steps = sub.steps!;
  let held = 0;
  const last = steps.at(-1);
  if (!ended && last?.type === 'text') {
    held = 1;
    while (held < steps.length) {
      const x = steps[steps.length - 1 - held];
      if (x.type !== 'text' || !last.uuid || x.uuid !== last.uuid) break;
      held++;
    }
  }
  const counted = steps.length - held;
  if (counted > SUBAGENT_STEPS) {
    sub.stepsCut = (sub.stepsCut ?? 0) + steps.splice(0, counted - SUBAGENT_STEPS).length;
  }
  let over = steps.slice(0, steps.length - held).reduce((n, x) => n + (x.type === 'text' ? x.text.length : 0), 0) - SUBAGENT_TEXT_CHARS;
  for (let i = 0; over > 0 && i < steps.length - held; ) {
    const x = steps[i];
    if (x.type !== 'text') {
      i++;
      continue;
    }
    const cut = Math.min(over, x.text.length);
    sub.textCut = (sub.textCut ?? 0) + cut;
    over -= cut;
    if (cut === x.text.length) steps.splice(i, 1);
    else x.text = x.text.slice(cut);
  }
}

/**
 * A member's new batch of sub-agents began in `msg` (P01S30 D6): its earlier batches keep their list and reports only.
 * Only the latest batch can be opened, and the rest would be sent to the view on every update.
 */
export function pruneSubagents(conv: Conversation, msg: ChatMessage): void {
  for (const m of conv.messages) {
    if (m === msg || m.agent !== msg.agent || !m.subagents) continue;
    for (const x of m.subagents) {
      delete x.prompt;
      delete x.promptCut;
      delete x.steps;
      delete x.stepsCut;
      delete x.textCut;
    }
  }
}

/** Replies whose @mentions hand the turn to a colleague. Brainstorms discuss in parallel; team runs follow the lead's plan. */
const HANDOFF_KINDS = new Set<MessageKind | undefined>(['answer', 'review', 'fix']);

/** Whether `word` already calls someone (a built-in @name, a name the CEO gave, a member's): a new member can't take it. */
export function mentionTaken(word: string, id?: AgentId): boolean {
  // Also the words that stand for the user (their title, their name, CEO): `nameProblem` holds those for them.
  return mentionTarget(word) !== undefined || (id !== undefined && !!nameProblem(id, word));
}

/**
 * The context figure a session keeps after a run (P01S12): the run's own, else the session's last one when the run told
 * nothing (it failed before its first request). A new session never takes the old one's.
 */
export function sessionContext(before: AgentSession | undefined, outcome: RunOutcome): ContextUsage | undefined {
  return outcome.context ?? (before?.id === outcome.sessionId ? before?.context : undefined);
}

export function newConversation(): Conversation {
  const now = Date.now();
  return { id: randomUUID(), title: t().newChat, createdAt: now, updatedAt: now, messages: [], sessions: {} };
}

export class Orchestrator {
  conversation: Conversation = newConversation();
  private controllers = new Map<AbortController, string | undefined>();
  /** Side questions being answered (P01S04), by agent: a handoff to one of them waits for the answer. */
  private sideRuns = new Map<AgentId, Promise<ChatMessage>>();
  /** Runs whose follow-ups were being read when Stop came (P01S04 D6): what would follow them doesn't start. */
  private halted = new WeakSet<ChatMessage>();
  /** Runs stopped on their own, or whose follow-ups were being read then (P01S25): only what they would start is dropped. */
  private dropped = new WeakSet<ChatMessage>();
  /** Copies being written into a run as it was stopped on its own (P01S25 D4): `steer` settles them once the CLI has said how it went. */
  private recalled = new WeakSet<Followup>();
  /** The answer an agent gave right after a run to what was sent ahead meanwhile (P01S04 D6), for the handoffs. */
  private readReplies = new WeakMap<ChatMessage, ChatMessage>();
  /** When the latest message sent ahead was sent. */
  private lastSent = 0;
  /** Runs in progress that can take a message mid-turn (P01S04C03), by their message. */
  private inboxes = new Map<string, RunInbox>();
  /**
   * When chats were last saved mid-run, the save waiting for the rest of that interval, and the chats it saves (P01S13):
   * one opened while another's save waits is saved with it.
   */
  private checkpointAt = 0;
  private checkpointTimer?: ReturnType<typeof setTimeout>;
  private unsaved = new Set<Conversation>();
  /** The tab was closed (P01S01C03): nothing new starts until the run in progress has ended. */
  private halting = false;

  // A short text answer (including an @mention) may be echoed verbatim by a local model.
  private readonly localReplies = new WeakSet<ChatMessage>();
  private readonly cut = questionCuts(() => this.conversation.messages.at(-1)?.id);
  readonly questions = new Questions(() => { this.deps.onChange(); this.checkpoint(); if (this.job) this.deps.onJobQuestion?.(); }, this.cut);

  // The stop cutoff predates routing, queueing and relays. Never persist it with the transcript.
  private readonly sentAt = new WeakMap<ChatMessage | Followup, number>();
  private readonly sources = new WeakMap<ChatMessage, ChatMessage>();
  private readonly transfer = new WeakMap<ChatMessage, ChatMessage>();
  private job?: JobTurn & { stopped?: boolean; unsent?: true; noTools?: boolean; missedHandoff?: true };

  private jobTools(agent: AgentId, phone = this.deps.fromPhone?.()) {
    const shared = this.deps.jobs && this.deps.chats && !phone;
    const names = handTools(!!shared, this.canAskMembers(agent), this.deps.adapters[agent]?.handsOver !== false);
    const hand: StandingInput['hand'] = !shared ? undefined : names.includes('hand_over') ? 'handRule' : 'relayRule';
    return { names, hand };
  }

  jobPool(prefs: Prefs) {
    return this.able(this.deps.available(), prefs.autonomy);
  }

  jobMember(prefs: Prefs, named?: AgentId, prefer?: AgentId, pool = this.jobPool(prefs).filter(a => !this.exhausted(a))) {
    if (prefer && pool.includes(prefer)) return prefer;
    return assignee(this.conversation, prefs, pool, a => this.canAskMembers(a), named, candidates =>
      this.leadFor({ ...this.routeContext(prefs, this.conversation.messages.length), available: candidates }));
  }

  jobCut(owner: ChatMessage, card: string) {
    this.cut(owner, card);
    this.deps.onChange();
  }

  stopJob(id: string) {
    if (this.job?.job !== id) return;
    this.job.stopped = true;
    const ids = this.conversation.messages.filter(m => m.jobRun?.id === id).map(m => m.id);
    this.stopRuns(ids);
    for (const [ac, message] of this.controllers) if (message && ids.includes(message)) ac.abort();
  }

  joinJob(text: string, joined?: ChatMessage['joined']) {
    return this.add({ role: 'user', joined, parts: [{ type: 'text', text }], status: 'done' });
  }

  async jobInput(id: string, text: string) {
    const job = this.job;
    if (!job || job.job !== id || job.stopped) return false;
    const msg = this.conversation.messages.slice().reverse().find(m =>
      m.jobRun?.id === id && m.agent === job.who && m.status === 'streaming');
    const inbox = msg && this.inboxes.get(msg.id);
    const send = inbox?.writeMember ?? inbox?.write;
    if (!send) return false;
    try {
      if (inbox?.memberReady && !await inbox.memberReady || !msg || this.inboxes.get(msg.id) !== inbox) return false;
      const result = await send(text);
      return result === 'adopted' || result === 'late';
    } catch { return false; }
  }

  get integratingJob(): boolean {
    return this.job?.role === 'last' && !this.job.stopped && this.running;
  }

  async runJob(o: JobTurn) {
    if (this.job || this.running || this.preview) throw new Error('Chat busy');
    const { messages } = this.conversation;
    const start = messages.length;
    this.job = o;
    try {
      if (o.role === 'do' || o.role === 'talk' || o.role === 'on') await this.send(o.text, o.prefs, o.to ? [o.to] : undefined, undefined, o.mark);
      else {
        const user = o.userText && this.joinJob(o.userText);
        const route = this.deps.router.forAgent(o.who, o.text, this.routeContext(o.prefs, start));
        try {
          const reply = await this.dispatch({ route, task: o.text, kind: 'answer', replyTo: user ? user.id : o.replyTo,
            contextUntil: start - 1, seenAfter: user ? start : start - 1 });
          // Keep the job active through the relay, including the read-only failure report.
          if (o.role === 'last' || o.ordered) await this.relay([reply], o.prefs);
        } finally {
          this.settle();
        }
      }
      const runs = messages.slice(start).filter(m => m.jobRun?.id === o.job);
      // A source-first job must also complete every requested relay. Other jobs
      // keep the original delivery even when a later optional handoff failed.
      // Autopilot can start another team iteration, invalidating an earlier check.
      const delivery = o.reportedBy?.();
      const reported = delivery && runs.find(m => m.id === delivery);
      const msg = !o.ordered && reported && (o.to || reported === runs.at(-1)) ? reported :
        runs.find(m => m.status !== 'done') ?? runs.filter(m => m.agent === o.who).at(-1);
      const stopped = this.job.stopped || runs.some(m => this.cutShort(m)) || msg?.status === 'stopped';
      const status = stopped ? 'stopped' : msg?.status === 'done' ? 'done' : 'error';
      return { who: msg?.agent ?? o.who, status, missedHandoff: this.job.missedHandoff, message: msg?.id ?? '', unsent: runs.length === 1 ? this.job.unsent : undefined,
        worked: runs.some(m => m.parts.some(p => p.type === 'tool' || p.type === 'text' && !!p.text.trim())),
        canReport: this.canAskMembers(o.who) && !this.job.noTools,
        why: msg?.outOfQuota ? 'quota' as const : /timeout|timed out/i.test(msg?.error ?? '') ? 'timeout' as const : 'exit' as const,
        text: msg ? [msg.error, messageText(msg)].filter(Boolean).join('\n') : '', files: runs.flatMap(m => stretchOf(m, m.parts, true).files) };
    } finally { this.job = undefined; }
  }

  // Asking a teammate and being asked or woken by one go by the same declaration.
  private canAskMembers(agent: AgentId): boolean {
    return !!this.deps.adapters[agent]?.memberQuestions;
  }

  /**
   * The other members in this chat, built-in or added, marked when `agent` can ask them (P01S27 D2 A02), or has to have
   * them hand work over.
   */
  private team(agent: AgentId, hand: StandingInput['hand']): Teammate[] {
    const ask = this.canAskMembers(agent);
    return this.deps.available().filter((id) => id !== agent).map((id) => ({
      id, name: agentName(id), askable: ask && this.canAskMembers(id),
      hands: hand === 'relayRule' && this.jobTools(id).names.includes('hand_over'),
    }));
  }

  /** What `agent`'s standing rules are made of: who it is, the others, its tools, and the folder if its CLI doesn't say. */
  private standingInput(agent: AgentId, hand = this.jobTools(agent).hand): StandingInput {
    const adapter = this.deps.adapters[agent];
    return {
      self: agentName(agent), user: userName(), team: this.team(agent, hand), cwd: adapter.tellsCwd ? undefined : this.deps.cwd(),
      tools: adapter.standing?.tools, find: adapter.standing?.find, ruleInTurn: !adapter.standing,
      hand, across: !!this.deps.chats && this.canAskMembers(agent) && !this.deps.fromPhone?.(),
    };
  }

  private readonly across: Across = {
    available: () => this.deps.available(),
    read: async number => this.deps.chats?.read(this.conversation.id, number) ?? { status: 'unreachable' },
    blocked: agent => {
      const d = this.deps;
      if (!d.available().includes(agent) && !d.excluded?.().includes(agent)) return { why: 'missing' };
      const minimum = d.adapters[agent]?.recordAnswers;
      const actual = d.version?.(agent)?.trim().replace(/^opencode\s+/i, '').match(/^v?(\d+)\.(\d+)\.(\d+)(?:\s|$)/);
      if (!minimum || !actual) return { why: 'unverified' };
      const diff = minimum.split('.').map((s, i) => Number(actual[i + 1]) - Number(s)).find(n => n !== 0);
      if (diff !== undefined && diff < 0) return { why: 'unverified' };
      const reset = this.exhausted(agent);
      return reset ? { why: 'quota', reset } : undefined;
    },
    answer: async (agent, chat, from, question, signal) => {
      const d = this.deps;
      const prefs = d.currentPrefs?.();
      if (!prefs || signal.aborted) return { failure: 'failed' };
      const route = d.router.forAgent(agent, question, this.routeContext(prefs, this.conversation.messages.length, 'readonly'));
      const record = chat.record;
      const number = d.chats?.number(this.conversation.id);
      const time = (ms?: number) => ms === undefined ? undefined : new Date(ms).toISOString();
      const prompt = [
        prompts().recordRule.replace('#N', '#' + chat.number),
        JSON.stringify({ from: time(record.from), until: time(record.until), omitted: record.omitted }),
        '--- BEGIN RECORD ---', record.text, '--- END RECORD ---',
        '[Harness] ' + (number ? '#' + number + ' ' : '') + agentName(from) + '\n' + question,
      ].join('\n');
      const start = Date.now();
      let answer: string | undefined;
      let exit: number | null = null;
      try {
        const out = await d.adapters[agent].run({
          prompt, cwd: d.cwd(), model: route.model, effort: route.effort, autonomy: 'readonly',
          record: true, ephemeral: true, shared: () => true,
        }, event => {
          if (signal.aborted) return;
          if (event.kind === 'tool') answer = '';
          if (event.kind === 'text') answer = (answer ?? '') + (answer && event.newBlock ? '\n\n' : '') + event.delta;
          if (event.kind === 'limits') d.onLimits(agent, event.limits);
        }, signal);
        exit = out.recordExit ?? null;
        if (signal.aborted || out.stopped) return { failure: 'stopped' };
        if (!out.ok) {
          const hit = quotaError(out.error);
          if (hit) {
            d.onExhausted(agent, { until: hit.until, message: 'Quota exhausted' });
            return { failure: 'quota', problem: { why: 'quota', reset: hit.until } };
          }
          if (out.unverified) return { failure: 'unsupported', problem: { why: 'unverified' } };
          return { failure: 'failed' };
        }
        return { answer: answer ?? out.text };
      } finally {
        d.log.info(JSON.stringify({ number: chat.number, agent, chars: record.text.length, seconds: (Date.now() - start) / 1000, exit }));
        d.onRunEnd(agent, start);
      }
    },
  };

  readonly members = new MemberQuestions({
    across: this.across,
    cut: this.cut,
    changed: () => { this.deps.onChange(); this.checkpoint(); },
    unavailable: (agent) => {
      if (!this.canAskMembers(agent)) return 'unsupported';
      if (!this.deps.available().includes(agent)) return 'unavailable';
      if (this.exhausted(agent)) return 'quota';
      if (this.halting) return 'stopped';
    },
    wake: (agent, prompt, source) => {
      const prefs = this.deps.currentPrefs?.();
      if (!prefs || this.currentWork(agent) || this.sideRuns.has(agent)) return false;
      const last = this.settledUntil();
      const route = this.deps.router.forAgent(agent, prompt, this.routeContext(prefs, last + 1));
      route.reason = t().question.incoming(agentName(source.agent!));
      // Reserve the same scheduler slot as a side run, but keep the page session and permissions.
      const run = this.dispatch({ route, kind: 'answer', answering: true, replyTo: source.id, task: prompt,
        contextUntil: last, seenAfter: last });
      void this.side(agent, run).then(() => this.settle());
      return true;
    },
  });

  constructor(private readonly deps: OrchestratorDeps) {}

  get running(): boolean {
    return this.controllers.size > 0;
  }

  /** Handoffs wait for side runs (including woken respondents) in the queue instead of skipping them. */
  busyAgents(sides = true): Set<AgentId> {
    const busy = new Set<AgentId>();
    for (const m of this.conversation.messages) if (m.agent && (m.status === 'streaming' || m.status === 'routing') && (sides || (!m.side && !m.answering))) busy.add(m.agent);
    return busy;
  }

  /** Background tasks still running in this chat, by agent (P01S14): those whose end can't be known don't count. */
  backgroundRunning(): Partial<Record<AgentId, number>> {
    const counts: Partial<Record<AgentId, number>> = {};
    for (const m of this.conversation.messages) {
      const n = m.agent ? (m.background ?? []).filter((t) => t.status === 'running').length : 0;
      if (n) counts[m.agent!] = (counts[m.agent!] ?? 0) + n;
    }
    return counts;
  }

  /**
   * The jobs `agent` set in this session that ended with their process rather than by the CLI (P01S31 D7): the CLI keeps
   * them with the session and starts them again when it is resumed. One that only had one time to go off, now past, doesn't.
   */
  private restoredTimers(agent: AgentId, session: string): BackgroundTask[] {
    const jobs = new Map<string, BackgroundTask>();
    for (const m of this.conversation.messages) {
      if (m.agent !== agent) continue;
      for (const x of m.background ?? []) if (x.timer?.kind === 'cron' && x.timer.session === session) jobs.set(x.id, x);
    }
    return [...jobs.values()].filter(({ status, timer }) =>
      (status === 'stopped' || status === 'unknown') && !timer!.gone && (timer!.recurring || (timer!.dueAt ?? 0) > Date.now()));
  }

  private preview = false;
  get snapshot(): boolean { return this.preview; }

  load(conv: Conversation, snapshot = false): void {
    if (this.conversation.id !== conv.id) this.questions.secrets.clear();
    if (!this.preview) this.stop();
    this.preview = snapshot;
    if (snapshot) {
      this.conversation = conv;
      this.deps.onChange();
      return;
    }
    // Runs cut off by a crash or a reload can't be resumed: they keep what they wrote, marked interrupted (P01S13);
    // the agent's session was kept when it started, so the next prompt carries on from there.
    for (const m of conv.messages) {
      interruptQuestions(m);
      if (m.status === 'streaming' || m.status === 'routing') {
        m.status = 'stopped';
        finishRunSuggestion(m);
        m.interrupted = true;
      }
      // Tools end the way they do when a run ends: only a finished reply counts them as done.
      for (const p of m.parts) if (p.type === 'tool' && p.status === 'running') p.status = toolEnd(m.status);
      for (const t of m.plan ?? []) if (t.status === 'running' || t.status === 'pending') t.status = 'stopped';
      // Background tasks went with their process; how they ended is no longer known (P01S14).
      for (const t of m.background ?? []) if (t.status === 'running') t.status = 'unknown';
      for (const x of m.subagents ?? []) if (x.status === 'running') endSubagent(x, 'unknown');
      delete m.turnEnded;
      stopOver(m);
    }
    this.conversation = conv;
    // Nothing runs in a chat just loaded: what was sent ahead and never read (a reload, a crash) goes back to the input.
    this.takeBack(conv);
    this.deps.onChange();
  }

  /**
   * `closing`: the window goes away, not the CEO's Stop. Messages sent ahead and not read yet then stay with the chat,
   * to go back to the input when it is restored; otherwise they go back now (P01S04 D7 b). What still runs is marked
   * interrupted, saved as such and shown that way when the chat is opened again (P01S13).
   */
  stop(closing = false): void {
    if (this.preview) return;
    this.questions.close();
    for (const inbox of this.inboxes.values()) inbox.settle?.();
    if (!closing) this.takeBack(this.conversation);
    for (const m of this.conversation.messages) {
      if (m.status !== 'streaming' && m.status !== 'routing') continue;
      if (closing) m.interrupted = true;
      else if (m.status === 'streaming') m.stopping ??= Date.now();
      // Stopped on its own a moment ago: this stops what would be read after it too.
      this.dropped.delete(m);
    }
    this.members.stop();
    for (const ac of this.controllers.keys()) ac.abort();
    for (const m of this.conversation.messages) if (m.status === 'routing') m.status = 'stopped';
    this.deps.onChange();
  }

  /** The work in progress in `chat` is still `work` (P01S14C02): a stop chosen for it applies, not to work changed since. */
  sameWork(chat: string | undefined, work: Pick<StopWork, 'runs' | 'tasks'>, only?: string[]): boolean {
    const messages = this.conversation.messages.filter((m) => !only || only.includes(m.id));
    return (chat === undefined || chat === this.conversation.id) && sameStopWork(stopWork(messages), work);
  }

  /**
   * Stops these runs and nothing else (P01S25): everyone else works on, and only what these runs would have started (a
   * handoff, the next iteration) doesn't start. What is sent ahead to them from now on is read once their process is gone.
   */
  stopRuns(only: string[]): void {
    if (this.preview) return;
    const conv = this.conversation;
    for (const m of conv.messages.filter((x) => only.includes(x.id) && x.status === 'streaming')) {
      this.dropped.add(m);
      m.stopping ??= Date.now();
      this.inboxes.delete(m.id);
      const mine = (conv.followups ?? []).filter((f) => f.work === m.id && !f.back && !f.unconfirmed);
      for (const f of mine) if (f.sent) this.recalled.add(f);
      this.takeBackFrom(conv, m.agent!, mine.filter((f) => !f.sent));
      for (const [ac, id] of this.controllers) if (id === m.id) ac.abort();
    }
    this.deps.onChange();
  }

  /**
   * "Stop this turn only" (P01S14C02): the turn in progress of each run with background tasks still running is
   * interrupted; its tasks go on and wake it to report in the same box. Everyone else's work goes on. Once the turn
   * did stop, nothing that would have followed it starts (a handoff, a synthesis). `only`: just these runs (P01S25).
   */
  async stopTurn(only?: string[]): Promise<TurnStop> {
    const conv = this.conversation;
    const targets = conv.messages.filter((m) => (!only || only.includes(m.id)) && m.status === 'streaming' && !m.turnEnded && (m.background ?? []).some(outlivesTurn));
    if (!targets.length) return { ok: false, reason: t().cli.noTurn };
    const results = await Promise.all(
      targets.map(async (m): Promise<TurnStop> => {
        const interrupt = this.inboxes.get(m.id)?.interrupt;
        const r = interrupt ? await interrupt() : { ok: false as const, reason: t().cli.noTurn };
        if (r.ok && this.conversation === conv) {
          (only ? this.dropped : this.halted).add(m);
          m.turnStopped = true;
          // The turn's own sub-agents stop with it; those in the background, and those they started, go on (P01S30 D7).
          for (const x of m.subagents ?? []) if (x.status === 'running' && !inBackground(x, m.subagents!)) endSubagent(x, 'stopped');
          this.deps.onChange();
        }
        return r;
      }),
    );
    return results.find((r) => !r.ok) ?? { ok: true };
  }

  /**
   * The CEO closed the tab (P01S01C03 D10): stops like Stop, and also what would follow the answers already in (a
   * handoff, a synthesis), until the run has ended.
   */
  halt(): void {
    if (this.running) this.halting = true;
    this.stop();
  }

  /** Stop was pressed for everything and only waits for that to end (P01S25C03): nothing started since could be stopped. */
  get stopping(): boolean {
    return this.halting && this.running && [...this.controllers.keys()].every((ac) => ac.signal.aborted);
  }

  // ---------- Entry points ----------

  /**
   * Whom a message sent now goes to (P01S25C02). `shown`: the members the panel showed for a message naming nobody.
   * Undefined when the owner or the router takes it, or when it names only members this chat can't use.
   */
  addressees(text: string, shown: AgentId[] = []): Addressees | undefined {
    const available = this.deps.available();
    const { agents, all } = parseMentions(text);
    if (!agents.length && !all) return shown.length ? { agents: shown, all, absent: [] } : undefined;
    const here = all ? available : agents.filter((a) => available.includes(a));
    return here.length ? { agents: here, all, absent: agents.filter((a) => !here.includes(a)) } : undefined;
  }

  /**
   * `to`: a message sent ahead (P01S04) goes to these agents, those of them still in the chat, and to no one else.
   * `sent`: the same for the members it went to when it was sent (P01S25C02), however it runs.
   */
  async send(text: string, prefs: Prefs, to?: AgentId[], sent?: Addressees, mark?: JobMark, notice?: string, sentAt?: number): Promise<void> {
    const conv = this.conversation;
    // A proven transport non-delivery re-enters begin() with the same attempt.
    const previous = mark && this.job?.retrySend
      ? [...conv.messages].reverse().find(m => m.job?.id === mark.id && m.job.view?.run === mark.view?.run)
      : undefined;
    const user = previous ?? this.add({ role: 'user', ...(mark && { job: mark }), parts: [{ type: 'text', text }], status: 'done' });
    if (sentAt !== undefined && !mark && !this.deps.fromPhone?.()) this.sentAt.set(user, sentAt);
    if (conv.messages.filter((m) => m.role === 'user' && !m.job).length === 1 && !user.job) conv.title = truncate(text.replace(/\s+/g, ' ').trim(), 60);
    const userIdx = conv.messages.indexOf(user);

    const available = this.deps.available();
    if (!available.length) {
      this.nobody(prefs, user.id);
      return this.settle();
    }

    const mentions = sent ?? parseMentions(mark ? '' : text, this.deps.fromPhone?.());
    const mentioned = (to ?? mentions.agents).filter((a) => available.includes(a));
    // Recipients chosen when the message was sent ahead may have left since: they are named like the mentions.
    const outsiders = this.mentionNotices(to ? AGENT_IDS.filter((a) => to.includes(a) || mentions.agents.includes(a)) : [...mentions.agents, ...(sent?.absent ?? [])], user.id);
    // Calling an agent the chat left out doesn't hand the message to someone else.
    if ((outsiders && !mentioned.length && !mentions.all) || ((to || sent) && !mentioned.length)) return this.settle();

    // A message sent ahead keeps to its recipients: left with one of them, it is that one's question.
    const discussion = (prefs.mode === 'brainstorm' || mentions.all) && (!to || mentioned.length >= 2);
    const teamWork = !discussion && prefs.mode === 'team' && mentioned.length !== 1;
    // Auto mode with an owner picked (P01S08): a message naming nobody is the owner's, as if it named them.
    const owner = this.ownerOf(mentions, prefs, to);
    if (owner && !this.roleReady(owner, 'owner', this.accessOf('owner', prefs), user.id)) return this.settle();
    // Team work with a lead who can't lead now waits for the CEO to pick again, even in a chat down to one member
    // who would otherwise answer it alone.
    const lead = teamWork ? pickedFor(prefs, 'lead') : undefined;
    if (lead && !this.roleReady(lead, 'lead', this.accessOf('lead', prefs), user.id, mentioned.length >= 2 ? mentioned : to)) return this.settle();
    // Those called who can't work with this access are told so and don't start (P01S32C02 D9). For a team, one who can
    // read may still plan.
    const access = discussion ? this.discussionAutonomy() : prefs.autonomy;
    const called = mentions.all && !sent && !to ? available : mentioned;
    const ready = called.filter((a) => this.mayWork(a, access, user.id) || (teamWork && !this.barred(a, 'readonly')));
    if (!discussion && called.length && !ready.length) return this.settle();
    const pool = this.able(available, access);
    if (!called.length && !owner && !(teamWork && available.length >= 2)) {
      if (!pool.length) {
        this.nobodyAble(available, access, user.id);
        return this.settle();
      }
      if (this.allWait(prefs, pool, user.id)) return this.settle();
    }

    const ctx = this.routeContext(prefs, userIdx);
    const base = { source: user, contextUntil: userIdx - 1, seenAfter: userIdx, replyTo: user.id };
    if (notice) text = notice + '\n' + text;
    try {
      if (discussion) {
        // Members that wait to be named join only when named here, or when everyone is called.
        const manual = this.manual(pool, prefs.agents);
        const joining = mentions.all ? ready : pool.filter((a) => ready.includes(a) || !manual.includes(a));
        const team = mentioned.length >= 2 && !sent?.all ? ready : this.healthy(joining, user.id);
        await this.brainstorm(text, user, team, prefs, to && team);
      } else if (teamWork && available.length >= 2) {
        const named = mentioned.length >= 2 ? ready : undefined;
        await this.teamwork(text, user, named ?? this.healthy(available, user.id), prefs, undefined, !!to, named);
      } else if (mentioned.length || owner) {
        const named = owner ? [owner] : ready;
        const answers = await Promise.all(
          named.map((agent) =>
            this.dispatch({
              ...base,
              route: this.deps.router.forAgent(agent, text, ctx, undefined, this.lastTier(agent, userIdx)),
              task: mark ? text : ceoTask(text),
              parallel: named,
              predict: true,
              kind: 'answer',
              ...(owner && { picked: true }),
            }),
          ),
        );
        if (mark?.kind !== 'ask') await this.relay(answers, prefs);
      } else {
        const placeholder = this.add({ role: 'agent', parts: [], status: 'routing', replyTo: user.id });
        const ac = this.track(placeholder.id);
        let route: RouteInfo;
        let team = false;
        try {
          // The members may change while the classifier runs: the assignee comes from those in the chat by then.
          ({ route, team } = await this.deps.router.route(text, ctx, ac.signal, () => ({ ...ctx, available: this.able(this.deps.available(), prefs.autonomy) })));
        } catch (e) {
          if (ac.signal.aborted) return;
          placeholder.status = 'error';
          placeholder.error = errorText(e);
          return;
        } finally {
          this.controllers.delete(ac);
        }
        if (placeholder.status === 'stopped') return;
        // Nobody asked for a team here: without a member who can plan, whoever the router picked does it alone.
        if (team && this.able(this.deps.available(), 'readonly').length) await this.teamwork(text, user, this.healthy(this.deps.available()), prefs, { placeholder, route });
        else await this.relay([await this.dispatch({ ...base, route, task: ceoTask(text), kind: 'answer', predict: true, message: placeholder, failover: { prefs } })], prefs);
      }
    } finally {
      this.settle();
    }
  }

  /**
   * Whom a message sent ahead goes to (P01S04): the members it names, or the one the router picks; never a team plan.
   * `one`: it is for a single agent, who may answer it aside. One, several or everyone is read from the message as
   * written, before those outside the chat drop out. Undefined when nobody: it names only agents this chat can't use
   * (the message is posted with the reason, nobody starts), or the chat was stopped or replaced while routing.
   * `sent`: whom it went to when it was sent (P01S25C02). `together`: those of `to` who can take it this way;
   * `gone`: who has left the chat since it was sent.
   */
  async recipients(text: string, prefs: Prefs, sent?: Addressees): Promise<{ to: AgentId[]; one: boolean; together?: AgentId[]; gone?: AgentId[] } | undefined> {
    const conv = this.conversation;
    const available = this.deps.available();
    const mentions = sent ?? parseMentions(text);
    const named = mentions.all && !sent ? available : mentions.agents.filter((a) => available.includes(a));
    if (named.length) {
      const together = named.filter((a) => this.currentWork(a) || !this.barred(a, 'readonly'));
      const gone = sent?.agents.filter((a) => !available.includes(a));
      return { to: named, one: !mentions.all && mentions.agents.length === 1, together, ...(gone?.length && { gone }) };
    }
    const refuse = (why: (anchor: string) => void) => {
      why(this.add({ role: 'user', parts: [{ type: 'text', text }], status: 'done' }).id);
      return undefined;
    };
    if (!available.length) return refuse((anchor) => this.nobody(prefs, anchor));
    if (mentions.agents.length) return refuse((anchor) => this.mentionNotices(mentions.agents, anchor));
    // Auto mode with an owner picked (P01S08): the owner gets it, and the router doesn't choose.
    const owner = this.ownerOf(mentions, prefs);
    // Someone at work reads it with that work's access; anyone else answers aside, which is read-only.
    const aside: Autonomy[] = owner && this.currentWork(owner) ? [] : ['readonly'];
    if (owner) return this.roleReady(owner, 'owner', aside) ? { to: [owner], one: true } : refuse((anchor) => this.roleReady(owner, 'owner', aside, anchor));
    const pool = () => this.deps.available().filter((a) => this.currentWork(a) || !this.barred(a, 'readonly'));
    if (!pool().length) return refuse((anchor) => this.nobodyAble(available, 'readonly', anchor));
    if (this.allWait(prefs, pool())) return refuse((anchor) => this.allWait(prefs, pool(), anchor));
    const ac = this.track();
    try {
      const ctx = { ...this.routeContext(prefs, conv.messages.length), available: pool(), manual: this.manual(pool(), prefs.agents) };
      const { route } = await this.deps.router.route(text, ctx, ac.signal, () => ({ ...ctx, available: pool() }));
      return ac.signal.aborted || this.conversation !== conv ? undefined : { to: [route.agent], one: true };
    } catch (e) {
      return ac.signal.aborted || this.conversation !== conv ? undefined : refuse((anchor) => this.notice(errorText(e), anchor));
    } finally {
      this.controllers.delete(ac);
    }
  }

  /**
   * A side question (P01S04): idle members answer now, next to the work going on in this chat. Read-only whatever the
   * chat allows, each in a CLI session of its own, and nobody their answers mention takes the turn. `id`: the message
   * sent ahead, when busy recipients have copies of it hanging (D7 a): they will read it as a reply to this one.
   * `together` and `gone`: whom it went to and who missed it (`recipients`), whether the text names them or not (P01S25C04).
   */
  async ask(text: string, prefs: Prefs, agents: AgentId[], id?: string, together?: AgentId[], gone: AgentId[] = []): Promise<void> {
    const conv = this.conversation;
    const user = this.add({ role: 'user', parts: [{ type: 'text', text }], status: 'done' });
    const userIdx = conv.messages.indexOf(user);
    const copies = (conv.followups ?? []).filter((f) => id && f.id === id);
    for (const f of copies) f.posted = user.id;
    const mentions = together ? { agents: together, all: false } : parseMentions(text);
    this.mentionNotices([...new Set([...parseMentions(text).agents, ...gone])], user.id);
    const ctx = this.routeContext(prefs, userIdx, 'readonly');
    try {
      await Promise.all(
        agents.filter((agent) => this.mayWork(agent, 'readonly', user.id)).map((agent) => {
          const route = this.deps.router.forAgent(agent, text, ctx);
          route.reason = t().reasons.side;
          // The owner answering aside is still the owner (P01S08): a retry stays with them.
          const picked = this.ownerOf(mentions, prefs, [agent]) === agent;
          const task = ceoTask(text);
          return this.side(agent, this.dispatch({ route, task, kind: 'answer', replyTo: user.id, contextUntil: userIdx - 1, seenAfter: userIdx, side: true, parallel: together, predict: true, ...(picked && { picked: true }) }));
        }),
      );
    } finally {
      this.settle();
    }
  }

  /**
   * A command of the member's own CLI, typed as `@member /name args` (P01S16C01). It goes to this chat's session of
   * that member with the chat's permissions; nothing is sent when the CLI doesn't offer it here, and nothing is relayed.
   */
  async nativeCommand(
    text: string,
    agent: AgentId,
    name: string,
    args: string,
    lookup: (autonomy: Autonomy) => Promise<{ command?: NativeCommand; error?: string }>,
    prefs: Prefs,
  ): Promise<void> {
    // The chat the CEO typed in: the CLI's list takes a while, and the panel may show another chat by then.
    const conv = this.conversation;
    const user = this.add({ role: 'user', parts: [{ type: 'text', text }], status: 'done' });
    if (conv.messages.filter((m) => m.role === 'user' && !m.job).length === 1 && !user.job) conv.title = truncate(text.replace(/\s+/g, ' ').trim(), 60);
    const userIdx = conv.messages.indexOf(user);
    const line = `/${name}${args ? ' ' + args : ''}`;
    const msg = this.add({ role: 'agent', agent, parts: [], status: 'streaming', replyTo: user.id, subtitle: line, command: line });
    // The access the picker shows, which in brainstorm mode is the brainstorm setting: the list, the run and a
    // compaction all use this one (P01S16C02 D0).
    const autonomy = shownAutonomy(prefs, this.discussionAutonomy());
    const choose = () => this.deps.router.forAgent(agent, text, { ...this.routeContext(prefs, userIdx), autonomy }, undefined, this.lastTier(agent, userIdx));
    try {
      const ac = this.track(msg.id);
      let listed: { command?: NativeCommand; error?: string };
      try {
        listed = await lookup(autonomy);
      } finally {
        this.controllers.delete(ac);
      }
      // Stopped, or another chat was opened meanwhile (which stops this one's work): it runs nowhere.
      if (ac.signal.aborted || this.conversation !== conv) {
        msg.status = 'stopped';
        this.ended(conv, msg);
        return await this.readHung(conv, msg, choose);
      }
      const command = listed.command;
      const route = choose();
      const why = this.commandBlocked(agent, name, args, listed, msg);
      if (why) {
        msg.status = 'error';
        msg.error = why;
        this.ended(conv, msg);
        return await this.readHung(conv, msg, choose);
      }
      if (command!.kind === 'compact') {
        await this.compactSession(agent, route.model, route.autonomy, args, msg);
        return await this.readHung(conv, msg, choose);
      }
      // A query on a chat the member hasn't joined yet stays out of its sessions.
      const fresh = command!.kind === 'query' && !conv.sessions[agent];
      await this.dispatch({ route, task: line, kind: 'answer', contextUntil: userIdx - 1, seenAfter: -1, replyTo: user.id, subtitle: line, message: msg, native: { name, args }, ephemeral: fresh });
    } finally {
      this.settle();
    }
  }

  /** Why a command can't run now, or undefined when it can. */
  private commandBlocked(agent: AgentId, name: string, args: string, listed: { command?: NativeCommand; error?: string }, own: ChatMessage): string | undefined {
    const c = t().commands;
    const label = agentName(agent);
    const adapter = this.deps.adapters[agent];
    const command = listed.command;
    if (!adapter.listCommands) return c.unsupported(label);
    if (!this.deps.available().includes(agent)) return t().notices.unavailable(label);
    if (listed.error) return c.failed(label, listed.error);
    if (!name) return c.pick(label);
    if (!command) return c.unknown(label, name);
    if (command.kind === 'builtin') return c.builtin(label, name);
    if (command.kind === 'reset') return c.reset(name);
    if (command.kind === 'compact' && args && !command.argumentHint) return c.noArgs(label, name);
    // A message still being routed may go to this member: its session would get two runs at once.
    if (this.conversation.messages.some((m) => m !== own && m.status === 'routing')) return c.routing;
    if (this.conversation.messages.some((m) => m !== own && m.agent === agent && m.status === 'streaming')) return c.busy(label);
    if (command.kind === 'compact' && (!adapter.compact || !this.conversation.sessions[agent])) return c.noSession(label);
    return undefined;
  }

  /** Compacts this chat's session of the member; the next message carries on in the same session. */
  private async compactSession(agent: AgentId, model: string | undefined, autonomy: Autonomy, instructions: string, msg: ChatMessage): Promise<void> {
    const conv = this.conversation;
    const session = conv.sessions[agent]!;
    const ac = this.track(msg.id);
    try {
      const standing = this.standingInput(agent);
      const adapter = this.deps.adapters[agent];
      const out = await adapter.compact!({ sessionId: session.id, cwd: this.deps.cwd(), autonomy, model, instructions: instructions || undefined, systemPrompt: standingRules(standing) }, ac.signal);
      if (ac.signal.aborted) msg.status = 'stopped';
      else if (out.ok) {
        msg.status = 'done';
        // A compacted session goes on with the standing rules it was given: no need to tell it them again (P01S27 D3).
        // A CLI that has them only in the conversation may keep no more than a summary: the next turn tells them again.
        delete session.chats;
        if (adapter.standing) Object.assign(session, { rules: rulesVersion(standing), teammates: teamKey(standing.team) });
        else {
          delete session.rules;
          delete session.teammates;
        }
        // The member card shows the size the CLI reports after compacting, against the window it already knew (P01S12).
        if (out.after !== undefined) session.context = { used: out.after, ...(session.context?.limit && { limit: session.context.limit }) };
        const c = t().commands;
        msg.parts.push({ type: 'text', text: out.before !== undefined && out.after !== undefined ? c.compactedTokens(out.before, out.after) : c.compacted });
      } else {
        msg.status = 'error';
        msg.error = out.error;
      }
    } catch (e) {
      msg.status = ac.signal.aborted ? 'stopped' : 'error';
      msg.error = errorText(e);
      this.deps.log.error(`${agent} compaction failed: ${errorText(e)}`);
    } finally {
      this.ended(conv, msg, ac);
      this.deps.onChange();
    }
  }

  /**
   * Messages sent ahead to a member while only its command ran (P01S04 D6) hang under that command. One run as a turn
   * has them read by `dispatch`; after a compaction or a refusal they are read here, in the session as it is now, and so
   * are those sent after the command was stopped on its own (P01S25).
   */
  private async readHung(conv: Conversation, msg: ChatMessage, choose: () => RouteInfo): Promise<void> {
    if (this.conversation !== conv) return;
    const unread = this.unread(conv, msg, msg.status === 'stopped');
    if (!unread.length) return;
    const line = msg.command!;
    // Nothing follows a command: whoever reads them answers the user (P01S27 D4).
    await this.readFollowups({ route: choose(), task: line, kind: 'answer', contextUntil: -1, seenAfter: -1, predict: true }, msg, unread);
  }

  /** A run is over, however it ended: an answer, a compaction or a command that never started. */
  private ended(conv: Conversation, msg: ChatMessage, ac?: AbortController): void {
    if (ac) this.controllers.delete(ac);
    stopOver(msg);
    msg.endedAt = Date.now();
    conv.updatedAt = Date.now();
  }

  // ---------- Messages sent ahead to busy members (P01S04 D6, D7) ----------

  /**
   * Takes what was sent ahead to a run that is over, to be read now. Nothing after Stop for everything; a member stopped
   * on its own is left with what was sent after that (P01S25).
   */
  private unread(conv: Conversation, work: ChatMessage, stopped: boolean): Followup[] {
    return stopped && !this.dropped.has(work) ? [] : takeFollowups(conv, work.id);
  }

  /** A message sent ahead whose recipient the router is still choosing: shown meanwhile; Stop or "take back" return it. */
  hold(id: string, text: string): void {
    // Strictly increasing: two sent within the same millisecond still keep their order.
    this.lastSent = Math.max(Date.now(), this.lastSent + 1);
    (this.conversation.followups ??= []).push({ id, text, createdAt: this.lastSent });
    this.deps.onChange();
  }

  /**
   * Ends a hold once the router has chosen: when the message was sent, to keep its place among the others. Undefined
   * when it went back meanwhile (taken back, stopped, chat replaced).
   */
  release(id: string): number | undefined {
    const conv = this.conversation;
    const i = (conv.followups ?? []).findIndex((f) => f.id === id && !f.agent && !f.back);
    if (i < 0) return undefined;
    const [held] = conv.followups!.splice(i, 1);
    tidy(conv);
    return held.createdAt;
  }

  /** A message sent ahead is waiting for the router: what is queued behind it waits too. */
  get holding(): boolean {
    return !!this.conversation.followups?.some((f) => !f.agent && !f.back);
  }

  /**
   * Binds a message sent ahead (at `createdAt`) to the run `agent` is busy with (D6), to be read right after that
   * run, with its session and permissions. False when the agent isn't running anything in this chat. `together`
   * and `gone`: whom it went to and who missed it (`recipients`).
   */
  hang(id: string, text: string, agent: AgentId, createdAt: number, together: AgentId[] = [], gone: AgentId[] = [], sentAt?: number): boolean {
    const work = this.currentWork(agent);
    if (!work) return false;
    // Sent after Stop: read once that run is gone, as after stopping this member alone (P01S25).
    if (work.stopping) {
      this.dropped.add(work);
      this.inboxes.delete(work.id);
    }
    const list = (this.conversation.followups ??= []);
    // In the order sent, also after the router took its time placing an earlier one.
    const at = list.findIndex((f) => f.createdAt > createdAt);
    const notes = this.outside(gone).notes;
    const copy = { id, text, agent, work: work.id, createdAt, ...(together.length > 1 && { to: together }), ...(notes.length && { notes }) };
    if (sentAt !== undefined && !this.deps.fromPhone?.()) this.sentAt.set(copy, sentAt);
    list.splice(at < 0 ? list.length : at, 0, copy);
    this.deps.onChange();
    return true;
  }

  /**
   * Takes back a message sent ahead before it is read (D7 b), every copy of it. False when none is left, or once a
   * copy was written into a turn (P01S04C03): the CLI may be reading it.
   */
  retract(id: string): boolean {
    const conv = this.conversation;
    const mine = (conv.followups ?? []).filter((f) => f.id === id && !f.back);
    if (mine.some((f) => f.sent)) return false;
    this.giveBack(conv, mine);
    return mine.length > 0;
  }

  /**
   * Try this run's inbox. Only a definite miss or a run with no inbox should read the copy after the turn.
   * Keep uncertain delivery in the pending list until the user takes it back.
   */
  async steer(id: string, agent: AgentId): Promise<SteerResult | 'unsupported'> {
    const conv = this.conversation;
    const f = conv.followups?.find((g) => g.id === id && g.agent === agent && !g.back);
    const write = f?.work ? this.inboxes.get(f.work)?.write : undefined;
    if (!f || !write) return 'unsupported';
    f.steering = true;
    this.deps.onChange();
    const work = this.find(f.work!);
    // Booked as the CLI takes it in, before any event read after it, so what the run writes from there on shows below
    // the message (P01S04C06). An inbox that doesn't tell when has it booked once the write settles.
    const take = (late = false) => {
      // Gone meanwhile: taken back with Stop, read after the run, or the chat replaced.
      if (!conv.followups?.includes(f)) return;
      delete f.steering;
      const asked = this.post(f, agent);
      if (work && !work.side && !work.jobRun && !this.deps.fromPhone?.()) this.sources.set(work, asked);
      (asked.steered ??= []).push(agent);
      if (late) (asked.steeredLate ??= []).push(agent);
      if (work) (work.splits ??= []).push({ at: work.parts.length, message: asked.id });
      conv.followups = conv.followups.filter((g) => g !== f);
      tidy(conv);
    };
    // Until then it waits in the adapter, where it can still be taken back (P01S25C03).
    const claim = () => {
      if (!conv.followups?.includes(f)) return false;
      f.sent = true;
      this.deps.onChange();
      return true;
    };
    // What Harness says about it comes first, the user's words last (P01S27 D1).
    const note = work?.turnEnded ? prompts().waitNote : prompts().steerNote;
    // Worded as it is written: while it waits in the adapter, another one it went to may be stopped before reading it.
    const text = () => [note.trim(), togetherNote(f.to), ceoTask(f.text)].filter(Boolean).join('\n');
    const how = await write(text, take, claim);
    if (how === 'adopted' || how === 'late') take(how === 'late');
    else if (conv.followups?.includes(f)) {
      delete f.steering;
      delete f.sent;
      if (how === 'unconfirmed') f.unconfirmed = true;
      else if (this.recalled.has(f)) this.takeBackFrom(conv, agent, [f]);
    }
    this.deps.onChange();
    return how;
  }

  /** A queued message taken back (P01S04 D9): its text waits in the chat for the input, like one sent ahead (D7 b). */
  giveBackQueued(id: string, text: string): void {
    this.giveBack(this.conversation, [{ id, text, createdAt: Date.now() }]);
  }

  /** Text taken back, for the input, in the order it went back. */
  get returned(): { id: string; text: string }[] {
    return (this.conversation.followups ?? []).filter((f) => f.back).map(({ id, text }) => ({ id, text }));
  }

  /** The input has these texts now: they leave the chat. False when none of them was waiting. */
  received(ids: string[]): boolean {
    const conv = this.conversation;
    const before = conv.followups?.length ?? 0;
    conv.followups = conv.followups?.filter((f) => !(f.back && ids.includes(f.id)));
    tidy(conv);
    return (conv.followups?.length ?? 0) < before;
  }

  /**
   * An agent reviews an answer (read-only): the one the CEO picked, even the author, or else another vendor's agent.
   * A picked reviewer that can't run now is reported on the answer, never swapped for someone else.
   */
  async review(messageId: string, prefs: Prefs, picked?: AgentId): Promise<void> {
    const target = this.find(messageId);
    if (!target?.agent || target.command) return;
    const ctx = this.routeContext(prefs, this.conversation.messages.length, 'readonly');
    const members = this.deps.available();
    const domain = target.route?.domain ?? 'code';
    if (picked && !this.reviewerReady(picked, target.id)) return this.settle();
    // Automatic: two members at least, so a chat left with one doesn't review, even work by an author who has left it.
    const reviewer = picked ?? (members.length >= 2 ? this.deps.router.pickAgent({ domain }, { ...ctx, busy: new Set() }, [target.agent]) : undefined);
    if (!reviewer) {
      const others = members.filter((a) => a !== target.agent && this.barred(a, 'readonly'));
      if (members.length >= 2 && others.length) this.nobodyAble(others, 'readonly', target.id);
      else this.notice(t().notices.reviewNeedsSecond, target.id);
      return this.settle();
    }
    const question = this.find(target.replyTo ?? '');
    const tier = clampTier(target.route?.tier ?? 'standard', discussionTier(question ? messageText(question) : '', prefs.profile), 'critical');
    const own = reviewer === target.agent;
    const reason = own ? t().reasons.reviewOwn : t().reasons.review(agentName(target.agent));
    const route = this.deps.router.finish(reviewer, { ...heuristicAssessment(''), tier, domain, reason }, ctx, 'system', true);
    const last = this.conversation.messages.length - 1;
    try {
      const msg = await this.dispatch({
        route,
        kind: 'review',
        predict: true,
        replyTo: target.id,
        contextUntil: last,
        seenAfter: last,
        excludeIds: [target.id],
        task: reviewTask(target, question, own),
        ...(picked ? { picked: true } : { failover: { prefs, exclude: [target.agent] } }),
      });
      await this.relay([msg], prefs);
    } finally {
      this.settle();
    }
  }

  /** The original author addresses a review. */
  async fix(reviewId: string, prefs: Prefs): Promise<void> {
    const review = this.find(reviewId);
    const target = this.find(review?.replyTo ?? '');
    if (!review?.agent || !target?.agent) return;
    const ctx = this.routeContext(prefs, this.conversation.messages.length);
    if (!this.deps.available().includes(target.agent)) {
      this.cannotRun(target.agent, review.id);
      return this.settle();
    }
    if (!this.mayWork(target.agent, prefs.autonomy, review.id)) return this.settle();
    const route = this.deps.router.forAgent(target.agent, '', ctx, target.route?.tier ?? 'standard');
    route.reason = t().reasons.fix(agentName(review.agent));
    route.domain = target.route?.domain ?? route.domain;
    const last = this.conversation.messages.length - 1;
    try {
      const msg = await this.dispatch({
        route,
        kind: 'fix',
        predict: true,
        replyTo: review.id,
        contextUntil: last,
        seenAfter: last,
        excludeIds: [review.id],
        task: prompts().fix(agentName(review.agent), messageText(review)),
      });
      await this.relay([msg], prefs);
    } finally {
      this.settle();
    }
  }

  /**
   * Same agent again: one tier up ("Stronger"), or the same tier after a failure. An agent out of quota hands
   * the run to a colleague, except in discussions, where each agent speaks for itself.
   */
  async rerun(messageId: string, prefs: Prefs, stronger: boolean): Promise<void> {
    const target = this.find(messageId);
    if (!target?.agent || target.command || target.answering) return;
    const question = this.find(target.replyTo ?? '');
    if (target.kind === 'synthesis') {
      // A summary is rebuilt from its round: one-shot, with today's discussion permissions, not the panel's.
      if (!question || !target.round) return;
      // The latest answer of each participant: a stronger rerun leaves two in the round.
      const answers = [
        ...new Map(
          this.conversation.messages.filter((m) => m.round === target.round && m.kind !== 'synthesis' && m.status === 'done' && m.agent).map((m) => [m.agent, m]),
        ).values(),
      ];
      try {
        return await this.synthesize(target.round, question, answers, prefs);
      } finally {
        this.settle();
      }
    }
    // A run the CEO stopped, or a crash cut off (P01S13), is carried on, not redone as if it had failed (P01S14).
    const stopped = retryAfter(target);
    if (target.kind === 'plan') {
      // A failed or stopped plan: plan (and execute) again — from the CEO's message, or the next iteration after a check.
      const goal = this.find(target.goal ?? '') ?? question;
      if (question?.kind === 'report') return this.continueTeam(question.id, prefs, stopped);
      if (!goal) return;
      try {
        return await this.teamwork(messageText(goal), goal, this.healthy(this.deps.available()), prefs, undefined, false, undefined, stopped);
      } finally {
        this.settle();
      }
    }
    const current = target.route?.tier ?? 'standard';
    // Everything follows the settings as they are now: lowering them applies to reruns of earlier answers too. What was
    // read with somebody's work gets no more than that work had.
    const access = target.side || target.kind === 'review' ? 'readonly'
      : target.kind === 'brainstorm' || target.kind === 'debate' ? this.discussionAutonomy()
      : target.readAhead && target.route ? lower(target.route.autonomy, prefs.autonomy)
      : prefs.autonomy;
    const ctx = this.routeContext(prefs, this.conversation.messages.length, access);
    const domain = target.route?.domain ?? 'other';
    let agent = target.agent;
    let from: AgentId | undefined;
    // A picked reviewer, or an agent hand-picked for its role (P01S08), stays: if they can't run, the CEO picks again.
    if (target.picked) {
      const ready = target.kind === 'review' ? this.reviewerReady(agent, target.id) : this.roleReady(agent, roleOfKind(target.kind), [access], target.id);
      if (!ready) return this.settle();
    }
    const personal = target.kind === 'brainstorm' || target.kind === 'debate' || target.kind === 'fix' || !!target.picked;
    if (!stronger && !personal && (this.exhausted(agent) || !ctx.available.includes(agent))) {
      // A review is never handed to the author of the work under review.
      const exclude = [agent, ...(target.kind === 'review' && question?.agent ? [question.agent] : [])];
      const other = this.fallbackAgent(domain, exclude, ctx);
      if (other) [from, agent] = [agent, other];
    }
    if (!ctx.available.includes(agent)) {
      if (this.deps.excluded?.().includes(agent)) {
        this.cannotRun(agent, target.id);
        this.settle();
      } else if (this.deps.available().includes(agent) && !this.mayWork(agent, access, target.id)) this.settle();
      return;
    }
    const planTask = target.taskId ? question?.plan?.find((t) => t.id === target.taskId) : undefined;
    // The lead chose the model for its first agent: whoever takes over gets their own.
    const taskModel = from ? undefined : planTask?.model;
    const route = this.deps.router.forAgent(agent, '', { ...ctx, taskModel }, stronger ? bumpTier(current) : current);
    const barred = from && this.deps.available().includes(from) && this.barred(from, access);
    route.reason = from ? (barred ? t().reasons.standIn : t().reasons.takeover)(agentName(from)) : stronger ? t().reasons.stronger : stopped ? t().reasons[stopped] : t().reasons.retry;
    route.domain = domain;
    const last = this.conversation.messages.length - 1;
    const instruction = from && WORK_KINDS.has(target.kind) ? (barred ? prompts().standIn : prompts().takeover)(agentName(from)) : stronger ? prompts().stronger : stopped ? prompts()[stopped] : prompts().retry;
    // A review is redone as a review: of the same answer, by whoever runs it now.
    const reviewed = target.kind === 'review' && question?.agent ? question : undefined;
    const brief = reviewed
      ? reviewTask(reviewed, this.find(reviewed.replyTo ?? ''), agent === reviewed.agent)
      : target.prompt ?? (question ? prompts().taskQuote(messageText(question)) : '');
    if (planTask) {
      planTask.status = 'running';
      if (from) Object.assign(planTask, { agent, model: undefined });
    }
    try {
      const run = this.dispatch({
        route,
        kind: target.kind ?? 'answer',
        predict: true,
        replyTo: target.replyTo,
        round: target.round,
        subtitle: target.subtitle,
        taskId: target.taskId,
        goal: target.goal,
        iteration: target.iteration,
        prompt: target.prompt,
        picked: target.picked,
        contextUntil: last,
        seenAfter: last,
        task: [instruction, brief].join('\n'),
        side: target.side,
      });
      const msg = await (target.side ? this.side(agent, run) : run);
      if (planTask) {
        planTask.messageId = msg.id;
        planTask.status = taskStatus(msg);
      }
      if (msg.kind === 'report') this.takePlan(msg, { ...ctx, available: this.able(this.deps.available(), prefs.autonomy) });
      else if (!msg.side) await this.relay([msg], prefs);
    } finally {
      this.settle();
    }
  }

  /** Another discussion round on a brainstorm: everyone critiques everyone, then a fresh synthesis. */
  async debate(roundId: string, prefs: Prefs): Promise<void> {
    const conv = this.conversation;
    const roundMsgs = conv.messages.filter((m) => m.round === roundId);
    const question = this.find(roundMsgs[0]?.replyTo ?? '');
    const available = this.deps.available();
    const spoke = [...new Set(roundMsgs.filter((m) => m.kind !== 'synthesis' && m.status === 'done' && m.agent).map((m) => m.agent!))].filter(
      (a) => available.includes(a) && !this.exhausted(a),
    );
    if (!question || spoke.length < 2) return;
    const team = spoke.filter((a) => this.mayWork(a, this.discussionAutonomy(), roundMsgs.at(-1)!.id));
    if (team.length < 2) return this.settle();

    const round = randomUUID();
    const ctx = this.routeContext(prefs, conv.messages.length);
    const tier = discussionTier(messageText(question), prefs.profile);
    const last = conv.messages.length - 1;
    try {
      const answers = await Promise.all(
        team.map((agent) =>
          this.dispatch({
            route: this.deps.router.finish(agent, { ...heuristicAssessment(''), tier, reason: t().reasons.debate }, { ...ctx, autonomy: this.discussionAutonomy() }, 'system', true),
            kind: 'debate',
            round,
            replyTo: question.id,
            contextUntil: last,
            seenAfter: last,
            task: prompts().debate(messageText(question), this.discussionAutonomy()),
          }),
        ),
      );
      await this.synthesize(round, question, answers, prefs);
    } finally {
      this.settle();
    }
  }

  // ---------- Modes ----------

  /** Read-only unless the CEO's settings allow discussions more. */
  private discussionAutonomy(): Autonomy {
    return this.deps.discussionAutonomy?.() ?? 'readonly';
  }

  /** `scope`: a message sent ahead (P01S04) — the summary stays with its recipients. */
  private async brainstorm(text: string, user: ChatMessage, team: AgentId[], prefs: Prefs, scope?: AgentId[]): Promise<void> {
    const round = randomUUID();
    const userIdx = this.conversation.messages.indexOf(user);
    const ctx = this.routeContext(prefs, userIdx);
    const h = heuristicAssessment(text);
    const tier = discussionTier(text, prefs.profile);

    const answers = await Promise.all(
      team.map((agent) =>
        this.dispatch({
          route: this.deps.router.finish(agent, { ...h, tier, reason: t().reasons.brainstorm }, { ...ctx, autonomy: this.discussionAutonomy() }, 'system', true),
          kind: 'brainstorm', source: user,
          round,
          replyTo: user.id,
          contextUntil: userIdx - 1,
          seenAfter: userIdx,
          task: prompts().brainstorm(text, this.discussionAutonomy()),
        }),
      ),
    );
    await this.synthesize(round, user, answers, prefs, scope);
  }

  /** `scope`: the moderator, and whoever takes over from them, come from these agents (still in the chat). */
  private async synthesize(round: string, question: ChatMessage, answers: ChatMessage[], prefs: Prefs, scope?: AgentId[]): Promise<void> {
    if (answers.some((m) => this.halted.has(m))) return;
    const ok = answers.filter((m) => m.status === 'done' && messageText(m));
    if (ok.length < 2 || this.halting) return;
    const ctx = this.routeContext(prefs, this.conversation.messages.length, this.discussionAutonomy());
    const pool = scope ? ctx.available.filter((a) => scope.includes(a)) : ctx.available;
    // A hand-picked moderator who can't sum up now leaves the answers as they are (P01S08); nobody else sums up.
    // A discussion the CEO addressed to some agents only is theirs: the moderator must be one of them.
    const picked = pickedFor(prefs, 'moderator');
    const named = parseMentions(messageText(question), this.deps.fromPhone?.());
    const addressed = !named.all && named.agents.length >= 2 ? named.agents : undefined;
    if (picked && !this.roleReady(picked, 'moderator', this.accessOf('moderator', prefs), ok[ok.length - 1].id, scope ?? addressed)) return;
    const moderator = picked ?? this.deps.router.pickAgent({ domain: 'planning' }, { ...ctx, available: pool, manual: this.manual(pool, scope ?? prefs.agents), busy: new Set() });
    if (!moderator) return;
    const tier = discussionTier(messageText(question), prefs.profile);
    const last = this.conversation.messages.length - 1;
    await this.dispatch({
      route: this.deps.router.finish(moderator, { ...heuristicAssessment(''), tier, reason: t().reasons.synthesis }, ctx, 'system', true),
      kind: 'synthesis',
      predict: true,
      round,
      replyTo: question.id,
      contextUntil: last,
      seenAfter: last,
      ephemeral: true,
      ...(picked ? { picked: true } : { failover: { prefs, ...(scope && { exclude: AGENT_IDS.filter((a) => !scope.includes(a)) }) } }),
      task:
        prompts().synthesis(
          messageText(question),
          ok.map((m) => `\n### ${agentName(m.agent!)}\n${truncate(messageText(m), 6000)}`).join('\n'),
          userName(),
        ) + this.customCheck(ok),
    });
  }

  /**
   * Team mode: the lead plans and assigns tasks by strengths; the team executes them (different agents in
   * parallel, each agent's own tasks in turn, dependencies first); the lead checks the result. With autopilot
   * the check also plans the next iteration, until the goal is reached or the CEO is needed.
   */
  private async teamwork(
    text: string,
    user: ChatMessage,
    team: AgentId[],
    prefs: Prefs,
    routed?: { placeholder: ChatMessage; route: RouteInfo },
    /** A message sent ahead (P01S04): whoever takes the plan over comes from `team` too. */
    scoped = false,
    /** The agents the CEO's message named, when they make up the team. */
    named?: AgentId[],
    /** Planning again after the CEO stopped the lead (P01S14), or a crash cut it off: the lead is told so. */
    afterStop?: RetryAfter,
  ): Promise<void> {
    const userIdx = this.conversation.messages.indexOf(user);
    // The lead plans read-only and the others work with the chat's access: not everyone can do both (P01S32C02 D9).
    const planners = this.able(team, 'readonly');
    const workers = this.able(team, prefs.autonomy);
    // A team the CEO named only of members that wait to be named may be led by one of them.
    const manual = this.manual(team, named ?? prefs.agents);
    const ctx = { ...this.routeContext(prefs, userIdx), available: workers, manual };
    // A hand-picked lead plans, or nobody does (P01S08): the work waits for the CEO to pick again.
    const picked = pickedFor(prefs, 'lead');
    const ready = this.teamReady(team, prefs, user.id) && (!picked || this.roleReady(picked, 'lead', this.accessOf('lead', prefs), user.id, team));
    const lead = ready ? (picked ?? this.leadFor({ ...ctx, available: planners })) : undefined;
    if (!lead) {
      if (ready) this.allWait(prefs, planners, user.id);
      // The router's bubble would wait for a plan that isn't coming.
      const bubble = routed ? this.conversation.messages.indexOf(routed.placeholder) : -1;
      if (bubble >= 0) this.conversation.messages.splice(bubble, 1);
      return;
    }

    const assessed = routed?.route.tier ?? heuristicAssessment(text).tier;
    const reason = afterStop ? t().reasons[afterStop] : routed ? t().reasons.teamTask(routed.route.reason) : t().reasons.leadPlan;
    const plan = await this.dispatch({
      route: this.deps.router.finish(
        lead,
        { ...heuristicAssessment(text), tier: clampTier(assessed, 'standard', 'hard'), domain: 'planning', reason },
        { ...ctx, autonomy: 'readonly' },
        routed?.route.via ?? 'system',
      ),
      kind: 'plan', source: afterStop ? undefined : user,
      replyTo: user.id,
      goal: user.id,
      iteration: 1,
      contextUntil: userIdx - 1,
      seenAfter: userIdx,
      task: (afterStop ? `${prompts()[afterStop]}\n\n` : '') + prompts().lead(text, this.deps.router.roster(ctx)),
      message: routed?.placeholder,
      ...(picked ? { picked: true } : { failover: { prefs, ...(scoped && { exclude: AGENT_IDS.filter((a) => !team.includes(a)) }) } }),
    });
    const tasks = this.takePlan(plan, this.stillIn(ctx));
    if (this.cutShort(plan)) return stopTasks(tasks);
    // A colleague may have taken the plan over from a lead out of quota.
    if (tasks?.length) await this.teamLoop(plan, tasks, user, plan.agent ?? lead, prefs, 1);
  }

  /** "Another iteration" under the lead's check: run the plan it already made, or plan the next step. */
  async continueTeam(reportId: string, prefs: Prefs, afterStop?: RetryAfter): Promise<void> {
    const report = this.find(reportId);
    const goal = this.find(report?.goal ?? '');
    if (!report || !goal) return;
    const team = this.healthy(this.deps.available(), report.id);
    const workers = this.able(team, prefs.autonomy);
    const ctx = { ...this.routeContext(prefs, this.conversation.messages.length), available: workers, manual: this.manual(team, prefs.agents) };
    const planned = !!report.plan?.length && report.plan.every((t) => t.status === 'pending');
    // Another iteration is a new request from the CEO: it takes the lead picked now (P01S08).
    const picked = pickedFor(prefs, 'lead');
    if (!this.teamReady(team, prefs, report.id, planned)) return this.settle();
    if (picked && !this.roleReady(picked, 'lead', planned ? [prefs.autonomy] : this.accessOf('lead', prefs), report.id)) return this.settle();
    const lead = picked ?? this.leadFor(planned ? ctx : { ...ctx, available: this.able(team, 'readonly') }, report.agent);
    if (!lead) return;
    const iteration = (report.iteration ?? 1) + 1;
    try {
      if (planned && report.plan) {
        // The chat's members, or what they may do, can have changed since the lead planned: others take their tasks.
        const available = this.able(this.deps.available(), prefs.autonomy);
        for (const task of report.plan) {
          if (available.includes(task.agent)) continue;
          const agent = this.fallbackAgent(task.domain, [task.agent], ctx);
          if (agent) Object.assign(task, { agent, model: undefined });
        }
        return await this.teamLoop(report, report.plan, goal, lead, prefs, iteration);
      }
      const last = this.conversation.messages.length - 1;
      const plan = await this.dispatch({
        route: this.deps.router.finish(
          lead,
          {
            ...heuristicAssessment(''),
            tier: 'standard',
            domain: 'planning',
            reason: afterStop ? t().reasons[afterStop] : t().reasons.leadIterationPlan(iteration),
          },
          { ...ctx, autonomy: 'readonly' },
          'system',
        ),
        kind: 'plan',
        replyTo: report.id,
        goal: goal.id,
        iteration,
        contextUntil: last,
        seenAfter: last,
        task: (afterStop ? `${prompts()[afterStop]}\n\n` : '') + prompts().nextPlan(truncate(messageText(goal), 4000), iteration, this.deps.router.roster(ctx)),
        ...(picked ? { picked: true } : { failover: { prefs } }),
      });
      const tasks = this.takePlan(plan, this.stillIn(ctx));
      if (this.cutShort(plan)) return stopTasks(tasks);
      if (tasks?.length) await this.teamLoop(plan, tasks, goal, plan.agent ?? lead, prefs, iteration);
    } finally {
      this.settle();
    }
  }

  /** The same lead across iterations unless its quota runs low; otherwise the best planner available. */
  private leadFor(ctx: RouteContext, prefer?: AgentId): AgentId | undefined {
    if (prefer && ctx.available.includes(prefer) && quotaPenalty(ctx.limits[prefer]) < 3) return prefer;
    return this.deps.router.pickAgent({ domain: 'planning' }, { ...ctx, busy: new Set() });
  }

  /** What a lead wrote, blocks included: they leave the chat as its run ends, before anything acts on them. */
  private readonly leadTexts = new WeakMap<ChatMessage, string>();

  /** Reads the lead's blocks (plan, verdict) and attaches the tasks. */
  private takePlan(msg: ChatMessage, ctx: RouteContext): PlanTask[] | undefined {
    if (msg.status !== 'done') return undefined;
    const raw = this.leadTexts.get(msg) ?? messageText(msg);
    const tasks = parsePlan(raw, (domain, wanted) => {
      const ok = (id: string): id is AgentId => ctx.available.includes(id as AgentId) && quotaPenalty(ctx.limits[id as AgentId]) < 100;
      return wanted && ok(wanted) ? wanted : this.deps.router.pickAgent({ domain }, { ...ctx, busy: new Set() });
    });
    const status = parseStatus(raw);
    const a = addressed();
    // The badge keeps how the user was addressed when it was written: a title picked later doesn't rewrite old reports.
    if (status) msg.teamStatus = a.kind === 'default' ? status : { ...status, who: a.kind === 'named' ? a.text : '' };
    if (tasks?.length) msg.plan = tasks;
    else if (!tasks && raw.includes('```team-plan')) this.notice(t().notices.planUnparsed(msg.kind === 'plan'), msg.id);
    this.deps.onChange();
    return tasks;
  }

  /** Executes a plan, lets the lead check it, and with autopilot keeps going while the lead says «continue». */
  private async teamLoop(planMsg: ChatMessage, tasks: PlanTask[], goal: ChatMessage, lead: AgentId, prefs: Prefs, iteration: number): Promise<void> {
    if (this.job?.stopped) return stopTasks(tasks);
    const ac = this.track(planMsg.id); // keeps the team "running" and lets Stop cancel tasks not started yet
    const max = Math.max(1, this.deps.maxIterations());
    try {
      for (;;) {
        await this.runPlan(planMsg, tasks, lead, prefs, ac.signal, iteration, goal.id);
        if (ac.signal.aborted) return;
        if (!tasks.some((t) => t.status === 'done')) {
          this.notice(t().notices.noTaskDone, planMsg.id);
          return;
        }

        const team = this.healthy(this.deps.available());
        const workers = this.able(team, prefs.autonomy);
        const ctx = { ...this.routeContext(prefs, this.conversation.messages.length), available: workers, manual: this.manual(team, prefs.agents) };
        const mayPlan = prefs.autopilot && iteration < max;
        const last = this.settledUntil();
        const done = tasks.map((task) => task.status === 'done' && task.messageId && this.find(task.messageId)).filter((m): m is ChatMessage => !!m);
        const prompt = reportTask(messageText(goal), tasks, iteration, mayPlan ? this.deps.router.roster(ctx) : undefined) + this.customCheck(done);
        const notices = t().notices;
        // The hand-picked lead checks the work; if they can't, the done tasks stay and the CEO picks again (P01S08).
        const picked = pickedFor(prefs, 'lead');
        if (picked && !this.roleReady(picked, 'lead', [prefs.autonomy], planMsg.id)) return;
        const checker = picked ?? this.leadFor(ctx, lead) ?? (this.barred(lead, prefs.autonomy) ? workers[0] : undefined) ?? lead;
        // A lead answering a side question meanwhile (P01S04) finishes that first: one run at a time.
        await this.sideRuns.get(checker);
        if (ac.signal.aborted) return;
        const report = await this.dispatch({
          route: this.deps.router.finish(
            checker,
            { ...heuristicAssessment(''), tier: discussionTier(messageText(goal), prefs.profile), domain: 'planning', reason: t().reasons.leadCheck(iteration) },
            ctx,
            'system',
            true,
          ),
          kind: 'report',
          predict: true,
          replyTo: planMsg.id,
          goal: goal.id,
          iteration,
          contextUntil: last,
          seenAfter: last,
          task: prompt,
          prompt,
          ...(picked ? { picked: true } : { failover: { prefs } }),
        });
        if (report.status !== 'done' || ac.signal.aborted) return;
        const next = this.takePlan(report, this.stillIn(ctx));
        if (report.teamStatus?.status !== 'continue' || !prefs.autopilot) return;

        const stop = (why: string) => this.notice(notices.autopilotStopped(why), report.id);
        // A task stopped on its own would be planned again: the CEO says when to go on (P01S25).
        if ([report, ...tasks.map((task) => this.find(task.messageId ?? ''))].some((m) => m && this.dropped.has(m))) return stop(notices.stopByHand);
        if (iteration >= max) return stop(notices.stopIterations(max));
        if (this.deps.hasQueued()) return stop(notices.stopQueued);
        if (team.every((a) => effectiveUsage(ctx.limits[a]) >= 90)) return stop(notices.stopQuota);
        if (!next?.length) return stop(notices.stopNoPlan);

        planMsg = report;
        tasks = next;
        lead = report.agent ?? lead;
        iteration++;
        this.controllers.set(ac, planMsg.id);
      }
    } finally {
      this.controllers.delete(ac);
      for (const t of tasks) if (t.status === 'running') t.status = 'stopped';
      if (ac.signal.aborted) for (const t of tasks) if (t.status === 'pending') t.status = 'stopped';
      this.deps.onChange();
    }
  }

  private async runPlan(
    plan: ChatMessage,
    tasks: PlanTask[],
    lead: AgentId,
    prefs: Prefs,
    signal: AbortSignal,
    iteration: number,
    goalId: string,
  ): Promise<void> {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const failed = (t: PlanTask) => t.status === 'error' || t.status === 'stopped' || t.status === 'skipped';
    const active = new Map<string, Promise<void>>();
    const { reasons } = t();
    const iterationLabel = iteration > 1 ? `${t().iteration(iteration)} · ` : '';

    const run = async (t: PlanTask) => {
      const n = tasks.indexOf(t) + 1;
      const ctx = this.routeContext(prefs, this.conversation.messages.length);
      const route = this.deps.router.finish(
        t.agent,
        {
          ...heuristicAssessment(''),
          tier: t.tier,
          domain: t.domain,
          reason: t.takeoverFrom ? reasons.takeover(agentName(t.takeoverFrom)) : reasons.planTask(n, tasks.length, agentName(lead)),
        },
        { ...ctx, taskModel: t.model },
        'system',
      );
      const last = this.settledUntil();
      const brief = prompts().taskBrief(n, tasks.length, agentName(lead), t.title, t.task, t.scope);
      const prompt = t.takeoverFrom ? `${prompts().takeover(agentName(t.takeoverFrom))}\n\n${brief}` : brief;
      const msg = this.add({ role: 'agent', parts: [], status: 'streaming' });
      t.messageId = msg.id;
      await this.dispatch({
        route,
        kind: 'task',
        replyTo: plan.id,
        goal: goalId,
        iteration,
        taskId: t.id,
        subtitle: `${iterationLabel}${n}/${tasks.length} · ${t.title}`,
        contextUntil: last,
        seenAfter: last,
        task: prompt,
        prompt,
        message: msg,
      });
      t.status = taskStatus(msg);
      if (!this.job?.once && msg.outOfQuota && !this.localReplies.has(msg) && !signal.aborted) this.reassign(t, prefs, msg);
      this.deps.onSettled(this.conversation); // persist progress: team runs can take hours
    };

    for (;;) {
      if (signal.aborted) return;
      // An agent out of quota, or that can't work with this access any more, won't get through its queue: colleagues take
      // its tasks.
      for (const t of tasks) if (t.status === 'pending' && (this.exhausted(t.agent) || this.barred(t.agent, prefs.autonomy))) {
        if (this.job?.once) t.status = 'error';
        else this.reassign(t, prefs);
      }
      for (const t of tasks) if (t.status === 'pending' && t.dependsOn.some((d) => failed(byId.get(d)!))) t.status = 'skipped';
      // One task per agent at a time: each agent has a single native session.
      const busy = new Set(tasks.filter((t) => t.status === 'running').map((t) => t.agent));
      // Nor next to a side answer of theirs, or the follow-ups read after it (P01S04): their task waits for it.
      const aside = new Set<Promise<ChatMessage>>();
      for (const t of tasks) {
        if (t.status !== 'pending' || busy.has(t.agent) || !t.dependsOn.every((d) => byId.get(d)!.status === 'done')) continue;
        const side = this.sideRuns.get(t.agent);
        if (side) {
          aside.add(side);
          continue;
        }
        busy.add(t.agent);
        t.status = 'running';
        active.set(t.id, run(t).finally(() => active.delete(t.id)));
      }
      this.deps.onChange();
      if (!active.size && !aside.size) break;
      await Promise.race([...active.values(), ...aside]);
    }
    // Whatever is still pending waits on a dependency cycle.
    for (const t of tasks) if (t.status === 'pending') t.status = 'skipped';
  }

  // ---------- Handoffs ----------

  /**
   * An agent that addresses a colleague with @name hands them the turn: the colleague gets the message and
   * answers next, and may hand the turn on. A wait in the desktop queue preserves the remaining rounds.
   */
  private async relay(replies: ChatMessage[], prefs: Prefs, startRound = 0): Promise<void> {
    const max = this.deps.maxHandoffs();
    // Stopped while the follow-ups sent ahead to one of them were read (P01S04 D6): nobody takes the turn.
    if (this.job?.stopped || this.halting || max <= 0 && !this.job?.ordered || replies.some((m) => this.halted.has(m))) return;
    const ac = this.track(); // keeps the chat "running" between rounds and lets Stop end the relay
    try {
      for (let round = startRound; ; round++) {
        const asks = this.handoffs(this.andReadReplies(replies), prefs.autonomy);
        if (this.job?.stopped || !asks.size || ac.signal.aborted || this.halting) return;
        const notices = t().notices;
        const waiting = [...asks].map(([agent, from]) => notices.calledBy(agentName(agent), senders(from))).join(', ');
        const anchor = replies[replies.length - 1].id;
        if (round >= max) {
          if (this.job?.ordered) this.job.missedHandoff = true;
          return this.notice(notices.handoffLimit(max, waiting), anchor);
        }
        // Keep the original replies and round budget. A queued handoff is never sent as a user prompt.
        const enqueue = this.job ? undefined : this.deps.enqueueHandoff;
        if (enqueue && !this.deps.fromPhone?.() && (this.deps.hasQueued() || this.holding || [...asks.keys()].some((id) => this.sideRuns.has(id)))) {
          for (const [agent, from] of asks) {
            const label = notices.calledBy(agentName(agent), senders(from));
            enqueue(label, agent, async (current) => {
              try {
                if (!this.deps.available().includes(agent) || this.exhausted(agent)) return this.notice(notices.noHandoff(label), anchor);
                // Neither a later permission change nor an earlier full-access task can escalate the queued request.
                const safe = { ...prefs, autonomy: lower(current.autonomy, prefs.autonomy) };
                if (!this.mayWork(agent, safe.autonomy, anchor)) return;
                const reply = await this.handoff(agent, from, safe);
                await this.relay([reply], safe, round + 1);
              } finally {
                this.settle();
              }
            });
          }
          return;
        }
        // Telegram keeps its existing wait and deferral rules.
        if (!enqueue || this.deps.fromPhone?.()) {
          await Promise.all([...asks.keys()].map((agent) => this.sideRuns.get(agent)));
          if (ac.signal.aborted) return;
          if (this.deps.hasQueued()) {
            if (this.job?.ordered) this.job.missedHandoff = true;
            return this.notice(notices.handoffDeferred(waiting), anchor);
          }
        }
        replies = await Promise.all([...asks].map(([agent, from]) => this.handoff(agent, from, prefs)));
      }
    } finally {
      this.controllers.delete(ac);
    }
  }

  /** Stopped, or stopped while what was sent ahead to it was read: what it would have started doesn't start. */
  private cutShort(m: ChatMessage): boolean {
    return this.halted.has(m) || this.dropped.has(m);
  }

  /**
   * Replies with the answers given right after them to what was sent ahead meanwhile (P01S04 D6): those hand on too.
   * Without those cut short: each reply counts for itself, in parallel or along a chain of handoffs.
   */
  private andReadReplies(replies: ChatMessage[]): ChatMessage[] {
    return replies.flatMap((m) => {
      const next = this.readReplies.get(m);
      return [...(this.cutShort(m) ? [] : [m]), ...(next ? this.andReadReplies([next]) : [])];
    });
  }

  /** Colleagues addressed in these replies who haven't seen them yet, each with the replies that address them. */
  private handoffs(replies: ChatMessage[], access: Autonomy): Map<AgentId, ChatMessage[]> {
    const msgs = this.conversation.messages;
    const available = this.deps.available();
    const leftOut = this.deps.excluded?.() ?? [];
    const busy = this.busyAgents(false);
    const asks = new Map<AgentId, ChatMessage[]>();
    const skipped = new Set<AgentId>();
    for (const m of replies) {
      if (m.status !== 'done' || !m.agent || !HANDOFF_KINDS.has(m.kind) || this.localReplies.has(m)) continue;
      const { agents, all } = handoffMentions(messageText(m), this.deps.fromPhone?.());
      for (const agent of all ? AGENT_IDS : agents) {
        if (agent === m.agent || (all && !available.includes(agent))) continue;
        if (!available.includes(agent) || busy.has(agent) || this.exhausted(agent) || this.barred(agent, access)) {
          skipped.add(agent);
          continue;
        }
        if ((this.conversation.sessions[agent]?.seen ?? -1) >= msgs.indexOf(m)) continue;
        asks.set(agent, [...(asks.get(agent) ?? []), m]);
      }
    }
    if (skipped.size) {
      // A delivery before a requested review cannot release the peer if the review never ran.
      if (this.job?.ordered) this.job.missedHandoff = true;
      const notices = t().notices;
      const list = [...skipped]
        .map((a) => `${agentName(a)}${leftOut.includes(a) ? notices.leftOut : busy.has(a) ? notices.busy : this.exhausted(a) ? notices.outOfQuota(formatReset(this.exhausted(a))) : this.barred(a, access) ? ` (${this.lacks(a, access)})` : ''}`)
        .join(', ');
      this.notice(notices.noHandoff(list), replies[replies.length - 1].id, this.toRecheck([...skipped], access));
    }
    return asks;
  }

  private handoff(agent: AgentId, from: ChatMessage[], prefs: Prefs): Promise<ChatMessage> {
    const last = this.settledUntil();
    const ctx = this.routeContext(prefs, last + 1);
    // The request keeps the level of the work it continues: the caller's and the agent's own.
    const floor = highestTier([this.lastTier(agent, last + 1), ...from.map((m) => m.route?.tier)]);
    const asked = from.map((m) => addressedTo(messageText(m), agent, this.deps.fromPhone?.())).join('\n\n');
    const route = this.deps.router.forAgent(agent, asked, ctx, undefined, floor);
    route.reason = t().reasons.askedBy(senders(from));
    const prompt = handoffTask(from);
    this.deps.log.info(`handoff: ${from.map((m) => m.agent).join(', ')} → ${agent} (${route.tier})`);
    // Only a direct desktop turn without the tool may pass its source, and only one hop.
    const source = from.length === 1 ? this.transfer.get(from[0]) : undefined;
    return this.dispatch({
      source, relayed: true,
      route,
      kind: 'answer',
      replyTo: from[0].id,
      subtitle: route.reason,
      predict: true,
      contextUntil: last,
      seenAfter: last,
      excludeIds: from.map((m) => m.id),
      task: prompt,
      prompt,
    });
  }

  // ---------- Execution ----------

  /**
   * Whether this run is asked to name the chat's work (P01S34 D3). Runs that answer the user, plus the lead's plan: it
   * comes long before the report that ends the round. A discussion is named in its summary, or a chat opened with @all
   * would never have a name; what its moderator is told after it is a one-off like the opinions before it. Work sent from
   * the phone goes without, like everything there about numbers and names.
   */
  private naming(o: DispatchOpts): NamingAsk | undefined {
    const names = o.kind === 'plan' || (o.predict && (o.kind === 'answer' || o.kind === 'report' || o.kind === 'synthesis'));
    const oneOff = o.ephemeral && o.kind !== 'synthesis';
    return names && !oneOff && !o.side && !o.native && !o.answering && !this.deps.fromPhone?.() ? namingAsk(this.conversation) : undefined;
  }

  private async dispatch(o: DispatchOpts): Promise<ChatMessage> {
    const { route } = o;
    const conv = this.conversation;
    const job = o.side || o.answering ? undefined : this.job;
    const naming = job ? undefined : this.naming(o);
    const run = job && { id: job.job, role: job.role };
    const id = job && !conv.messages.some(m => m.id === job.message) ? job.message : undefined;
    const msg = o.message ?? this.add({ role: 'agent', parts: [], status: 'streaming', ...(run && { jobRun: run }) }, id);
    if (o.message && run) msg.jobRun = run;
    if (!job && o.source && !o.source.job && !o.side && !this.deps.fromPhone?.()) this.sources.set(msg, o.source);
    Object.assign(msg, {
      agent: route.agent,
      route,
      kind: o.kind,
      replyTo: o.replyTo,
      round: o.round,
      subtitle: o.subtitle,
      taskId: o.taskId,
      goal: o.goal,
      iteration: o.iteration,
      prompt: o.prompt,
      picked: o.picked,
      side: o.side,
      readAhead: o.readAhead,
      answering: o.answering,
      predict: o.predict,
      naming: naming && chatRound(conv),
      status: 'streaming' as const,
      createdAt: Date.now(),
    });
    this.deps.onChange();

    const ac = this.track(msg.id);
    // The CLI session this run went on with or started: the follow-up to a side answer goes on with it.
    let ran: string | undefined;
    const adapter = this.deps.adapters[route.agent];
    // A turn in this chat's own session can take what is sent ahead mid-turn (P01S04C03); a one-shot call or a side
    // answer reads it after, as before. Not a side answer that may wait for its timers for hours (P01S31).
    const inbox: RunInbox | undefined = o.ephemeral || (o.side && !adapter.inputKeepsTimers) ? undefined : {};
    if (inbox) this.inboxes.set(msg.id, inbox);
    const eligible = acceptsQuestions(o) && !this.deps.fromPhone?.() && inbox;
    const asks = eligible ? adapter.userQuestions?.(route.autonomy) : undefined;
    // A teammate waits for this answer, so it can't turn into a question to the user.
    const local = asks === 'text' && !o.answering;
    const { names: tools, hand } = this.jobTools(route.agent);
    const readonly = shownAutonomy(this.deps.currentPrefs?.() ?? { mode: 'auto', autonomy: route.autonomy },
      this.deps.discussionAutonomy?.()) === 'readonly';
    if (job?.stopped) ac.abort();
    // Bind the oldest item for each destination to this turn. A stale answer or
    // double click must not release the next item after the first was cancelled.
    const schedule = this.deps.scheduled;
    const canRelease = () => !o.side && !o.answering && (job ? job.role === 'last' :
      !!this.sources.get(msg) || o.relayed || o.kind === 'report' || msg.parts.some(p => p.type === 'wake'));
    // An answer can release only its own follow-up, even if an older job for the same chat is waiting.
    const pending = schedule && eligible && hand && canRelease() ?
      (await schedule.list(conv).catch(() => [])).filter(j => !job?.afterQuestion || j.from.message === job.replyTo) : [];
    const member = eligible && this.canAskMembers(route.agent) && o.kind !== 'review' ?
      this.members.open(route.agent, msg, eligible, ac.signal, async (name, args) => {
        const source = this.sources.get(msg);
        if (tools.includes(name) && !ac.signal.aborted && this.conversation === conv && !this.deps.fromPhone?.()) {
          if (name === 'hand_over' && args && typeof args === 'object' && 'start' in args) {
            if (!schedule || !canRelease() || args.start === false && (!source || o.relayed))
              return { error: 'Cannot release or cancel work from this turn.' };
            // A timer resumes the original CLI without a second dispatch.
            const chat = (args as { chat?: unknown }).chat;
            const woke = msg.parts.some(p => p.type === 'wake');
            let item = (woke ? await schedule.list(conv) : pending).find(j => j.to.number === chat);
            // A single turn can line up and finish the work. Never adopt a concurrent turn's new job.
            if (!item && !woke) item = (await schedule.list(conv)).find(j => j.to.number === chat && j.from.reply === msg.id);
            return item ? schedule.release(msg, item.id, args) : { error: 'No work lined up for that chat.' };
          }
          if (name === 'hand_over' && job && (job.role === 'judge' || job.role === 'weigh') && job.who === route.agent && job.decide)
            return job.decide(args);
          if (name === 'report_back' && job && ['do','talk','on','his','answer','take','mine','nudge'].includes(job.role) && job.who === route.agent && job.report) {
            // A team lead may also run a task. Only a check can speak for the team.
            if (!job.to && o.kind !== 'report') return { error: 'Report only during the final team check.' };
            return job.report(args, msg.id);
          }
          if (name === 'hand_over' && job && job.who === route.agent && ['do','on'].includes(job.role))
            return { error: 'This work is already here. Do it in this chat and report the outcome with report_back.' };
          // Only the original wake may finish a handoff. A relay or a recipient cannot create a chain.
          if (name === 'hand_over' && job?.role === 'last' && job.who === route.agent && msg.id === job.message &&
              (args as { fresh?: unknown } | undefined)?.fresh === true && this.deps.jobs) {
            const original = conv.messages.find(m => m.id === job.replyTo);
            if (original) return this.deps.jobs(msg, original, args, readonly || job.prefs.autonomy === 'readonly');
          }
          if (name === 'hand_over' && !job && source && this.deps.jobs)
            return this.deps.jobs(msg, source, args, readonly, this.sentAt.get(source));
        }
        return { error: 'Unavailable for this turn' };
      }, () => this.sources.get(msg)?.id, () => !job && !!this.sources.get(msg) && tools.includes('hand_over')) : undefined;
    try {
      const peers = member && this.deps.chats ? await this.deps.chats.list(conv.id).catch(() => undefined) : undefined;
      // A CLI that can't go on with a session starts one each time and is shown the chat from the start (P01S32C02 D10).
      let session = o.ephemeral || adapter.forgets?.() ? undefined : o.side ? o.resume : conv.sessions[route.agent];
      for (let attempt = 0; attempt < 2; attempt++) {
        if (ac.signal.aborted) { msg.status = 'stopped'; break; }
        const chats = chatNotice(peers, session?.chats, !!hand);
        const seen = session?.seen ?? -1;
        const ahead = new Set(session?.seenSteers);
        const context = o.ephemeral || o.native || job?.role === 'read' ? '' : this.contextFor(route.agent, seen, o, ahead);
        // A reader sees only a slice of the user's instructions, not the intervening conversation.
        const through = job?.role === 'read' ? seen : Math.max(seen, o.seenAfter);
        const seenSteers = [...ahead].filter((i) => i > through);
        const cursor = { seen: through, ...(seenSteers.length ? { seenSteers } : {}) };
        // The brief only reaches new sessions: one that began under other names hears the new ones once.
        const standing = this.standingInput(route.agent, hand);
        const tag = prompts().userTag;
        const names = rosterKey(undefined, tag);
        // Who to reach by which name: only those in this chat, as the standing rules have it.
        const renamed = session && (session.names ?? rosterKey({})) !== names
          ? prompts().namesChanged(rosterLine(tag, [route.agent, ...standing.team.map((m) => m.id)])) : '';
        // A phone turn omits the desktop-only rules but preserves the version already delivered.
        const rules = this.deps.fromPhone?.() && this.deps.chats && session?.rules === rulesVersion({ ...standing,
          across: this.canAskMembers(route.agent), hand: this.jobTools(route.agent, false).hand }) ? session.rules : rulesVersion(standing);
        const teammates = teamKey(standing.team);
        // A session keeps the standing rules it began with (P01S22 §2): it hears once what changed since. All of them
        // when their version changed, else who the others are now (P01S27 D3). OpenCode reads them anew on every run.
        const news = !session || o.side || adapter.standing?.live ? ''
          : session.rules !== rules ? [standingRules(standing), session.teammates && !standing.team.length && prompts().noTeammates].filter(Boolean).join('\n\n')
          : session.teammates !== teammates ? rosterNotice(standing.team) : '';
        // Only a turn with nothing known to follow it asks for a suggestion (P01S27 D4). A CLI with no place for standing
        // rules hears how to write one only along with the turn that asks.
        const predict = !o.predict ? '' : standing.ruleInTurn ? `${PREDICT_TRIGGER}\n${prompts().predictRule}` : PREDICT_TRIGGER;
        // Worded now, so a run that waits for its CLI says them in the language of the moment it was sent.
        const timers = session ? this.restoredTimers(route.agent, session.id) : [];
        const notes = [timers.length && prompts().timersBack(timers.map((x) => x.id)), o.side && prompts().sideNote, togetherNote(o.parallel), o.followup && prompts().followupNote,
          ...pending.map(j => prompts().jobLater(j.to.number, truncate(j.task, 120))),
          hand && nearLimit(session?.context) && prompts().selfNear,
          job?.role === 'do' && !job.to && prompts().jobTeam]
          .filter((n): n is string => !!n);
        const turn: TurnParts = { renamed, news, chats: chats.text, context, notes, naming: naming && prompts().workName(naming, conv.work?.name ?? ''), predict, task: o.task };
        const req: RunRequest = {
          prompt: turnText(turn),
          turn,
          cwd: this.deps.cwd(),
          model: route.model,
          effort: route.effort,
          autonomy: route.autonomy,
          fromPhone: this.deps.fromPhone?.(),
          shared: () => this.deps.available().some((id) => id !== route.agent),
          sessionTitle: conv.title,
          sessionId: session?.id,
          // A one-shot run has only the rule for suggestions, which a CLI without standing rules hears with the trigger.
          systemPrompt: o.ephemeral ? (standing.ruleInTurn ? undefined : prompts().predictRule) : standingRules(standing),
          ephemeral: o.ephemeral,
          inbox,
          askUser: asks === 'interactive' || local ? this.questions.forRun(msg, ac.signal, () => this.sources.get(msg)) : undefined,
          memberTool: member?.tool, memberTools: tools, once: !!job,
          answering: o.answering,
          native: o.native,
          ...(timers.length && { restoredTimers: timers }),
        };
        // A command goes to the CLI as typed, without anything told along with it. One that opens the session tells it
        // the standing rules only where the CLI takes them apart from the conversation (P01S16C02 D3).
        const told = !o.native ? { names, teammates, rules }
          : session ? { names: session.names, teammates: session.teammates, rules: session.rules }
          : adapter.standing ? { names, teammates, rules } : { names };
        // Whether the CLI took the prompt in. One that failed before that told its session nothing: the session stays as
        // it was, so the next turn brings the same messages again.
        let reached = false;
        let owner = session?.id;
        const current = () => this.conversation === conv && this.deps.adapters[route.agent] === adapter &&
          this.deps.available().includes(route.agent) && conv.sessions[route.agent]?.id === owner;
        const emit = (event: AgentEvent) => {
          // Kept as soon as the CLI names it, not when the run ends: a run cut off by a crash is then carried on by
          // the next prompt in the same session (P01S13).
          // Recorded as at the end of a run: a side answer's session isn't kept, and the context the member card shows
          // stays while the session is the same one (P01S12).
          if (event.kind === 'session') reached = true;
          if (event.kind === 'session' && !o.ephemeral && !o.side &&
              (!local || (current() && (!owner || owner === event.id)))) {
            owner = event.id;
            const context = session?.id === event.id ? session.context : undefined;
            conv.sessions[route.agent] = { id: event.id, ...cursor, ...told, ...(chats.key && { chats: chats.key }), ...(context && { context }) };
          }
          this.apply(msg, event);
        };
        const outcome = local
          ? await runLocalQuestion(adapter, req, emit, ac.signal, current)
          : await adapter.run(req, emit, ac.signal);
        if (job && outcome.unsent && !outcome.ok && !reached && !msg.parts.length) job.unsent = true;
        const missing = (job || hand && this.sources.has(msg)) && inbox?.memberReady && !await inbox.memberReady;
        if (job && job.who === route.agent && missing) job.noTools = true;
        const direct = this.sources.get(msg);
        if (!job && !o.relayed && direct && hand && (!tools.includes('hand_over') || missing))
          this.transfer.set(msg, direct);
        if (local && msg.questions?.length) this.localReplies.add(msg);

        // A stale native session (deleted, other machine): start fresh once.
        // A CLI command belongs to this session: it doesn't move to a new one (P01S16C01).
        const lost = outcome.sessionLost ?? (job
          ? /(?:session|conversation|thread).*(?:not found|missing|invalid|expired)|(?:no such|no|unknown) (?:session|conversation|thread)\b/i
          : /session|conversation|thread|not found|no such/i).test(outcome.error ?? '');
        const stale = !outcome.ok && !outcome.stopped && !o.native && !ac.signal.aborted && !o.answering &&
          !msg.parts.length && !msg.questions?.length && !msg.incoming?.length && lost;
        if (session && stale && !job) {
          this.deps.log.info(`${route.agent}: session ${session.id} unusable (${outcome.error}); starting a new one`);
          if (!o.side) delete conv.sessions[route.agent];
          session = undefined;
          continue;
        }
        ran = outcome.sessionId ?? session?.id;

        // Drop a dead job session for the next request, without replaying this job or storing a stale echoed ID.
        if (session && stale && job && conv.sessions[route.agent]?.id === session.id) {
          delete conv.sessions[route.agent];
        } else if (outcome.sessionId && (reached || outcome.ok) && !o.ephemeral && !o.side && (!local || (current() && (!owner || outcome.sessionId === owner)))) {
          const context = sessionContext(session, outcome);
          conv.sessions[route.agent] = { id: outcome.sessionId, ...cursor, ...told, ...(chats.key && { chats: chats.key }), ...(context && { context }) };
        }
        if (outcome.usage) msg.usage = outcome.usage;
        if (outcome.notice) this.notice(outcome.notice, msg.id);
        if (!msg.parts.some((p) => p.type === 'text') && outcome.text) msg.parts.push({ type: 'text', text: outcome.text });
        if (ac.signal.aborted || outcome.stopped) msg.status = 'stopped';
        else if (outcome.ok) {
          msg.status = 'done';
          if (this.exhausted(route.agent)) this.deps.onExhausted(route.agent, null);
        } else {
          msg.status = 'error';
          msg.error = outcome.error;
          // The run itself may have found out that its CLI has to be checked again.
          const recheck = this.toRecheck([route.agent], route.autonomy);
          if (recheck.length) msg.recheck = recheck;
          const hit = quotaError(outcome.error);
          if (hit) {
            msg.outOfQuota = true;
            this.deps.log.info(`${route.agent}: out of quota until ${new Date(hit.until * 1000).toISOString()}${hit.known ? '' : ' (guessed)'}`);
            this.deps.onExhausted(route.agent, { until: hit.until, ...(!hit.known && { unknown: true as const }), message: truncate(outcome.error ?? '', 300) });
          }
        }
        break;
      }
    } catch (e) {
      msg.status = ac.signal.aborted ? 'stopped' : 'error';
      msg.error = errorText(e);
      this.deps.log.error(`${route.agent} run failed: ${errorText(e)}`);
    } finally {
      member?.close();
      // Messages sent ahead are read before the plan is: by then the reply is out in the panel, on the phone and on disk.
      if (isLead(msg) && msg.status === 'done') this.leadTexts.set(msg, messageText(msg));
      takeWorkName(conv, msg, finishRunSuggestion(msg));
      if (msg.side && msg.status === 'done') {
        const { agents, all } = handoffMentions(messageText(msg));
        if (all || agents.some((id) => id !== route.agent)) msg.sideMention = true;
      }
      this.ended(conv, msg, ac);
      delete msg.reconnectNotice;
      this.questions.close(msg);
      this.inboxes.delete(msg.id);
      for (const p of msg.parts) if (p.type === 'tool' && p.status === 'running') p.status = toolEnd(msg.status);
      // Stopping ends the process and its background tasks with it; a process gone without a word leaves them unknown.
      for (const t of msg.background ?? []) if (t.status === 'running') t.status = msg.status === 'stopped' ? 'stopped' : 'unknown';
      for (const x of msg.subagents ?? []) if (x.status === 'running') endSubagent(x, msg.status === 'stopped' ? 'stopped' : 'unknown');
      delete msg.turnEnded;
      this.deps.onChange();
      this.deps.onRunEnd(route.agent, msg.createdAt);
    }
    // Messages sent ahead while this ran (P01S04 D6) are read now, before whoever waits on this run goes on: a team's
    // check waits for them, and the agent never runs twice at once. Taken in the same step that ended the run, so one
    // sent a moment later finds the agent free and is answered aside instead.
    const unread = this.unread(conv, msg, ac.signal.aborted);
    if (msg.outOfQuota) this.unreadable(conv, route.agent, unread);
    else if (unread.length) {
      const reply = await this.readFollowups(o, msg, unread, ran);
      // Stopped while reading them: nothing that would follow this run starts (a handoff, a synthesis, the plan).
      if (reply && this.dropped.has(reply)) this.dropped.add(msg);
      else if (reply && (reply.status === 'stopped' || this.halted.has(reply))) this.halted.add(msg);
      if (reply) this.readReplies.set(msg, reply);
    }
    if (!job && msg.outOfQuota && o.failover && !this.localReplies.has(msg)) return (await this.takeOver(o, msg)) ?? msg;
    // Nobody takes a hand-picked role over (P01S08): the CEO is told which role to pick again.
    if (msg.outOfQuota && o.picked) {
      const n = t().notices;
      const why = n.roleWhy.outOfQuota(formatReset(quotaError(msg.error)?.until ?? this.exhausted(route.agent)));
      this.notice(n.rolePickAgain(agentName(route.agent), why, n.roleNames[roleOfKind(o.kind)]), msg.id);
    }
    return msg;
  }

  /**
   * The agent reads what was sent ahead to it during `work` (run as `o` describes), in one go and in the order sent: as
   * the next turn of the same session, with that run's permissions. Each message joins the chat now, unless it is
   * there already. Its answer, or undefined when the agent has left the chat since.
   */
  private async readFollowups(o: DispatchOpts, work: ChatMessage, list: Followup[], ran?: string): Promise<ChatMessage | undefined> {
    const conv = this.conversation;
    const agent = o.route.agent;
    const users = list.map((f) => this.post(f, agent));
    const anchor = users[users.length - 1];
    // Members picked out of the chat since: the copy isn't delivered.
    if (!this.deps.available().includes(agent)) {
      this.cannotRun(agent, anchor.id);
      return this.unreadBy(conv, agent, list);
    }
    // The hand-picked owner out of quota by now (P01S08): the CEO is told to pick again, nobody else reads it.
    if (o.picked && o.kind === 'answer' && !this.roleReady(agent, 'owner', [o.route.autonomy], anchor.id)) return this.unreadBy(conv, agent, list);
    // The run itself may have shown that its CLI can't be held to this access.
    if (!this.mayWork(agent, o.route.autonomy, anchor.id)) return this.unreadBy(conv, agent, list);
    // Read in one go, each message sent to several says so itself: the next one may be for this member alone.
    const shared = list.map((f) => togetherNote(f.to));
    const asked = shared.some(Boolean)
      ? list.map((f, i) => [shared[i], ceoTask(f.text)].filter(Boolean).join('\n')).join('\n\n')
      : ceoTask(list.map((f) => f.text).join('\n\n'));
    const base = {
      route: { ...o.route, reason: t().reasons.followup },
      kind: 'answer' as const,
      replyTo: anchor.id, source: anchor,
      excludeIds: users.map((u) => u.id),
      readAhead: true,
      followup: true,
      // After a summary they end the round; during a plan or a brainstorm something still follows (P01S27 D4). After a
      // command they are the user's own turn.
      predict: o.predict || !!o.native,
      // Still the owner's (P01S08): a retry stays with them.
      ...(o.picked && { picked: true }),
    };
    if (o.ephemeral) {
      // A summary keeps no session to go on with. The follow-up is read the same way, without tools or a session, and
      // given the summary's brief and the summary itself in place of a session.
      const task = `${o.task}\n\n---\n\n${prompts().said(agentName(agent), messageText(work))}\n\n${asked}`;
      return this.dispatch({ ...base, task, prompt: task, ephemeral: true, contextUntil: -1, seenAfter: -1 });
    }
    if (o.side) {
      // The side answer's own session goes on: still read-only, still not kept, shown what came after that answer
      // (replies still running included, as for a side question).
      const last = conv.messages.length - 1;
      const resume = ran ? { id: ran, seen: conv.messages.indexOf(work) } : undefined;
      return this.dispatch({ ...base, task: asked, prompt: asked, side: true, resume, contextUntil: last, seenAfter: last });
    }
    const last = this.settledUntil();
    return this.dispatch({ ...base, task: asked, prompt: asked, contextUntil: last, seenAfter: last });
  }

  /** The CEO message a copy sent ahead stands for, in the chat once: added for the first copy read (by `reader`). */
  private post(f: Followup, reader: AgentId): ChatMessage {
    const shown = f.posted ? this.find(f.posted) : undefined;
    const user = shown ?? this.add({ role: 'user', parts: [{ type: 'text', text: f.text }], status: 'done' });
    const at = this.sentAt.get(f);
    if (at !== undefined) this.sentAt.set(user, at);
    if (shown) return shown;
    // Copies for other busy members now reply to this message too.
    for (const g of this.conversation.followups ?? []) if (g.id === f.id) g.posted = user.id;
    const { notes } = this.outside(parseMentions(f.text).agents.filter((a) => a !== reader));
    for (const note of new Set([...notes, ...(f.notes ?? [])])) this.notice(note, user.id);
    return user;
  }

  /** `agent` doesn't get these after all: those who still wait to read them are not told otherwise (P01S25C04). */
  private unreadBy(conv: Conversation, agent: AgentId, list: Followup[]): undefined {
    for (const f of conv.followups ?? []) if (f.to && list.some((g) => g.id === f.id)) f.to = f.to.filter((a) => a !== agent);
  }

  /**
   * A member who ran out of quota can't read its pending copies: the message goes back to the input whole
   * (D7 b). Not one with a copy written into another member's turn (P01S04C03), which can't be taken back: it
   * stays in the chat for the others, and this member is named under it as sitting it out.
   */
  private unreadable(conv: Conversation, agent: AgentId, list: Followup[]): void {
    const writing = new Set((conv.followups ?? []).filter((f) => f.sent || f.unconfirmed).map((f) => f.id));
    this.unreadBy(conv, agent, list);
    for (const f of list.filter((g) => writing.has(g.id))) this.notice(t().notices.sittingOut(agentName(agent)), this.post(f, agent).id);
    this.giveBack(conv, list.filter((g) => !writing.has(g.id)));
  }

  /**
   * The run an agent is busy with: its turn in this chat rather than a side answer, when it has both. A command of its
   * CLI (P01S16C01) only when nothing else runs: one refused as busy ends at once and must not take what was sent ahead.
   */
  private currentWork(agent: AgentId): ChatMessage | undefined {
    const running = this.conversation.messages.filter((m) => m.agent === agent && (m.status === 'streaming' || m.status === 'routing'));
    const work = running.filter((m) => !m.command);
    return work.filter((m) => !m.side).at(-1) ?? work.at(-1) ?? running.at(-1);
  }

  /**
   * Copies a run stopped on its own didn't read (P01S25 D4). For that member alone, the message goes back to the input.
   * Also for others, or in the chat already, it stays theirs, so nobody gets it twice, and this member is named under
   * it. Not in the chat before someone has read it: taken back after all, it would still be shown to everyone there.
   */
  private takeBackFrom(conv: Conversation, agent: AgentId, list: Followup[]): void {
    if (!list.length) return;
    const others = conv.followups!.filter((f) => !list.includes(f));
    conv.followups = others;
    this.unreadBy(conv, agent, list);
    const note = t().notices.guideMissed(agentName(agent));
    const alone: Followup[] = [];
    for (const f of list) {
      const copies = others.filter((g) => g.id === f.id);
      if (f.posted) this.notice(note, f.posted);
      else if (copies.length) for (const g of copies) (g.notes ??= []).push(note);
      else alone.push(f);
    }
    this.giveBack(conv, alone);
    tidy(conv);
  }

  /** Never implicitly return an uncertain message, even via another recipient's copy of the same ID. */
  private takeBack(conv: Conversation): void {
    const copies = conv.followups ?? [];
    const uncertain = new Set(copies.filter((f) => f.unconfirmed).map((f) => f.id));
    // Discard stopped siblings rather than leaving a stale, locked card on a completed run.
    if (uncertain.size) conv.followups = copies.filter((f) => f.unconfirmed || !uncertain.has(f.id));
    this.giveBack(conv, copies.filter((f) => !f.back && !uncertain.has(f.id)));
  }

  /**
   * Messages sent ahead go back unread (D7 b), each whole and once: every copy still hanging goes too (a member out of
   * quota sends back the copies of the others as well), and the text waits in the chat until the input has it.
   */
  private giveBack(conv: Conversation, list: Followup[]): void {
    if (!list.length) return;
    const ids = new Set(list.map((f) => f.id));
    const kept = (conv.followups ?? []).filter((f) => f.back || !ids.has(f.id));
    for (const f of list) {
      if (!kept.some((g) => g.back && g.id === f.id)) kept.push({ id: f.id, text: f.text, createdAt: f.createdAt, back: true });
    }
    conv.followups = kept;
    tidy(conv);
    this.deps.onReturned?.(conv);
    this.deps.onChange();
  }

  // ---------- Quota ----------

  /** A colleague redoes a run whose agent ran out of quota. Undefined when nobody is left. */
  private async takeOver(o: DispatchOpts, failed: ChatMessage): Promise<ChatMessage | undefined> {
    const from = o.route.agent;
    const exclude = [...(o.failover?.exclude ?? []), from];
    const ctx = this.routeContext(o.failover!.prefs, this.conversation.messages.length, o.route.autonomy);
    const domain = o.route.domain ?? 'other';
    const agent = this.fallbackAgent(domain, exclude, ctx);
    const notices = t().notices;
    const until = formatReset(this.exhausted(from));
    if (!agent) {
      this.notice(notices.noTakeover(agentName(from), until), failed.id);
      return undefined;
    }
    this.notice(notices.takeover(agentName(from), until, agentName(agent)), failed.id);
    const route = this.deps.router.finish(agent, { ...heuristicAssessment(''), tier: o.route.tier, domain, reason: t().reasons.takeover(agentName(from)) }, ctx, o.route.via, true);
    // What the CEO steered the failed run with (P01S04C03) comes after its brief, in the order sent.
    const msgs = this.conversation.messages;
    const steered = msgs.slice(msgs.indexOf(failed) + 1).filter((m) => m.role === 'user' && m.steered?.includes(from));
    const brief = WORK_KINDS.has(o.kind) ? `${prompts().takeover(agentName(from))}\n\n${o.task}` : o.task;
    const task = steered.length ? `${brief}\n\n${ceoTask(steered.map(messageText).join('\n\n'))}` : brief;
    return this.dispatch({ ...o, source: undefined, route, task, message: undefined, failover: { ...o.failover!, exclude } });
  }

  /** Hands a plan task of an agent out of quota, or who can't work with this access, to a colleague; the scheduler runs it when they are free. */
  private reassign(task: PlanTask, prefs: Prefs, failed?: ChatMessage): void {
    const from = task.agent;
    const ctx = this.routeContext(prefs, this.conversation.messages.length);
    const agent = this.fallbackAgent(task.domain, [from], ctx);
    if (!agent) return;
    // The lead's model was for the first assignee.
    Object.assign(task, { agent, model: undefined, status: 'pending' });
    if (failed) task.takeoverFrom = from;
    const n = t().notices;
    if (this.exhausted(from)) this.notice(n.reassigned(task.title, agentName(from), formatReset(this.exhausted(from)), agentName(agent)), failed?.id);
    else this.notice(n.reassignedAccess(task.title, agentName(from), this.lacks(from, prefs.autonomy), agentName(agent)), failed?.id, this.toRecheck([from], prefs.autonomy));
  }

  /** `ctx` without the agents that left the chat while the lead was writing: its new tasks go to members only. */
  private stillIn(ctx: RouteContext): RouteContext {
    const now = this.deps.available();
    return { ...ctx, available: this.able(ctx.available.filter((a) => now.includes(a)), ctx.autonomy) };
  }

  /** The best colleague for `domain` that still has quota, `exclude` aside. */
  private fallbackAgent(domain: Domain, exclude: AgentId[], ctx: RouteContext): AgentId | undefined {
    const available = this.able(ctx.available, ctx.autonomy).filter((a) => !exclude.includes(a) && !this.exhausted(a));
    return this.deps.router.pickAgent({ domain }, { ...ctx, available, busy: new Set() });
  }

  /** When the agent may work again, if its last run hit the quota (unix seconds). */
  private exhausted(agent: AgentId): number | undefined {
    return exhaustedUntil(this.deps.limits()[agent]);
  }

  /** The team without agents out of quota, unless nobody would be left. `anchor` gets a notice about who sits out. */
  private healthy(team: AgentId[], anchor?: string): AgentId[] {
    const ok = team.filter((a) => !this.exhausted(a));
    if (!ok.length || ok.length === team.length) return team;
    if (anchor) {
      const out = team.filter((a) => this.exhausted(a));
      this.notice(t().notices.sittingOut(out.map((a) => `${agentName(a)} (${formatReset(this.exhausted(a))})`).join(', ')), anchor);
    }
    return ok;
  }

  private apply(msg: ChatMessage, ev: AgentEvent): void {
    if (ev.kind === 'text' || ev.kind === 'tool' || ev.kind === 'tool_done' || ev.kind === 'usage') {
      delete msg.reconnectNotice;
    }
    switch (ev.kind) {
      case 'reconnecting':
        msg.reconnectNotice = ev.message;
        break;
      case 'stopping':
        msg.stopNotice = ev.message;
        break;
      case 'text': {
        const last = msg.parts[msg.parts.length - 1];
        // Text after a message the run took in starts its own part, shown below that message (P01S04C06).
        // A question or proxy answer can arrive mid-token. Keep the current Markdown block intact.
        const cut = msg.splits?.some((s) => s.at === msg.parts.length) ||
          (ev.newBlock && msg.questionCuts?.at(-1)?.at === msg.parts.length);
        if (last?.type === 'text' && !cut) last.text += (ev.newBlock ? '\n\n' : '') + ev.delta;
        else msg.parts.push({ type: 'text', text: ev.delta });
        break;
      }
      case 'tool':
        if (!msg.parts.some((p) => p.type === 'tool' && p.id === ev.id)) {
          msg.parts.push({ type: 'tool', id: ev.id, name: ev.name, detail: ev.detail, status: 'running', startedAt: Date.now() });
        }
        break;
      case 'tool_done': {
        const part = msg.parts.find((p): p is ToolPart => p.type === 'tool' && p.id === ev.id);
        if (part) {
          part.status = ev.ok ? 'ok' : ev.stopped ? 'stopped' : 'error';
          part.endedAt ??= Date.now();
        }
        break;
      }
      case 'image':
        if (!msg.parts.some((p) => p.type === 'image' && p.path === ev.path)) msg.parts.push({ type: 'image', path: ev.path });
        break;
      case 'background':
        mergeBackground(msg, ev);
        break;
      case 'timer_gone':
        // Often set in an earlier run of the session: none of them comes back.
        for (const m of this.conversation.messages) {
          if (m.agent === msg.agent) for (const x of m.background ?? []) if (x.id === ev.id && x.timer) x.timer.gone = true;
        }
        break;
      case 'wake':
        this.sources.delete(msg);
        this.transfer.delete(msg);
        msg.parts.push({ type: 'wake', at: ev.at });
        break;
      case 'subagent':
        if (!msg.subagents?.length && this.conversation.messages.includes(msg)) pruneSubagents(this.conversation, msg);
        mergeSubagent(msg, ev);
        break;
      case 'turn':
        if (ev.ended) msg.turnEnded = true;
        else {
          this.sources.delete(msg);
          this.transfer.delete(msg);
          delete msg.turnEnded;
          // A turn a background task woke isn't the one the CEO stopped.
          delete msg.turnStopped;
          // The turn before may have ended in a suggestion, which only the end of the whole reply can carry.
          const last = msg.parts.at(-1);
          if (last?.type === 'text') {
            const { text, work } = splitSuggestion(last.text);
            last.text = text;
            // A name is as good from any turn, and waiting for timers can keep the reply open for hours.
            takeWorkName(this.conversation, msg, work);
          }
        }
        break;
      case 'usage':
        msg.usage = ev.usage;
        break;
      case 'model':
        if (msg.route) msg.route.resolvedModel = ev.model;
        break;
      case 'limits':
        if (msg.agent) this.deps.onLimits(msg.agent, ev.limits);
        break;
      case 'error':
        msg.error = ev.message;
        break;
      case 'session':
        break;
    }
    this.deps.onChange();
    this.checkpoint();
  }

  /** Saves the chats that changed at most every CHECKPOINT_MS, the last change included (P01S13). */
  private checkpoint(): void {
    if (!this.deps.onCheckpoint) return;
    this.unsaved.add(this.conversation);
    if (this.checkpointTimer) return;
    const save = () => {
      this.checkpointTimer = undefined;
      this.checkpointAt = Date.now();
      const chats = [...this.unsaved];
      this.unsaved.clear();
      for (const conv of chats) this.deps.onCheckpoint?.(conv);
    };
    const wait = this.checkpointAt + CHECKPOINT_MS - Date.now();
    if (wait <= 0) return save();
    this.checkpointTimer = setTimeout(save, wait);
    // A pending save doesn't keep the process alive on its own.
    this.checkpointTimer.unref?.();
  }

  /**
   * Chat messages this agent hasn't seen yet, as a compact transcript. `side`: for a side question's session of its
   * own — the agent's replies too, and what the replies still running have shown so far.
   */
  private contextFor(agent: AgentId, seen: number, o: DispatchOpts, ahead: Set<number>): string {
    const { contextUntil: until, excludeIds: exclude = [], side } = o;
    const msgs = this.conversation.messages;
    const chosen = new Map<ChatMessage, boolean>();
    let budget = CONTEXT_CHAR_BUDGET;
    // A question can wake someone while its sender is still working. Cross that gap only for
    // already published user directions, never for a partial answer or a pending inbox item.
    const end = o.answering ? msgs.length - 1 : Math.min(until, msgs.length - 1);
    for (let i = end; i > seen && budget > 0; i--) {
      const m = msgs[i];
      if (ahead.has(i) || (i > until && !(m.role === 'user' && m.steered?.length))) continue;
      const live = !!side && m.status === 'streaming';
      if (exclude.includes(m.id) || m.role === 'system' || (m.status !== 'done' && !live)) continue;
      // A resumed native session already holds the agent's own replies (synthesis runs and side questions don't, so
      // keep those). A new one, first or after the old one was lost, holds nothing: they go in like everyone else's.
      if (m.agent === agent && m.kind !== 'synthesis' && !m.side && !side && seen >= 0) continue;
      // So does what it took in mid-turn (P01S04C03); a session started afresh (the old one gone) is shown it again.
      // A side answer took it into a session of its own (P01S31): only that one has it.
      if (m.steered?.includes(agent) && !!side === msgs.some((x) => x.side && x.agent === agent && x.splits?.some((s) => s.message === m.id)) && seen >= 0) continue;
      const [entry] = formatForContext(m, live);
      if (!entry) continue;
      if (i > until) ahead.add(i);
      budget -= entry.length;
      chosen.set(m, live);
    }
    if (!chosen.size) return '';
    return [prompts().newMessages, '', ...inChatOrder(msgs, chosen)].join('\n');
  }

  /** Of `pool`, the members who wait to be named, judged by who can work on this computer rather than in this chat. */
  private manual(pool: readonly AgentId[], picked?: readonly AgentId[]): AgentId[] {
    return manualMembers(pool, picked, [...this.deps.available(), ...(this.deps.excluded?.() ?? [])]);
  }

  /** Everyone this chat can use waits to be named, and nobody was: says on `anchor` how to reach them (P01S32C01). */
  private allWait(prefs: Prefs, available: readonly AgentId[], anchor?: string): boolean {
    const waiting = this.manual(available, prefs.agents);
    if (!waiting.length || waiting.length < available.length) return false;
    if (anchor) this.notice(t().notices.namedOnly(waiting.map((a) => agentName(a)).join(', '), `@${mentionLabel(waiting[0])}`), anchor);
    return true;
  }

  /** `autonomy`: what the work is done with, when that isn't the chat's own. Only members who can work with it are in it. */
  private routeContext(prefs: Prefs, beforeIdx: number, autonomy: Autonomy = prefs.autonomy): RouteContext {
    const recent = this.conversation.messages
      .slice(Math.max(0, beforeIdx - 4), beforeIdx)
      .filter((m) => m.status === 'done' && m.role !== 'system')
      .map((m) => prompts().said(m.job ? prompts().jobSource('#' + m.job.number + ' ' + m.job.name) : m.role === 'user' ? prompts().userTag : agentName(m.agent!), truncate(messageText(m).replace(/\s+/g, ' '), 300)))
      .join('\n');
    const available = this.able(this.deps.available(), autonomy);
    return {
      available,
      manual: this.manual(available, prefs.agents),
      limits: this.deps.limits(),
      busy: this.busyAgents(),
      profile: prefs.profile,
      autonomy,
      recent,
      cwd: this.deps.cwd(),
      models: prefs.models,
      efforts: prefs.efforts,
    };
  }

  /** Tier of the agent's latest run before `beforeIdx`, when a follow-up would resume that session. */
  private lastTier(agent: AgentId, beforeIdx: number): Tier | undefined {
    if (!this.conversation.sessions[agent]) return undefined;
    for (let i = beforeIdx - 1; i >= 0; i--) {
      const m = this.conversation.messages[i];
      if (m.role === 'agent' && m.agent === agent && m.route) return m.route.tier;
    }
    return undefined;
  }

  // ---------- Helpers ----------

  private add(m: Omit<ChatMessage, 'id' | 'createdAt'>, id = String(randomUUID())): ChatMessage {
    const msg: ChatMessage = { id, createdAt: Date.now(), ...m };
    this.conversation.messages.push(msg);
    this.conversation.updatedAt = Date.now();
    this.deps.onChange();
    // The CEO's prompt and the work box are kept before routing or the CLI says anything, which can take a while.
    this.checkpoint();
    return msg;
  }

  /**
   * Members the user added may run models that get things wrong (P01S10 D10): whoever checks the work or sums up the
   * answers is told who of them handed something in, on which model, and to check it.
   */
  private customCheck(done: ChatMessage[]): string {
    const last = new Map(done.filter((m) => m.status === 'done' && m.agent && !isBuiltIn(m.agent)).map((m) => [m.agent!, m]));
    if (!last.size) return '';
    const p = prompts();
    const lines = [...last.values()].map((m) => p.customLine(agentName(m.agent!), m.route?.resolvedModel ?? m.route?.model));
    return `\n\n${p.customCheck(lines.join('\n'))}`;
  }

  private notice(text: string, replyTo?: string, recheck?: ChatMessage['recheck']): void {
    this.add({ role: 'system', kind: 'notice', parts: [{ type: 'text', text }], status: 'done', replyTo, ...(recheck?.length && { recheck }) });
  }

  // ---------- Access (P01S32C02 D9) ----------

  /** Why `agent` can't work with `access`, if it can't: its access is never raised for it. */
  private barred(agent: AgentId, access: Autonomy): Barred | undefined {
    return this.deps.adapters[agent]?.barred?.(access);
  }

  /** Of `pool`, the members who can work with `access`. */
  private able(pool: readonly AgentId[], access: Autonomy): AgentId[] {
    return pool.filter((a) => !this.barred(a, access));
  }

  /** "can't work with Edits: why", for a member who can't. */
  private lacks(agent: AgentId, access: Autonomy): string {
    return t().notices.roleWhy.access(t().composer.autonomy[access].label, this.barred(agent, access)?.why ?? '');
  }

  private toRecheck(agents: readonly AgentId[], access: Autonomy): NonNullable<ChatMessage['recheck']> {
    return agents.flatMap((agent) => {
      const calls = this.barred(agent, access)?.recheck;
      return calls ? [{ agent, calls }] : [];
    });
  }

  /** Can `agent` work with `access`? If not, `anchor` gets why and what it can work with, and nobody is asked in its place. */
  private mayWork(agent: AgentId, access: Autonomy, anchor: string): boolean {
    if (!this.barred(agent, access)) return true;
    const { autonomy } = t().composer;
    const others = (['readonly', 'auto', 'full'] as const).filter((a) => !this.barred(agent, a)).map((a) => autonomy[a].label);
    this.notice(t().notices.barred(agentName(agent), this.lacks(agent, access), others), anchor, this.toRecheck([agent], access));
    return false;
  }

  /** Nobody of `pool` can work with `access`: which one that is, and what each of them lacks. */
  private nobodyAble(pool: readonly AgentId[], access: Autonomy, anchor: string, plan = false): void {
    const n = t().notices;
    const who = pool.map((a) => `${agentName(a)} (${this.barred(a, access)?.why ?? ''})`).join(', ');
    this.notice((plan ? n.nobodyPlans : n.nobodyAble)(t().composer.autonomy[access].label, who), anchor, this.toRecheck(pool, access));
  }

  /** Has the team someone who can plan, unless the plan is there (`planned`), and someone who can carry it out? */
  private teamReady(team: readonly AgentId[], prefs: Prefs, anchor: string, planned = false): boolean {
    if (!planned && !this.able(team, 'readonly').length) this.nobodyAble(team, 'readonly', anchor, true);
    else if (!this.able(team, prefs.autonomy).length) this.nobodyAble(team, prefs.autonomy, anchor);
    else return true;
    return false;
  }

  /** What the agent picked for `role` has to be able to work with now. */
  private accessOf(role: Role, prefs: Prefs): Autonomy[] {
    return roleAccess(role, prefs.autonomy, this.discussionAutonomy(), this.deps.available().length);
  }

  /** Keeps track of a side question's run until it ends, so a handoff to its agent can wait for it. */
  private side(agent: AgentId, run: Promise<ChatMessage>): Promise<ChatMessage> {
    const tracked: Promise<ChatMessage> = run.finally(() => {
      if (this.sideRuns.get(agent) === tracked) this.sideRuns.delete(agent);
    });
    this.sideRuns.set(agent, tracked);
    return tracked;
  }

  /** Notices under `anchor` about the named agents this chat can't use. True when some of them are left out of it. */
  private mentionNotices(named: AgentId[], anchor: string): boolean {
    const { notes, outsiders } = this.outside(named);
    for (const note of notes) this.notice(note, anchor);
    return outsiders;
  }

  /** What to say about those of `named` who aren't at work in this chat; `outsiders`: some were left out of it. */
  private outside(named: AgentId[]): { notes: string[]; outsiders: boolean } {
    const available = this.deps.available();
    const leftOut = this.deps.excluded?.() ?? [];
    const outsiders = named.filter((a) => leftOut.includes(a));
    const missing = named.filter((a) => !available.includes(a) && !leftOut.includes(a));
    const notes: string[] = [];
    if (outsiders.length) notes.push(t().notices.notMember(labels(outsiders)));
    if (missing.length) notes.push(t().notices.unavailable(labels(missing)));
    return { notes, outsiders: outsiders.length > 0 };
  }

  /**
   * The owner picked for auto mode (P01S08) when the message is theirs: auto mode, naming nobody, and, if it was
   * sent ahead (`to`), given to the owner alone. Undefined otherwise.
   */
  private ownerOf(mentions: ReturnType<typeof parseMentions>, prefs: Prefs, to?: readonly AgentId[]): AgentId | undefined {
    const owner = prefs.mode === 'auto' && !mentions.agents.length && !mentions.all ? pickedFor(prefs, 'owner') : undefined;
    return owner && (!to || (to.length === 1 && to[0] === owner)) ? owner : undefined;
  }

  /**
   * Can the agent hand-picked for `role` take it now (P01S08)? If not, nobody else is asked: with an `anchor`, the
   * reason goes there and tells the CEO which role to pick again. `scope`: the agents this piece of work is for.
   */
  /**
   * Why nobody in this chat can take a message, on `anchor`: its members were all removed (P01S10); the agent picked
   * for this mode's role can't work, so that role is to be picked again; or no CLI can run at all.
   */
  private nobody(prefs: Prefs, anchor: string): void {
    if (prefs.agents?.length === 0) return this.notice(t().notices.membersGone, anchor);
    const role = ROLE_OF_MODE[prefs.mode];
    const picked = pickedFor(prefs, role);
    if (picked && !this.roleReady(picked, role, this.accessOf(role, prefs), anchor)) return;
    this.notice(t().notices.noAgents, anchor);
  }

  private roleReady(agent: AgentId, role: Role, access: Autonomy[], anchor?: string, scope?: readonly AgentId[]): boolean {
    const blocked = accessBlocked(access, (a) => this.barred(agent, a)?.why);
    const why = roleBlocked(agent, this.deps.available(), this.deps.excluded?.() ?? [], this.deps.limits()[agent], scope, blocked);
    const recheck = why === blocked ? access.flatMap((a) => this.toRecheck([agent], a)).slice(0, 1) : undefined;
    if (why && anchor) this.notice(t().notices.rolePickAgain(agentName(agent), why, t().notices.roleNames[role]), anchor, recheck);
    return !why;
  }

  /** Why the agent asked for can't run in this chat: left out of its members, or unavailable altogether. */
  /** Can the reviewer the CEO picked run now? If not, the reason goes on `anchor` and nobody else is asked. */
  private reviewerReady(agent: AgentId, anchor: string): boolean {
    if (!this.deps.available().includes(agent)) {
      this.cannotRun(agent, anchor);
      return false;
    }
    if (!this.mayWork(agent, 'readonly', anchor)) return false;
    const spent = spentUntil(this.deps.limits()[agent]);
    if (spent === undefined) return true;
    this.notice(t().notices.reviewerOutOfQuota(agentName(agent), formatReset(spent)), anchor);
    return false;
  }

  private cannotRun(agent: AgentId, anchor: string): void {
    const n = t().notices;
    this.notice((this.deps.excluded?.().includes(agent) ? n.notMember : n.unavailable)(agentName(agent)), anchor);
  }

  private find(id: string): ChatMessage | undefined {
    return this.conversation.messages.find((m) => m.id === id);
  }

  private track(messageId?: string): AbortController {
    const ac = new AbortController();
    this.controllers.set(ac, messageId);
    // Every message that starts running, not only the first: a relay keeps one tracker open between its rounds.
    if (messageId) this.deps.onRunStart?.();
    return ac;
  }

  /** Last index before any message still in progress: context and "seen" must not skip unfinished replies. */
  private settledUntil(): number {
    const msgs = this.conversation.messages;
    const i = msgs.findIndex((m) => m.status === 'streaming' || m.status === 'routing');
    return (i < 0 ? msgs.length : i) - 1;
  }

  private settle(): void {
    if (!this.running) this.halting = false;
    this.deps.onChange();
    this.deps.onSettled(this.conversation);
  }
}

/** How a stopped run is run again (P01S14): after the CEO's Stop, or after a crash or a reload cut it off (P01S13). */
type RetryAfter = 'retryStopped' | 'retryInterrupted';

function retryAfter(msg: ChatMessage): RetryAfter | undefined {
  if (msg.status !== 'stopped') return undefined;
  return msg.interrupted ? 'retryInterrupted' : 'retryStopped';
}

function finishRunSuggestion(msg: ChatMessage): string | undefined {
  if (!isLead(msg)) return finishSuggestion(msg);
  // A lead may write its hidden lines before the blocks, as told, or after them.
  const after = msg.status === 'done' ? finishSuggestion(msg) : undefined;
  return finishSuggestion(msg, stripPlanBlock) ?? after;
}

// ---------- Prompts ----------

/** Removes the follow-ups for this run from the chat and returns them, in the order sent. */
function takeFollowups(conv: Conversation, work: string): Followup[] {
  const mine = (conv.followups ?? []).filter((f) => f.work === work && !f.unconfirmed);
  if (mine.length) {
    conv.followups = conv.followups!.filter((f) => f.work !== work || f.unconfirmed);
    tidy(conv);
  }
  return mine;
}

/** The sub-agent runs in the background, or was started by one that does (P01S30 D7). */
function inBackground(sub: Subagent, list: Subagent[]): boolean {
  const seen = new Set<string>();
  for (let x: Subagent | undefined = sub; x && !seen.has(x.id); x = x.parent ? list.find((y) => y.id === x!.parent) : undefined) {
    if (x.background) return true;
    seen.add(x.id);
  }
  return false;
}

/** A sub-agent the CLI never said the end of (P01S30 D7): its tools end with it. */
function endSubagent(sub: Subagent, status: 'stopped' | 'unknown'): void {
  sub.status = status;
  // Stopped is a time Harness saw; unknown has no end to time it by (a reload may come a day later).
  if (status === 'stopped') sub.endedAt ??= Date.now();
  delete sub.activity;
  if (sub.steps) capSubagent(sub, true);
  for (const x of sub.steps ?? []) if (x.type === 'tool' && x.status === 'running') x.status = 'stopped';
}

/** The run has ended: nothing waits for it to stop any more (P01S25C03). */
function stopOver(msg: ChatMessage): void {
  delete msg.stopping;
  delete msg.stopNotice;
}

/** A plan whose lead was stopped while reading what was sent ahead (P01S04 D6): none of its tasks starts. */
function stopTasks(tasks: PlanTask[] | undefined): void {
  for (const t of tasks ?? []) t.status = 'stopped';
}

/** No empty list in the saved chat. */
function tidy(conv: Conversation): void {
  if (!conv.followups?.length) delete conv.followups;
}

function ceoTask(text: string): string {
  return prompts().said(prompts().userTag, text);
}

/** Tells each member a message went to who the others are, which its text may not say (P01S25C04 D19). None for one alone. */
function togetherNote(to: readonly AgentId[] = []): string {
  return to.length > 1 ? prompts().parallelNote(to.map(agentName)).trim() : '';
}

function handoffTask(from: ChatMessage[]): string {
  const one = from.length === 1;
  const quoted = from.map((m) => `${one ? '' : `### ${agentName(m.agent!)}\n`}"""\n${truncate(messageText(m), 8000)}${drawnIn(m)}\n"""`).join('\n\n');
  return prompts().handoff(one ? agentName(from[0].agent!) : undefined, quoted);
}

function labels(agents: AgentId[]): string {
  return agents.map((a) => agentName(a)).join(', ');
}

function senders(from: ChatMessage[]): string {
  return [...new Set(from.map((m) => agentName(m.agent!)))].join(', ');
}

/**
 * The paragraphs of a reply that address `agent`: what is asked of it, to judge the request's size. A suggestion
 * marker in them is the user's next words, not part of the request (P01S27 D5).
 */
function addressedTo(text: string, agent: AgentId, phone = false): string {
  return text
    .split(/\n\s*\n/)
    .filter((p) => {
      const m = handoffMentions(p, phone);
      return m.all || m.agents.includes(agent);
    })
    .map(withoutSuggestions)
    .join('\n\n');
}

function reviewTask(target: ChatMessage, question: ChatMessage | undefined, own: boolean): string {
  const tools = target.parts
    .filter((p): p is ToolPart => p.type === 'tool')
    .slice(0, 30)
    .map((p) => `- ${p.name}${p.detail ? `: ${p.detail}` : ''}`);
  const task = question ? truncate(messageText(question), 4000) : undefined;
  const answer = truncate(messageText(target), 8000) + drawnIn(target);
  return own ? prompts().reviewOwn(task, answer, tools.join('\n')) : prompts().review(agentName(target.agent!), task, answer, tools.join('\n'));
}

function reportTask(goal: string, tasks: PlanTask[], iteration: number, roster?: string): string {
  const p = prompts();
  const lines = tasks.map((task) => p.taskLine(task.id, agentName(task.agent), task.title, p.taskStatus[task.status]));
  return p.report(truncate(goal, 4000), iteration, lines.join('\n'), roster);
}

/** The role whose hand-picked agent ran a message of this kind (P01S08). */
function roleOfKind(kind?: MessageKind): Role {
  return kind === 'plan' || kind === 'report' ? 'lead' : kind === 'synthesis' ? 'moderator' : 'owner';
}

function taskStatus(m: ChatMessage): PlanTask['status'] {
  return m.status === 'done' ? 'done' : m.status === 'stopped' ? 'stopped' : 'error';
}

/**
 * Brainstorms, debates, their synthesis and reviews steer the CEO's decisions, so they start at `hard`;
 * a question the CEO calls critical goes higher. The profile still shifts the result.
 */
export function discussionTier(text: string, profile: Profile): Tier {
  return shiftTier(clampTier(heuristicAssessment(text).tier, 'hard', 'critical'), profile);
}

function highestTier(tiers: (Tier | undefined)[]): Tier | undefined {
  return tiers.filter((t): t is Tier => !!t).sort((a, b) => TIERS.indexOf(b) - TIERS.indexOf(a))[0];
}

/** Keeps a tier within [min, max]. */
/** The one of two accesses that allows less. */
function lower(a: Autonomy, b: Autonomy): Autonomy {
  const levels: Autonomy[] = ['readonly', 'auto', 'full'];
  return levels[Math.min(levels.indexOf(a), levels.indexOf(b))];
}

function clampTier(tier: Tier, min: Tier, max: Tier): Tier {
  const order: Tier[] = ['trivial', 'standard', 'hard', 'critical'];
  const i = Math.min(Math.max(order.indexOf(tier), order.indexOf(min)), order.indexOf(max));
  return order[i];
}

interface Stretch {
  text: string;
  files: string[];
  images: string[];
}

const imagesOf = (parts: Part[]) => parts.flatMap((p) => (p.type === 'image' ? [p.path] : []));

/** "Done" names no file: whoever is handed the work is told where its pictures are. */
function drawnIn(m: ChatMessage): string {
  const images = imagesOf(m.parts).slice(0, PER_MESSAGE_FILES);
  return images.length ? prompts().context.drew(images.join(', ')) : '';
}

/** What these parts of a message tell a colleague. A plan's tasks go with its last stretch. */
function stretchOf(m: ChatMessage, parts: Part[], last: boolean): Stretch {
  const said = messageText({ ...m, parts });
  const edits = parts.flatMap((p) => (p.type === 'tool' && /edit|write/i.test(p.name) && p.detail ? [p.detail] : []));
  return {
    text: m.kind !== 'plan' ? said : last ? planForContext(m, said) : stripPlanBlock(said),
    files: [...new Set(edits)],
    images: imagesOf(parts),
  };
}

/**
 * The chosen messages in the order the chat shows them (P01S21). A run is split only where another chosen message comes
 * between, so a run without one reads exactly as a single entry. `chosen`: each message, and whether it still runs.
 */
function inChatOrder(messages: readonly ChatMessage[], chosen: ReadonlyMap<ChatMessage, boolean>): string[] {
  const order: { message: ChatMessage; parts: Part[] }[] = [];
  for (const { message, piece } of messageRows(messages)) {
    if (!chosen.has(message)) continue;
    const parts = piece?.parts ?? message.parts;
    // A stretch with only a card or reads says nothing here, so it doesn't come between two others.
    const { text, files, images } = stretchOf(message, parts, piece?.last ?? true);
    if (!text && !files.length && !images.length) continue;
    const previous = order.at(-1);
    if (previous?.message === message) previous.parts.push(...parts);
    else order.push({ message, parts: [...parts] });
  }
  const entries = new Map<ChatMessage, string[]>();
  for (const [m, live] of chosen) {
    const own = order.filter((x) => x.message === m);
    entries.set(m, formatForContext(m, live, own.length > 1 ? own.map((x, k) => stretchOf(m, x.parts, k === own.length - 1)) : undefined));
  }
  return order.map(({ message }) => entries.get(message)!.shift()!).filter(Boolean);
}

/** One entry per stretch, empty if it has nothing to tell. `live`: still running — what it has shown so far. */
function formatForContext(m: ChatMessage, live: boolean, stretches = [stretchOf(m, m.parts, true)]): string[] {
  const c = prompts().context;
  const label = agentName(m.agent!);
  const who =
    m.role === 'user'
      ? m.job ? prompts().jobSource('#' + m.job.number + ' ' + m.job.name) : prompts().userTag
      : m.kind === 'synthesis'
        ? c.synthesis(label)
        : m.kind === 'plan'
          ? c.plan(label)
          : m.subtitle
            ? c.task(label, m.subtitle)
            : label;
  // The limits are the message's: its stretches tell exactly what one entry would. Where each starts in the whole text
  // counts the blank line between them, and a file is listed once, where it was first changed.
  let start = 0;
  let cut = false;
  let pictures = 0;
  const seen = new Set<string>();
  return stretches.map(({ text, files, images }) => {
    const left = Math.max(0, PER_MESSAGE_CHARS - start);
    const body = cut ? '' : text.length > left ? `${text.slice(0, left)}${c.truncated}` : text;
    cut ||= text.length > left;
    if (text) start += text.length + 2;
    const listed = files.filter((f) => !seen.has(f)).slice(0, PER_MESSAGE_FILES - seen.size);
    for (const f of listed) seen.add(f);
    const drawn = images.slice(0, PER_MESSAGE_FILES - pictures);
    pictures += drawn.length;
    const actions = (listed.length ? c.edited(listed.join(', ')) : '') + (drawn.length ? c.drew(drawn.join(', ')) : '');
    return body || actions ? `${prompts().said(who + (live ? c.live : ''), body + actions)}\n` : '';
  });
}

function planForContext(m: ChatMessage, said: string): string {
  const prose = stripPlanBlock(said);
  if (!m.plan?.length) return prose;
  const c = prompts().context;
  return [prose, '', c.tasks, ...m.plan.map((t) => `- ${t.id} → ${agentName(t.agent)}: ${t.title}${t.scope ? c.scope(t.scope) : ''}`)].join('\n');
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
