import { randomUUID } from 'node:crypto';
import { formatReset, t } from '../i18n';
import { parsePlan, parseStatus, stripPlanBlock } from './plan';
import { customMention, isBuiltIn, manualMembers } from './roster';
import { prompts } from './prompts';
import { runLocalQuestion } from './localQuestions';
import { MemberQuestions } from './memberQuestions';
import { acceptsQuestions, interruptQuestions, Questions } from './questions';
import type { Logger } from './proc';
import { truncate } from './proc';
import { exhaustedUntil, quotaError } from './quota';
import { type Router, bumpTier, effectiveUsage, heuristicAssessment, quotaPenalty, shiftTier, type RouteContext } from './router';
import {
  AGENT_IDS,
  AGENT_LABELS,
  TIERS,
  messageText,
  type AgentAdapter,
  type AgentEvent,
  type AgentId,
  type AgentLimits,
  type AgentSession,
  type ChatMessage,
  type Conversation,
  type Domain,
  type Exhaustion,
  type Followup,
  type SteerResult,
  type MessageKind,
  type PlanTask,
  type Prefs,
  type Profile,
  type RouteInfo,
  type RunInbox,
  type RunRequest,
  type Tier,
  type ToolPart,
  type StopWork,
  type TurnStop,
  sameStopWork,
  stopWork,
} from './types';

export interface OrchestratorDeps {
  adapters: Record<AgentId, AgentAdapter>;
  router: Router;
  log: Logger;
  cwd: () => string;
  /** Installed and enabled agents. */
  available: () => AgentId[];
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
  /** Autopilot: how many plan → tasks → check iterations one team run may take. */
  maxIterations: () => number;
  /** The CEO queued a message: autopilot yields to it at the next iteration boundary. */
  hasQueued: () => boolean;
  enqueueHandoff?: (label: string, run: (current: Prefs) => Promise<void>) => void;
  fromPhone?: () => boolean;
  currentPrefs?: () => Prefs;
  /** How many rounds in a row agents may hand the turn to each other by @mention (0 — never). */
  maxHandoffs: () => number;
  /**
   * Messages sent ahead went back unread (P01S04 D7 b): taken back, Stop, another chat loaded, one left over in a chat
   * just loaded, a member out of quota. `conv` now holds their text for the input (`returned`): persist it.
   */
  onReturned?: (conv: Conversation) => void;
}

interface DispatchOpts {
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
  /**
   * A side question (P01S04): a CLI session of its own, neither resumed nor kept, so it can't clash with the agent's
   * session in this chat. It is shown the chat so far, the agent's own replies included.
   */
  side?: boolean;
  /** A side question's own session to go on with: the follow-up to a side answer (P01S04 D6). Still not kept. */
  resume?: AgentSession;
  /** Reads what was sent ahead during the agent's previous run (P01S04 D6). */
  readAhead?: boolean;
  answering?: boolean;
}

/** Kinds of work that change the project: whoever takes over checks what the first agent already did. */
const WORK_KINDS = new Set<MessageKind | undefined>(['answer', 'task', 'fix']);

const CONTEXT_CHAR_BUDGET = 24_000;
const PER_MESSAGE_CHARS = 4_000;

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
  if (ev.status && task.status === 'running') task.status = ev.status;
}

/** Replies whose @mentions hand the turn to a colleague. Brainstorms discuss in parallel; team runs follow the lead's plan. */
const HANDOFF_KINDS = new Set<MessageKind | undefined>(['answer', 'review', 'fix']);

const MENTION_ALIASES: Record<string, AgentId | 'all'> = {
  claude: 'claude',
  клод: 'claude',
  codex: 'codex',
  кодекс: 'codex',
  gemini: 'gemini',
  джемини: 'gemini',
  гемини: 'gemini',
  agy: 'gemini',
  antigravity: 'gemini',
  all: 'all',
  все: 'all',
  team: 'all',
  команда: 'all',
};

/** Whether `word` already calls someone through a built-in @name: a member the user adds can't take it. */
export function mentionTaken(word: string): boolean {
  return Object.hasOwn(MENTION_ALIASES, word.toLowerCase());
}

export function parseMentions(text: string): { agents: AgentId[]; all: boolean } {
  const agents = new Set<AgentId>();
  let all = false;
  for (const m of text.matchAll(/(?<![\p{L}\p{N}])@([\p{L}\p{N}_-]+)/gu)) {
    const word = m[1].toLowerCase();
    const target = Object.hasOwn(MENTION_ALIASES, word) ? MENTION_ALIASES[word] : customMention(word);
    if (target === 'all') all = true;
    else if (target) agents.add(target);
  }
  return { agents: AGENT_IDS.filter((id) => agents.has(id)), all };
}

/** Colleagues an agent addresses in its reply. Code blocks and quotes cite text rather than address anyone. */
export function handoffMentions(text: string): { agents: AgentId[]; all: boolean } {
  const prose = text
    .replace(/```[\s\S]*?(?:```|$)/g, '')
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n');
  return parseMentions(prose);
}

export function newConversation(): Conversation {
  const now = Date.now();
  return { id: randomUUID(), title: t().newChat, createdAt: now, updatedAt: now, messages: [], sessions: {} };
}

export class Orchestrator {
  conversation: Conversation = newConversation();
  private controllers = new Map<AbortController, string | undefined>();
  /** Side questions being answered (P01S04), by agent: a handoff to one of them waits for the answer. */
  private halting = false;
  private sideRuns = new Map<AgentId, Promise<ChatMessage>>();
  /** Runs whose follow-ups were being read when Stop came (P01S04 D6): what would follow them doesn't start. */
  private halted = new WeakSet<ChatMessage>();
  /** The answer an agent gave right after a run to what was sent ahead meanwhile (P01S04 D6), for the handoffs. */
  private readReplies = new WeakMap<ChatMessage, ChatMessage>();
  /** When the latest message sent ahead was sent. */
  private lastSent = 0;
  /** Runs in progress that can take a message mid-turn (P01S04C03), by their message. */
  private inboxes = new Map<string, RunInbox>();

  // A short text answer (including an @mention) may be echoed verbatim by a local model.
  private readonly localReplies = new WeakSet<ChatMessage>();
  readonly questions = new Questions(() => this.deps.onChange());

  private canQuestion(agent: AgentId): boolean {
    return agent === 'claude' || agent === 'codex' || !!this.deps.adapters[agent]?.interactiveQuestions;
  }

  readonly members = new MemberQuestions({
    changed: () => this.deps.onChange(),
    unavailable: (agent) => {
      if (!this.canQuestion(agent)) return 'unsupported';
      if (!this.deps.available().includes(agent)) return 'unavailable';
      if (this.exhausted(agent)) return 'quota';
      if (this.halting) return 'stopped';
    },
    wake: (agent, prompt, source) => {
      const prefs = this.deps.currentPrefs?.();
      if (!prefs || this.currentWork(agent) || this.sideRuns.has(agent)) return false;
      const last = this.settledUntil();
      const route = this.deps.router.forAgent(agent, prompt, this.routeContext(prefs, last + 1));
      route.reason = t().question.incoming(AGENT_LABELS[source.agent!]);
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

  load(conv: Conversation): void {
    this.stop();
    // Runs interrupted by a reload can't be resumed: mark them stopped.
    for (const m of conv.messages) {
      interruptQuestions(m);
      if (m.status === 'streaming' || m.status === 'routing') m.status = 'stopped';
      // Tools end the way they do when a run ends: only a finished reply counts them as done.
      for (const p of m.parts) if (p.type === 'tool' && p.status === 'running') p.status = toolEnd(m.status);
      for (const t of m.plan ?? []) if (t.status === 'running' || t.status === 'pending') t.status = 'stopped';
      // Background tasks went with their process; how they ended is no longer known (P01S14).
      for (const t of m.background ?? []) if (t.status === 'running') t.status = 'unknown';
      delete m.turnEnded;
    }
    this.conversation = conv;
    // Nothing runs in a chat just loaded: what was sent ahead and never read (a reload, a crash) goes back to the input.
    this.takeBack(conv);
    this.deps.onChange();
  }

  /** A desktop stop also prevents completed replies from starting new work. */
  halt(): void {
    if (this.running) this.halting = true;
    this.stop();
  }

  /**
   * `closing`: the window goes away. Messages sent ahead and not read yet then stay with the chat, to go back to the
   * input when it is restored; otherwise they go back now (P01S04 D7 b).
   */
  stop(closing = false): void {
    if (!closing) this.takeBack(this.conversation);
    this.questions.close();
    this.members.stop();
    for (const ac of this.controllers.keys()) ac.abort();
    for (const m of this.conversation.messages) if (m.status === 'routing') m.status = 'stopped';
    this.deps.onChange();
  }

  /** The work in progress in `chat` is still `work` (P01S14C02): a stop chosen for it applies, not to work changed since. */
  sameWork(chat: string | undefined, work: Pick<StopWork, 'runs' | 'tasks'>): boolean {
    return (chat === undefined || chat === this.conversation.id) && sameStopWork(stopWork(this.conversation.messages), work);
  }

  /**
   * "Stop this turn only" (P01S14C02): the turn in progress of each run with background tasks still running is
   * interrupted; its tasks go on and wake it to report in the same box. Everyone else's work goes on. Once the turn
   * did stop, nothing that would have followed it starts (a handoff, a synthesis).
   */
  async stopTurn(): Promise<TurnStop> {
    const conv = this.conversation;
    const targets = conv.messages.filter((m) => m.status === 'streaming' && !m.turnEnded && (m.background ?? []).some((x) => x.status === 'running'));
    if (!targets.length) return { ok: false, reason: t().cli.noTurn };
    const results = await Promise.all(
      targets.map(async (m): Promise<TurnStop> => {
        const interrupt = this.inboxes.get(m.id)?.interrupt;
        const r = interrupt ? await interrupt() : { ok: false as const, reason: t().cli.noTurn };
        if (r.ok && this.conversation === conv) {
          this.halted.add(m);
          m.turnStopped = true;
          this.deps.onChange();
        }
        return r;
      }),
    );
    return results.find((r) => !r.ok) ?? { ok: true };
  }

  // ---------- Entry points ----------

  /** `to`: a message sent ahead (P01S04) goes to these agents, those of them still in the chat, and to no one else. */
  async send(text: string, prefs: Prefs, to?: AgentId[]): Promise<void> {
    const conv = this.conversation;
    const user = this.add({ role: 'user', parts: [{ type: 'text', text }], status: 'done' });
    if (conv.messages.filter((m) => m.role === 'user').length === 1) conv.title = truncate(text.replace(/\s+/g, ' ').trim(), 60);
    const userIdx = conv.messages.indexOf(user);

    const available = this.deps.available();
    if (!available.length) {
      this.notice(t().notices.noAgents, user.id);
      return this.settle();
    }

    const mentions = parseMentions(text);
    const mentioned = (to ?? mentions.agents).filter((a) => available.includes(a));
    // Recipients chosen when the message was sent ahead may have left since: they are named like the mentions.
    const outsiders = this.mentionNotices(to ? AGENT_IDS.filter((a) => to.includes(a) || mentions.agents.includes(a)) : mentions.agents, user.id);
    // Calling an agent the chat left out doesn't hand the message to someone else.
    if ((outsiders && !mentioned.length && !mentions.all) || (to && !mentioned.length)) return this.settle();

    const ctx = this.routeContext(prefs, userIdx);
    const base = { contextUntil: userIdx - 1, seenAfter: userIdx, replyTo: user.id };

    try {
      // A message sent ahead keeps to its recipients: left with one of them, it is that one's question.
      if ((prefs.mode === 'brainstorm' || mentions.all) && (!to || mentioned.length >= 2)) {
        const manual = manualMembers(available);
        const joining = mentions.all ? available : available.filter((a) => mentioned.includes(a) || !manual.includes(a));
        const team = mentioned.length >= 2 ? mentioned : this.healthy(joining, user.id);
        await this.brainstorm(text, user, team, prefs, to && team);
      } else if (prefs.mode === 'team' && mentioned.length !== 1 && available.length >= 2) {
        await this.teamwork(text, user, mentioned.length >= 2 ? mentioned : this.healthy(available, user.id), prefs, undefined, !!to, false, mentioned.length >= 2 ? mentioned : undefined);
      } else if (mentioned.length) {
        const answers = await Promise.all(
          mentioned.map((agent) =>
            this.dispatch({
              ...base,
              route: this.deps.router.forAgent(agent, text, ctx, undefined, this.lastTier(agent, userIdx)),
              task: ceoTask(text, mentioned.length > 1),
              kind: 'answer',
            }),
          ),
        );
        await this.relay(answers, prefs);
      } else {
        const placeholder = this.add({ role: 'agent', parts: [], status: 'routing', replyTo: user.id });
        const ac = this.track(placeholder.id);
        let route: RouteInfo;
        let team = false;
        try {
          // The members may change while the classifier runs: the assignee comes from those in the chat by then.
          ({ route, team } = await this.deps.router.route(text, ctx, ac.signal, () => ({ ...ctx, available: this.deps.available() })));
        } catch (e) {
          if (ac.signal.aborted) return;
          placeholder.status = 'error';
          placeholder.error = errorText(e);
          return;
        } finally {
          this.controllers.delete(ac);
        }
        if (placeholder.status === 'stopped') return;
        if (team) await this.teamwork(text, user, this.healthy(this.deps.available()), prefs, { placeholder, route });
        else await this.relay([await this.dispatch({ ...base, route, task: ceoTask(text, false), kind: 'answer', message: placeholder, failover: { prefs } })], prefs);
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
   */
  async recipients(text: string, prefs: Prefs): Promise<{ to: AgentId[]; one: boolean } | undefined> {
    const conv = this.conversation;
    const available = this.deps.available();
    const mentions = parseMentions(text);
    const named = mentions.all ? available : mentions.agents.filter((a) => available.includes(a));
    if (named.length) return { to: named, one: !mentions.all && mentions.agents.length === 1 };
    const refuse = (why: (anchor: string) => void) => {
      why(this.add({ role: 'user', parts: [{ type: 'text', text }], status: 'done' }).id);
      return undefined;
    };
    if (!available.length) return refuse((anchor) => this.notice(t().notices.noAgents, anchor));
    if (mentions.agents.length) return refuse((anchor) => this.mentionNotices(mentions.agents, anchor));
    const ac = this.track();
    try {
      const ctx = this.routeContext(prefs, conv.messages.length);
      const { route } = await this.deps.router.route(text, ctx, ac.signal, () => ({ ...ctx, available: this.deps.available() }));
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
   */
  async ask(text: string, prefs: Prefs, agents: AgentId[], id?: string): Promise<void> {
    const conv = this.conversation;
    const user = this.add({ role: 'user', parts: [{ type: 'text', text }], status: 'done' });
    const userIdx = conv.messages.indexOf(user);
    const copies = (conv.followups ?? []).filter((f) => id && f.id === id);
    for (const f of copies) f.posted = user.id;
    this.mentionNotices(parseMentions(text).agents, user.id);
    const ctx = { ...this.routeContext(prefs, userIdx), autonomy: 'readonly' as const };
    try {
      await Promise.all(
        agents.map((agent) => {
          const route = this.deps.router.forAgent(agent, text, ctx);
          route.reason = t().reasons.side;
          const task = ceoTask(text, agents.length + copies.length > 1);
          return this.side(agent, this.dispatch({ route, task, kind: 'answer', replyTo: user.id, contextUntil: userIdx - 1, seenAfter: userIdx, side: true }));
        }),
      );
    } finally {
      this.settle();
    }
  }

  // ---------- Messages sent ahead to busy members (P01S04 D6, D7) ----------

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
   * Hangs a message sent ahead (at `createdAt`) under the run `agent` is busy with (D6), to be read right after that
   * run, with its session and permissions. False when the agent isn't running anything in this chat.
   */
  hang(id: string, text: string, agent: AgentId, createdAt: number): boolean {
    const work = this.currentWork(agent);
    if (!work) return false;
    const list = (this.conversation.followups ??= []);
    // In the order sent, also after the router took its time placing an earlier one.
    const at = list.findIndex((f) => f.createdAt > createdAt);
    list.splice(at < 0 ? list.length : at, 0, { id, text, agent, work: work.id, createdAt });
    this.deps.onChange();
    return true;
  }

  /**
   * Takes back a message sent ahead before it is read (D7 b), every copy of it. False when none is left, or while a
   * copy is being written into a turn (P01S04C03): the CLI may be reading it.
   */
  retract(id: string): boolean {
    const conv = this.conversation;
    const mine = (conv.followups ?? []).filter((f) => f.id === id && !f.back);
    if (mine.some((f) => f.steering)) return false;
    this.giveBack(conv, mine);
    return mine.length > 0;
  }

  /**
   * Try this run's inbox. Only a definite miss or a run with no inbox should read the copy after the turn.
   * Keep uncertain delivery visible on the original work until the user takes it back.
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
      (asked.steered ??= []).push(agent);
      if (late) (asked.steeredLate ??= []).push(agent);
      if (work) (work.splits ??= []).push({ at: work.parts.length, message: asked.id });
      conv.followups = conv.followups.filter((g) => g !== f);
      tidy(conv);
    };
    const how = await write(ceoTask(f.text, false) + prompts().steerNote, take);
    if (how === 'adopted' || how === 'late') take(how === 'late');
    else if (conv.followups?.includes(f)) {
      delete f.steering;
      if (how === 'unconfirmed') f.unconfirmed = true;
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

  /** Another vendor's agent reviews an answer (read-only). */
  async review(messageId: string, prefs: Prefs): Promise<void> {
    const target = this.find(messageId);
    if (!target?.agent) return;
    const ctx = this.routeContext(prefs, this.conversation.messages.length);
    const domain = target.route?.domain ?? 'code';
    // Two members at least: a chat left with one doesn't review, even work by an author who has left it.
    const reviewer = ctx.available.length >= 2 ? this.deps.router.pickAgent({ domain }, { ...ctx, busy: new Set() }, [target.agent]) : undefined;
    if (!reviewer) {
      this.notice(t().notices.reviewNeedsSecond, target.id);
      return this.settle();
    }
    const question = this.find(target.replyTo ?? '');
    const tier = clampTier(target.route?.tier ?? 'standard', discussionTier(question ? messageText(question) : '', prefs.profile), 'critical');
    const route = this.deps.router.finish(reviewer, { ...heuristicAssessment(''), tier, domain, reason: t().reasons.review(AGENT_LABELS[target.agent]) }, { ...ctx, autonomy: 'readonly' }, 'system', true);
    const last = this.conversation.messages.length - 1;
    try {
      const msg = await this.dispatch({
        route,
        kind: 'review',
        replyTo: target.id,
        contextUntil: last,
        seenAfter: last,
        excludeIds: [target.id],
        task: reviewTask(target, question),
        failover: { prefs, exclude: [target.agent] },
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
    if (!ctx.available.includes(target.agent)) {
      this.cannotRun(target.agent, review.id);
      return this.settle();
    }
    const route = this.deps.router.forAgent(target.agent, '', ctx, target.route?.tier ?? 'standard');
    route.reason = t().reasons.fix(AGENT_LABELS[review.agent]);
    route.domain = target.route?.domain ?? route.domain;
    const last = this.conversation.messages.length - 1;
    try {
      const msg = await this.dispatch({
        route,
        kind: 'fix',
        replyTo: review.id,
        contextUntil: last,
        seenAfter: last,
        excludeIds: [review.id],
        task: prompts().fix(AGENT_LABELS[review.agent], messageText(review)),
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
    if (!target?.agent || target.answering) return;
    const question = this.find(target.replyTo ?? '');
    // A run the CEO stopped is carried on, not redone as if it had failed (P01S14).
    const stopped = target.status === 'stopped';
    if (target.kind === 'plan') {
      // A failed or stopped plan: plan (and execute) again — from the CEO's message, or the next iteration after a check.
      const goal = this.find(target.goal ?? '') ?? question;
      if (question?.kind === 'report') return this.continueTeam(question.id, prefs, stopped);
      if (!goal) return;
      try {
        return await this.teamwork(messageText(goal), goal, this.healthy(this.deps.available()), prefs, undefined, false, stopped);
      } finally {
        this.settle();
      }
    }
    const current = target.route?.tier ?? 'standard';
    const ctx = this.routeContext(prefs, this.conversation.messages.length);
    const domain = target.route?.domain ?? 'other';
    let agent = target.agent;
    let from: AgentId | undefined;
    const personal = target.kind === 'brainstorm' || target.kind === 'debate' || target.kind === 'fix';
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
      }
      return;
    }
    const route = this.deps.router.forAgent(agent, '', ctx, stronger ? bumpTier(current) : current);
    route.reason = from ? t().reasons.takeover(AGENT_LABELS[from]) : stronger ? t().reasons.stronger : stopped ? t().reasons.retryStopped : t().reasons.retry;
    route.domain = domain;
    if (target.route && (target.readAhead || target.kind === 'brainstorm' || target.kind === 'debate' || target.kind === 'review' || target.kind === 'report')) {
      route.autonomy = target.route.autonomy;
    }
    if (target.side) route.autonomy = 'readonly';
    const last = this.conversation.messages.length - 1;
    const instruction =
      from && WORK_KINDS.has(target.kind) ? prompts().takeover(AGENT_LABELS[from]) : stronger ? prompts().stronger : stopped ? prompts().retryStopped : prompts().retry;
    const brief = target.prompt ?? (question ? prompts().taskQuote(messageText(question)) : '');
    const planTask = target.taskId ? question?.plan?.find((t) => t.id === target.taskId) : undefined;
    if (planTask) {
      planTask.status = 'running';
      if (from) Object.assign(planTask, { agent, model: undefined });
      else if (planTask.model && !prefs.models?.[agent]) route.model = planTask.model;
    }
    try {
      const run = this.dispatch({
        route,
        kind: target.kind ?? 'answer',
        replyTo: target.replyTo,
        round: target.round,
        subtitle: target.subtitle,
        taskId: target.taskId,
        goal: target.goal,
        iteration: target.iteration,
        prompt: target.prompt,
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
      if (msg.kind === 'report') this.takePlan(msg, { ...ctx, available: this.deps.available() });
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
    const team = [...new Set(roundMsgs.filter((m) => m.kind !== 'synthesis' && m.status === 'done' && m.agent).map((m) => m.agent!))].filter(
      (a) => available.includes(a) && !this.exhausted(a),
    );
    if (!question || team.length < 2) return;

    const round = randomUUID();
    const ctx = this.routeContext(prefs, conv.messages.length);
    const tier = discussionTier(messageText(question), prefs.profile);
    const last = conv.messages.length - 1;
    try {
      const answers = await Promise.all(
        team.map((agent) =>
          this.dispatch({
            route: this.deps.router.finish(agent, { ...heuristicAssessment(''), tier, reason: t().reasons.debate }, { ...ctx, autonomy: 'readonly' }, 'system', true),
            kind: 'debate',
            round,
            replyTo: question.id,
            contextUntil: last,
            seenAfter: last,
            task: prompts().debate(messageText(question)),
          }),
        ),
      );
      await this.synthesize(round, question, answers, prefs);
    } finally {
      this.settle();
    }
  }

  // ---------- Modes ----------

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
          route: this.deps.router.finish(agent, { ...h, tier, reason: t().reasons.brainstorm }, { ...ctx, autonomy: 'readonly' }, 'system', true),
          kind: 'brainstorm',
          round,
          replyTo: user.id,
          contextUntil: userIdx - 1,
          seenAfter: userIdx,
          task: prompts().brainstorm(text),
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
    const ctx = this.routeContext(prefs, this.conversation.messages.length);
    const pool = scope ? ctx.available.filter((a) => scope.includes(a)) : ctx.available;
    const moderator = this.deps.router.pickAgent({ domain: 'planning' }, { ...ctx, available: pool, busy: new Set() });
    if (!moderator) return;
    const tier = discussionTier(messageText(question), prefs.profile);
    const last = this.conversation.messages.length - 1;
    await this.dispatch({
      route: this.deps.router.finish(moderator, { ...heuristicAssessment(''), tier, reason: t().reasons.synthesis }, { ...ctx, autonomy: 'readonly' }, 'system', true),
      kind: 'synthesis',
      round,
      replyTo: question.id,
      contextUntil: last,
      seenAfter: last,
      ephemeral: true,
      failover: { prefs, ...(scope && { exclude: AGENT_IDS.filter((a) => !scope.includes(a)) }) },
      task:
        prompts().synthesis(
          messageText(question),
          ok.map((m) => `\n### ${AGENT_LABELS[m.agent!]}\n${truncate(messageText(m), 6000)}`).join('\n'),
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
    /** Planning again after the CEO stopped the lead (P01S14): the lead is told so. */
    afterStop = false,
    /** The agents the CEO's message named, when they make up the team. */
    named?: AgentId[],
  ): Promise<void> {
    const userIdx = this.conversation.messages.indexOf(user);
    // A team the CEO named only of members that wait to be named may be led by one of them.
    const ctx = { ...this.routeContext(prefs, userIdx), available: team, manual: manualMembers(team, named) };
    const lead = this.leadFor(ctx);
    if (!lead) return;

    const assessed = routed?.route.tier ?? heuristicAssessment(text).tier;
    const reason = afterStop ? t().reasons.retryStopped : routed ? t().reasons.teamTask(routed.route.reason) : t().reasons.leadPlan;
    const plan = await this.dispatch({
      route: this.deps.router.finish(
        lead,
        { ...heuristicAssessment(text), tier: clampTier(assessed, 'standard', 'hard'), domain: 'planning', reason },
        { ...ctx, autonomy: 'readonly' },
        routed?.route.via ?? 'system',
      ),
      kind: 'plan',
      replyTo: user.id,
      goal: user.id,
      iteration: 1,
      contextUntil: userIdx - 1,
      seenAfter: userIdx,
      task: (afterStop ? `${prompts().retryStopped}\n\n` : '') + prompts().lead(text, this.deps.router.roster(ctx)),
      message: routed?.placeholder,
      failover: { prefs, ...(scoped && { exclude: AGENT_IDS.filter((a) => !team.includes(a)) }) },
    });
    const tasks = this.takePlan(plan, this.stillIn(ctx));
    if (this.halted.has(plan)) return stopTasks(tasks);
    // A colleague may have taken the plan over from a lead out of quota.
    if (tasks?.length) await this.teamLoop(plan, tasks, user, plan.agent ?? lead, prefs, 1);
  }

  /** "Another iteration" under the lead's check: run the plan it already made, or plan the next step. */
  async continueTeam(reportId: string, prefs: Prefs, afterStop = false): Promise<void> {
    const report = this.find(reportId);
    const goal = this.find(report?.goal ?? '');
    if (!report || !goal) return;
    const team = this.healthy(this.deps.available(), report.id);
    const ctx = { ...this.routeContext(prefs, this.conversation.messages.length), available: team, manual: manualMembers(team) };
    const lead = this.leadFor(ctx, report.agent);
    if (!lead) return;
    const iteration = (report.iteration ?? 1) + 1;
    try {
      if (report.plan?.length && report.plan.every((t) => t.status === 'pending')) {
        // The chat's members may have changed since the lead planned: tasks of agents left out go to the members.
        const available = this.deps.available();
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
            reason: afterStop ? t().reasons.retryStopped : t().reasons.leadIterationPlan(iteration),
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
        task: (afterStop ? `${prompts().retryStopped}\n\n` : '') + prompts().nextPlan(truncate(messageText(goal), 4000), iteration, this.deps.router.roster(ctx)),
        failover: { prefs },
      });
      const tasks = this.takePlan(plan, this.stillIn(ctx));
      if (this.halted.has(plan)) return stopTasks(tasks);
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

  /** Reads the lead's blocks (plan, verdict), hides them from the chat and attaches the tasks. */
  private takePlan(msg: ChatMessage, ctx: RouteContext): PlanTask[] | undefined {
    if (msg.status !== 'done') return undefined;
    const raw = messageText(msg);
    const tasks = parsePlan(raw, (domain, wanted) => {
      const ok = (id: string): id is AgentId => ctx.available.includes(id as AgentId) && quotaPenalty(ctx.limits[id as AgentId]) < 100;
      return wanted && ok(wanted) ? wanted : this.deps.router.pickAgent({ domain }, { ...ctx, busy: new Set() });
    });
    const status = parseStatus(raw);
    if (status) msg.teamStatus = status;
    for (const p of msg.parts) if (p.type === 'text') p.text = stripPlanBlock(p.text);
    if (tasks?.length) msg.plan = tasks;
    else if (!tasks && raw.includes('```team-plan')) this.notice(t().notices.planUnparsed(msg.kind === 'plan'), msg.id);
    this.deps.onChange();
    return tasks;
  }

  /** Executes a plan, lets the lead check it, and with autopilot keeps going while the lead says «continue». */
  private async teamLoop(planMsg: ChatMessage, tasks: PlanTask[], goal: ChatMessage, lead: AgentId, prefs: Prefs, iteration: number): Promise<void> {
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
        const ctx = { ...this.routeContext(prefs, this.conversation.messages.length), available: team, manual: manualMembers(team) };
        const mayPlan = prefs.autopilot && iteration < max;
        const last = this.settledUntil();
        const done = tasks.map((task) => task.status === 'done' && task.messageId && this.find(task.messageId)).filter((m): m is ChatMessage => !!m);
        const prompt = reportTask(messageText(goal), tasks, iteration, mayPlan ? this.deps.router.roster(ctx) : undefined) + this.customCheck(done);
        const notices = t().notices;
        const checker = this.leadFor(ctx, lead) ?? lead;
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
          replyTo: planMsg.id,
          goal: goal.id,
          iteration,
          contextUntil: last,
          seenAfter: last,
          task: prompt,
          prompt,
          failover: { prefs },
        });
        if (report.status !== 'done' || ac.signal.aborted) return;
        const next = this.takePlan(report, this.stillIn(ctx));
        if (report.teamStatus?.status !== 'continue' || !prefs.autopilot) return;

        const stop = (why: string) => this.notice(notices.autopilotStopped(why), report.id);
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
          reason: t.takeoverFrom ? reasons.takeover(AGENT_LABELS[t.takeoverFrom]) : reasons.planTask(n, tasks.length, AGENT_LABELS[lead]),
        },
        ctx,
        'system',
      );
      if (t.model && !prefs.models?.[t.agent]) route.model = t.model;
      const last = this.settledUntil();
      const brief = prompts().taskBrief(n, tasks.length, AGENT_LABELS[lead], t.title, t.task, t.scope);
      const prompt = t.takeoverFrom ? `${prompts().takeover(AGENT_LABELS[t.takeoverFrom])}\n\n${brief}` : brief;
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
      if (msg.outOfQuota && !this.localReplies.has(msg) && !signal.aborted) this.reassign(t, prefs, msg);
      this.deps.onSettled(this.conversation); // persist progress: team runs can take hours
    };

    for (;;) {
      if (signal.aborted) return;
      // An agent that ran out of quota won't get through its queue: colleagues take its tasks.
      for (const t of tasks) if (t.status === 'pending' && this.exhausted(t.agent)) this.reassign(t, prefs);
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
    if (this.halting || max <= 0 || replies.some((m) => this.halted.has(m))) return;
    const ac = this.track(); // keeps the chat "running" between rounds and lets Stop end the relay
    try {
      for (let round = startRound; ; round++) {
        const asks = this.handoffs(this.andReadReplies(replies));
        if (!asks.size || ac.signal.aborted) return;
        const notices = t().notices;
        const waiting = [...asks].map(([agent, from]) => notices.calledBy(AGENT_LABELS[agent], senders(from))).join(', ');
        const anchor = replies[replies.length - 1].id;
        if (round >= max) return this.notice(notices.handoffLimit(max, waiting), anchor);
        // Keep the original replies and round budget. A queued handoff is never sent as a user prompt.
        const enqueue = this.deps.enqueueHandoff;
        if (enqueue && !this.deps.fromPhone?.() && (this.deps.hasQueued() || this.holding || [...asks.keys()].some((id) => this.sideRuns.has(id)))) {
          for (const [agent, from] of asks) {
            const label = notices.calledBy(AGENT_LABELS[agent], senders(from));
            enqueue(label, async (current) => {
              try {
                if (!this.deps.available().includes(agent) || this.exhausted(agent)) return this.notice(notices.noHandoff(label), anchor);
                // Neither a later permission change nor an earlier full-access task can escalate the queued request.
                const levels = ['readonly', 'auto', 'full'];
                const safe = levels.indexOf(current.autonomy) < levels.indexOf(prefs.autonomy) ? { ...prefs, autonomy: current.autonomy } : prefs;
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
          if (this.deps.hasQueued()) return this.notice(notices.handoffDeferred(waiting), anchor);
        }
        replies = await Promise.all([...asks].map(([agent, from]) => this.handoff(agent, from, prefs)));
      }
    } finally {
      this.controllers.delete(ac);
    }
  }

  /** Replies with the answers given right after them to what was sent ahead meanwhile (P01S04 D6): those hand on too. */
  private andReadReplies(replies: ChatMessage[]): ChatMessage[] {
    return replies.flatMap((m) => {
      const next = this.readReplies.get(m);
      return next ? [m, ...this.andReadReplies([next])] : [m];
    });
  }

  /** Colleagues addressed in these replies who haven't seen them yet, each with the replies that address them. */
  private handoffs(replies: ChatMessage[]): Map<AgentId, ChatMessage[]> {
    const msgs = this.conversation.messages;
    const available = this.deps.available();
    const leftOut = this.deps.excluded?.() ?? [];
    const busy = this.busyAgents(false);
    const asks = new Map<AgentId, ChatMessage[]>();
    const skipped = new Set<AgentId>();
    for (const m of replies) {
      if (m.status !== 'done' || !m.agent || !HANDOFF_KINDS.has(m.kind) || this.localReplies.has(m)) continue;
      const { agents, all } = handoffMentions(messageText(m));
      for (const agent of all ? AGENT_IDS : agents) {
        if (agent === m.agent || (all && !available.includes(agent))) continue;
        if (!available.includes(agent) || busy.has(agent) || this.exhausted(agent)) {
          skipped.add(agent);
          continue;
        }
        if ((this.conversation.sessions[agent]?.seen ?? -1) >= msgs.indexOf(m)) continue;
        asks.set(agent, [...(asks.get(agent) ?? []), m]);
      }
    }
    if (skipped.size) {
      const notices = t().notices;
      const list = [...skipped]
        .map((a) => `${AGENT_LABELS[a]}${leftOut.includes(a) ? notices.leftOut : busy.has(a) ? notices.busy : this.exhausted(a) ? notices.outOfQuota(formatReset(this.exhausted(a))) : ''}`)
        .join(', ');
      this.notice(notices.noHandoff(list), replies[replies.length - 1].id);
    }
    return asks;
  }

  private handoff(agent: AgentId, from: ChatMessage[], prefs: Prefs): Promise<ChatMessage> {
    const last = this.settledUntil();
    const ctx = this.routeContext(prefs, last + 1);
    // The request keeps the level of the work it continues: the caller's and the agent's own.
    const floor = highestTier([this.lastTier(agent, last + 1), ...from.map((m) => m.route?.tier)]);
    const asked = from.map((m) => addressedTo(messageText(m), agent)).join('\n\n');
    const route = this.deps.router.forAgent(agent, asked, ctx, undefined, floor);
    route.reason = t().reasons.askedBy(senders(from));
    const prompt = handoffTask(from);
    this.deps.log.info(`handoff: ${from.map((m) => m.agent).join(', ')} → ${agent} (${route.tier})`);
    return this.dispatch({
      route,
      kind: 'answer',
      replyTo: from[0].id,
      subtitle: route.reason,
      contextUntil: last,
      seenAfter: last,
      excludeIds: from.map((m) => m.id),
      task: prompt,
      prompt,
    });
  }

  // ---------- Execution ----------

  private async dispatch(o: DispatchOpts): Promise<ChatMessage> {
    const { route } = o;
    const conv = this.conversation;
    const msg = o.message ?? this.add({ role: 'agent', parts: [], status: 'streaming' });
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
      side: o.side,
      readAhead: o.readAhead,
      answering: o.answering,
      status: 'streaming' as const,
      createdAt: Date.now(),
    });
    this.deps.onChange();

    const ac = this.track(msg.id);
    // The CLI session this run went on with or started: the follow-up to a side answer goes on with it.
    let ran: string | undefined;
    // A turn in this chat's own session can take what is sent ahead mid-turn (P01S04C03); a side answer or a one-shot
    // call reads it after, as before.
    const inbox: RunInbox | undefined = o.ephemeral || o.side ? undefined : {};
    if (inbox) this.inboxes.set(msg.id, inbox);
    const adapter = this.deps.adapters[route.agent];
    const eligible = acceptsQuestions(o) && !this.deps.fromPhone?.() && inbox;
    const interactive = this.canQuestion(route.agent) && eligible;
    const local = eligible && !interactive && !o.answering && adapter.textQuestions;
    const member = interactive && o.kind !== 'review' ? this.members.open(route.agent, msg, interactive) : undefined;
    try {
      let session = o.ephemeral ? undefined : o.side ? o.resume : conv.sessions[route.agent];
      for (let attempt = 0; attempt < 2; attempt++) {
        const context = o.ephemeral ? '' : this.contextFor(route.agent, session?.seen ?? -1, o.contextUntil, o.excludeIds ?? [], o.side);
        const prompt = context ? `${context}\n\n---\n\n${o.task}` : o.task;
        const req: RunRequest = {
          prompt: member && this.deps.available().some((id) => this.deps.adapters[id]?.interactiveQuestions)
            ? prompt + '\n\n[Harness] Teammate IDs for ask_member: ' + this.deps.available().filter((id) => id !== route.agent && this.canQuestion(id))
              .map((id) => id + ' (' + AGENT_LABELS[id] + ')').join(', ')
            : prompt,
          cwd: this.deps.cwd(),
          model: route.model,
          effort: route.effort,
          autonomy: route.autonomy,
          sessionTitle: conv.title,
          sessionId: session?.id,
          systemPrompt: o.ephemeral ? undefined : teamBrief(route.agent, this.deps.cwd()),
          ephemeral: o.ephemeral,
          inbox,
          askUser: interactive || local ? this.questions.forRun(msg, ac.signal) : undefined,
          memberTool: member?.tool,
          answering: o.answering,
        };
        let owner = session?.id;
        const current = () => this.conversation === conv && this.deps.adapters[route.agent] === adapter &&
          this.deps.available().includes(route.agent) && conv.sessions[route.agent]?.id === owner;
        const emit = (event: AgentEvent) => {
          // Keep the first session even if the panel is reloaded while its question is waiting.
          if (local && event.kind === 'session' && !owner && current()) {
            owner = event.id;
            conv.sessions[route.agent] = { id: owner, seen: o.seenAfter };
          }
          this.apply(msg, event);
        };
        const outcome = local
          ? await runLocalQuestion(adapter, req, emit, ac.signal, current)
          : await adapter.run(req, emit, ac.signal);
        if (local && msg.questions?.length) this.localReplies.add(msg);
        const lost = outcome.sessionLost ?? /session|conversation|thread|not found|no such/i.test(outcome.error ?? '');
        if (!outcome.ok && !outcome.stopped && session && !ac.signal.aborted && !msg.parts.length && !msg.questions?.length && !msg.incoming?.length && !o.answering && lost) {
          this.deps.log.info(`${route.agent}: session ${session.id} unusable (${outcome.error}); starting a new one`);
          if (!o.side) delete conv.sessions[route.agent];
          session = undefined;
          continue;
        }
        ran = outcome.sessionId ?? session?.id;

        if (outcome.sessionId && !o.ephemeral && !o.side && (!local || (current() && (!owner || outcome.sessionId === owner)))) {
          conv.sessions[route.agent] = { id: outcome.sessionId, seen: Math.max(session?.seen ?? -1, o.seenAfter) };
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
          const hit = quotaError(outcome.error);
          if (hit) {
            msg.outOfQuota = true;
            this.deps.log.info(`${route.agent}: out of quota until ${new Date(hit.until * 1000).toISOString()}${hit.known ? '' : ' (guessed)'}`);
            this.deps.onExhausted(route.agent, { until: hit.until, message: truncate(outcome.error ?? '', 300) });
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
      this.questions.close(msg);
      this.controllers.delete(ac);
      this.inboxes.delete(msg.id);
      for (const p of msg.parts) if (p.type === 'tool' && p.status === 'running') p.status = toolEnd(msg.status);
      // Stopping ends the process and its background tasks with it; a process gone without a word leaves them unknown.
      for (const t of msg.background ?? []) if (t.status === 'running') t.status = msg.status === 'stopped' ? 'stopped' : 'unknown';
      delete msg.turnEnded;
      msg.endedAt = Date.now();
      conv.updatedAt = Date.now();
      this.deps.onChange();
      this.deps.onRunEnd(route.agent, msg.createdAt);
    }
    // Messages sent ahead while this ran (P01S04 D6) are read now, before whoever waits on this run goes on: a team's
    // check waits for them, and the agent never runs twice at once. Taken in the same step that ended the run, so one
    // sent a moment later finds the agent free and is answered aside instead.
    const unread = ac.signal.aborted ? [] : takeFollowups(conv, msg.id);
    if (msg.outOfQuota) this.unreadable(conv, route.agent, unread);
    else if (unread.length) {
      const reply = await this.readFollowups(o, msg, unread, ran);
      // Stopped while reading them: nothing that would follow this run starts (a handoff, a synthesis, the plan).
      if (reply && (reply.status === 'stopped' || this.halted.has(reply))) this.halted.add(msg);
      else if (reply) this.readReplies.set(msg, reply);
    }
    if (msg.outOfQuota && o.failover && !this.localReplies.has(msg)) return (await this.takeOver(o, msg)) ?? msg;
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
      return undefined;
    }
    const asked = ceoTask(list.map((f) => f.text).join('\n\n'), false) + prompts().followupNote;
    const base = { route: { ...o.route, reason: t().reasons.followup }, kind: 'answer' as const, replyTo: anchor.id, excludeIds: users.map((u) => u.id), readAhead: true };
    if (o.ephemeral) {
      // A summary keeps no session to go on with. The follow-up is read the same way, without tools or a session, and
      // given the summary's brief and the summary itself in place of a session.
      const task = `${o.task}\n\n---\n\n[${AGENT_LABELS[agent]}]: ${messageText(work)}\n\n${asked}`;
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
    if (shown) return shown;
    const user = this.add({ role: 'user', parts: [{ type: 'text', text: f.text }], status: 'done' });
    // Copies for other busy members now reply to this message too.
    for (const g of this.conversation.followups ?? []) if (g.id === f.id) g.posted = user.id;
    this.mentionNotices(parseMentions(f.text).agents.filter((a) => a !== reader), user.id);
    return user;
  }

  /**
   * What hangs under the run of a member who ran out of quota can't be read: the message goes back to the input whole
   * (D7 b). Not one with a copy being written into another member's turn (P01S04C03), which can't be taken back: it
   * stays in the chat for the others, and this member is named under it as sitting it out.
   */
  private unreadable(conv: Conversation, agent: AgentId, list: Followup[]): void {
    const writing = new Set((conv.followups ?? []).filter((f) => f.steering || f.unconfirmed).map((f) => f.id));
    for (const f of list.filter((g) => writing.has(g.id))) this.notice(t().notices.sittingOut(AGENT_LABELS[agent]), this.post(f, agent).id);
    this.giveBack(conv, list.filter((g) => !writing.has(g.id)));
  }

  /** The run an agent is busy with: its turn in this chat rather than a side answer, when it has both. */
  private currentWork(agent: AgentId): ChatMessage | undefined {
    const running = this.conversation.messages.filter((m) => m.agent === agent && (m.status === 'streaming' || m.status === 'routing'));
    return running.filter((m) => !m.side).at(-1) ?? running.at(-1);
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
    const ctx = { ...this.routeContext(o.failover!.prefs, this.conversation.messages.length), autonomy: o.route.autonomy };
    const domain = o.route.domain ?? 'other';
    const agent = this.fallbackAgent(domain, exclude, ctx);
    const notices = t().notices;
    const until = formatReset(this.exhausted(from));
    if (!agent) {
      this.notice(notices.noTakeover(AGENT_LABELS[from], until), failed.id);
      return undefined;
    }
    this.notice(notices.takeover(AGENT_LABELS[from], until, AGENT_LABELS[agent]), failed.id);
    const route = this.deps.router.finish(agent, { ...heuristicAssessment(''), tier: o.route.tier, domain, reason: t().reasons.takeover(AGENT_LABELS[from]) }, ctx, o.route.via, true);
    // What the CEO steered the failed run with (P01S04C03) comes after its brief, in the order sent.
    const msgs = this.conversation.messages;
    const steered = msgs.slice(msgs.indexOf(failed) + 1).filter((m) => m.role === 'user' && m.steered?.includes(from));
    const brief = WORK_KINDS.has(o.kind) ? `${prompts().takeover(AGENT_LABELS[from])}\n\n${o.task}` : o.task;
    const task = steered.length ? `${brief}\n\n${ceoTask(steered.map(messageText).join('\n\n'), false)}` : brief;
    return this.dispatch({ ...o, route, task, message: undefined, failover: { ...o.failover!, exclude } });
  }

  /** Hands a plan task of an agent out of quota to a colleague; the scheduler runs it when they are free. */
  private reassign(task: PlanTask, prefs: Prefs, failed?: ChatMessage): void {
    const from = task.agent;
    const ctx = this.routeContext(prefs, this.conversation.messages.length);
    const agent = this.fallbackAgent(task.domain, [from], ctx);
    if (!agent) return;
    // The lead's model was for the first assignee.
    Object.assign(task, { agent, model: undefined, status: 'pending' });
    if (failed) task.takeoverFrom = from;
    this.notice(t().notices.reassigned(task.title, AGENT_LABELS[from], formatReset(this.exhausted(from)), AGENT_LABELS[agent]), failed?.id);
  }

  /** `ctx` without the agents that left the chat while the lead was writing: its new tasks go to members only. */
  private stillIn(ctx: RouteContext): RouteContext {
    const now = this.deps.available();
    return { ...ctx, available: ctx.available.filter((a) => now.includes(a)) };
  }

  /** The best colleague for `domain` that still has quota, `exclude` aside. */
  private fallbackAgent(domain: Domain, exclude: AgentId[], ctx: RouteContext): AgentId | undefined {
    const available = ctx.available.filter((a) => !exclude.includes(a) && !this.exhausted(a));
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
      this.notice(t().notices.sittingOut(out.map((a) => `${AGENT_LABELS[a]} (${formatReset(this.exhausted(a))})`).join(', ')), anchor);
    }
    return ok;
  }

  private apply(msg: ChatMessage, ev: AgentEvent): void {
    switch (ev.kind) {
      case 'text': {
        const last = msg.parts[msg.parts.length - 1];
        // Text after a message the run took in starts its own part, shown below that message (P01S04C06).
        const cut = msg.splits?.some((s) => s.at === msg.parts.length);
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
      case 'background':
        mergeBackground(msg, ev);
        break;
      case 'turn':
        if (ev.ended) msg.turnEnded = true;
        else {
          delete msg.turnEnded;
          // A turn a background task woke isn't the one the CEO stopped.
          delete msg.turnStopped;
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
  }

  /**
   * Chat messages this agent hasn't seen yet, as a compact transcript. `side`: for a side question's session of its
   * own — the agent's replies too, and what the replies still running have shown so far.
   */
  private contextFor(agent: AgentId, seen: number, until: number, exclude: string[], side = false): string {
    const msgs = this.conversation.messages;
    const lines: string[] = [];
    let budget = CONTEXT_CHAR_BUDGET;
    for (let i = Math.min(until, msgs.length - 1); i > seen && budget > 0; i--) {
      const m = msgs[i];
      const live = side && m.status === 'streaming';
      if (exclude.includes(m.id) || m.role === 'system' || (m.status !== 'done' && !live)) continue;
      // The agent's own replies already live in its native session (synthesis runs and side questions don't, so keep those).
      if (m.agent === agent && m.kind !== 'synthesis' && !m.side && !side && seen >= 0) continue;
      // So does what it took in mid-turn (P01S04C03); a session started afresh (the old one gone) is shown it again.
      if (m.steered?.includes(agent) && !side && seen >= 0) continue;
      const entry = formatForContext(m, live);
      if (!entry) continue;
      budget -= entry.length;
      lines.unshift(entry);
    }
    if (!lines.length) return '';
    return [prompts().newMessages, '', ...lines].join('\n');
  }

  private routeContext(prefs: Prefs, beforeIdx: number): RouteContext {
    const recent = this.conversation.messages
      .slice(Math.max(0, beforeIdx - 4), beforeIdx)
      .filter((m) => m.status === 'done' && m.role !== 'system')
      .map((m) => `[${m.role === 'user' ? 'CEO' : AGENT_LABELS[m.agent!]}]: ${truncate(messageText(m).replace(/\s+/g, ' '), 300)}`)
      .join('\n');
    const available = this.deps.available();
    return {
      available,
      manual: manualMembers(available),
      limits: this.deps.limits(),
      busy: this.busyAgents(),
      profile: prefs.profile,
      autonomy: prefs.autonomy,
      recent,
      cwd: this.deps.cwd(),
      models: prefs.models,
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

  private add(m: Omit<ChatMessage, 'id' | 'createdAt'>): ChatMessage {
    const msg: ChatMessage = { id: randomUUID(), createdAt: Date.now(), ...m };
    this.conversation.messages.push(msg);
    this.conversation.updatedAt = Date.now();
    this.deps.onChange();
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
    const lines = [...last.values()].map((m) => p.customLine(AGENT_LABELS[m.agent!], m.route?.resolvedModel ?? m.route?.model));
    return `\n\n${p.customCheck(lines.join('\n'))}`;
  }

  private notice(text: string, replyTo?: string): void {
    this.add({ role: 'system', kind: 'notice', parts: [{ type: 'text', text }], status: 'done', replyTo });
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
    const available = this.deps.available();
    const leftOut = this.deps.excluded?.() ?? [];
    const outsiders = named.filter((a) => leftOut.includes(a));
    const missing = named.filter((a) => !available.includes(a) && !leftOut.includes(a));
    if (outsiders.length) this.notice(t().notices.notMember(labels(outsiders)), anchor);
    if (missing.length) this.notice(t().notices.unavailable(labels(missing)), anchor);
    return outsiders.length > 0;
  }

  /** Why the agent asked for can't run in this chat: left out of its members, or unavailable altogether. */
  private cannotRun(agent: AgentId, anchor: string): void {
    const n = t().notices;
    this.notice((this.deps.excluded?.().includes(agent) ? n.notMember : n.unavailable)(AGENT_LABELS[agent]), anchor);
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

// ---------- Prompts ----------

export function teamBrief(agent: AgentId, cwd: string): string {
  const others = AGENT_IDS.filter((a) => a !== agent).map((a) => AGENT_LABELS[a]).join(', ');
  return prompts().teamBrief(AGENT_LABELS[agent], others, cwd);
}

/** Removes the follow-ups hanging under this run from the chat and returns them, in the order sent. */
function takeFollowups(conv: Conversation, work: string): Followup[] {
  const mine = (conv.followups ?? []).filter((f) => f.work === work && !f.unconfirmed);
  if (mine.length) {
    conv.followups = conv.followups!.filter((f) => f.work !== work || f.unconfirmed);
    tidy(conv);
  }
  return mine;
}

/** A plan whose lead was stopped while reading what was sent ahead (P01S04 D6): none of its tasks starts. */
function stopTasks(tasks: PlanTask[] | undefined): void {
  for (const t of tasks ?? []) t.status = 'stopped';
}

/** No empty list in the saved chat. */
function tidy(conv: Conversation): void {
  if (!conv.followups?.length) delete conv.followups;
}

function ceoTask(text: string, parallel: boolean): string {
  return `[CEO]: ${text}${parallel ? prompts().parallelNote : ''}`;
}

function handoffTask(from: ChatMessage[]): string {
  const one = from.length === 1;
  const quoted = from.map((m) => `${one ? '' : `### ${AGENT_LABELS[m.agent!]}\n`}"""\n${truncate(messageText(m), 8000)}\n"""`).join('\n\n');
  return prompts().handoff(one ? AGENT_LABELS[from[0].agent!] : undefined, quoted);
}

function labels(agents: AgentId[]): string {
  return agents.map((a) => AGENT_LABELS[a]).join(', ');
}

function senders(from: ChatMessage[]): string {
  return [...new Set(from.map((m) => AGENT_LABELS[m.agent!]))].join(', ');
}

/** The paragraphs of a reply that address `agent`: what is asked of it, to judge the request's size. */
function addressedTo(text: string, agent: AgentId): string {
  return text
    .split(/\n\s*\n/)
    .filter((p) => {
      const m = handoffMentions(p);
      return m.all || m.agents.includes(agent);
    })
    .join('\n\n');
}

function reviewTask(target: ChatMessage, question?: ChatMessage): string {
  const tools = target.parts
    .filter((p): p is ToolPart => p.type === 'tool')
    .slice(0, 30)
    .map((p) => `- ${p.name}${p.detail ? `: ${p.detail}` : ''}`);
  return prompts().review(
    AGENT_LABELS[target.agent!],
    question ? truncate(messageText(question), 4000) : undefined,
    truncate(messageText(target), 8000),
    tools.join('\n'),
  );
}

function reportTask(goal: string, tasks: PlanTask[], iteration: number, roster?: string): string {
  const p = prompts();
  const lines = tasks.map((task) => p.taskLine(task.id, AGENT_LABELS[task.agent], task.title, p.taskStatus[task.status]));
  return p.report(truncate(goal, 4000), iteration, lines.join('\n'), roster);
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
function clampTier(tier: Tier, min: Tier, max: Tier): Tier {
  const order: Tier[] = ['trivial', 'standard', 'hard', 'critical'];
  const i = Math.min(Math.max(order.indexOf(tier), order.indexOf(min)), order.indexOf(max));
  return order[i];
}

/** `live`: still running — what it has shown so far. */
function formatForContext(m: ChatMessage, live = false): string {
  const c = prompts().context;
  const label = AGENT_LABELS[m.agent!];
  const who =
    m.role === 'user'
      ? 'CEO'
      : m.kind === 'synthesis'
        ? c.synthesis(label)
        : m.kind === 'plan'
          ? c.plan(label)
          : m.subtitle
            ? c.task(label, m.subtitle)
            : label;
  const text = m.kind === 'plan' ? planForContext(m) : messageText(m);
  const tools = m.parts.filter((p): p is ToolPart => p.type === 'tool');
  const edits = tools.filter((p) => /edit|write/i.test(p.name) && p.detail).map((p) => p.detail);
  const actions = edits.length ? c.edited([...new Set(edits)].slice(0, 12).join(', ')) : '';
  if (!text && !actions) return '';
  const body = text.length > PER_MESSAGE_CHARS ? `${text.slice(0, PER_MESSAGE_CHARS)}${c.truncated}` : text;
  return `[${who}${live ? c.live : ''}]: ${body}${actions}\n`;
}

function planForContext(m: ChatMessage): string {
  const prose = stripPlanBlock(messageText(m));
  if (!m.plan?.length) return prose;
  const c = prompts().context;
  return [prose, '', c.tasks, ...m.plan.map((t) => `- ${t.id} → ${AGENT_LABELS[t.agent]}: ${t.title}${t.scope ? c.scope(t.scope) : ''}`)].join('\n');
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
