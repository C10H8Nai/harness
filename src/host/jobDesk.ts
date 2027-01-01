import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ToHost } from '../protocol';
import { t } from '../i18n';
import { invalid } from '../core/questions';
import { agentName } from '../core/appearance';
import { chatName } from '../core/chatLabel';
import { assignee, clean, delivery, failedBy, handRequest, jobView, judgeable, limit, quotaHold, wakeQuota, type HandRequest, type JobRoleHere, step, succeeded, tabJobs, type JobSide } from '../core/jobs';
import { newConversation } from '../core/orchestrator';
import { chatMembers } from '../core/members';
import { withValidPrefs } from '../core/restore';
import { prompts } from '../core/prompts';
import { exhaustedUntil, spentUntil } from '../core/quota';
import { messageText, shownAutonomy, type ChatMessage, type Conversation, type Job, type JobView, type Prefs, type QueuedView } from '../core/types';
import { JobFiles, jobId } from './jobFiles';
import { digest } from './historyLock';
import type { ChatSession } from './session';
import type { ChatStop } from '../protocol';
import type { ConversationStore } from './store';
import { summary } from './sharedHistory';

const secret = (c: Conversation) => c.messages.some(m => m.questions?.some(q =>
  q.status === 'answered' && q.questions.some(x => x.secret)));
const peer = (c: Job['to']) => '#' + c.number + ' ' + c.name;
const time = (at: number) => new Date(at).toTimeString().slice(0, 5);
const absent = { error: 'absent' };
const unavailable = { error: 'unavailable' };
const confidential = { error: 'Remove confidential answers and try again.' };
const finish = 'End this turn now. Do not wait.';
const sent = (j: Job) => j.state === 'draft' && j.later ?
  { accepted: true, chat: j.to.number, note: 'Lined up, not sent. Finish the earlier work and reviews before using hand_over with chat and start: true.' } :
  j.state === 'draft' ? { accepted: true, note: 'A draft on a card, not sent. It goes out only once the user says so. ' + finish } :
  j.end === 'declined' ? { accepted: true, note: finish } :
  { sent: true, chat: j.to.number, state: jobView(j, 'from').state, note: finish };
// Keep this a whole-message command. A supplementary instruction must reach the agent.
function continued(text: string): boolean {
  const words = text.trim().replace(/[，,。.!！、…？?]+/gu, ' ').trim().replace(/\s+/gu, ' ');
  return /^(?:好的?|嗯|請|请)? *(?:繼續做?|继续做?|接[著着]做|再[試试]一次) *(?:吧|啊|囉|啰)?$/u.test(words) ||
    /^(?:(?:ok(?:ay)?|yes|please) )?(?:continue|go on|resume|try again)(?: please)?$/iu.test(words) ||
    /^(?:(?:хорошо|да|пожалуйста) )?(?:продолжай(?:те)?|продолжи(?:те)?|попробуй(?:те)? ещ[её] раз)(?: пожалуйста)?$/iu.test(words);
}
const sameSource = (a: Job, b: Job) => a.from.chat === b.from.chat && a.from.message === b.from.message;
const collecting = (j: Job) => !j.end && j.wake !== 'none';
// Once a wake starts, its recorded job ids stay together even if the sender
// hands new work over in that turn. Unsent drafts cannot hold up either batch.
function batch(j: Job, siblings: Job[]): Job[] {
  const claim = siblings.find(x => x.last?.jobs.includes(j.id))?.last;
  if (claim) return siblings.filter(x => claim.jobs.includes(x.id));
  const claimed = new Set(siblings.flatMap(x => x.last?.jobs ?? []));
  return siblings.filter(x => x.state !== 'draft' && !claimed.has(x.id));
}
// A transcript, another member or a replacement session cannot answer from the original context.
function respondent(s: ChatSession, c: Conversation, who: string) {
  const adapter = s.deps.adapters[who];
  const id = c.sessions[who]?.id;
  return id && adapter?.memberQuestions && !adapter.forgets?.() ? digest(id) : undefined;
}
const discussing = (j: Job) => j.kind === 'settle' && !j.settled;
const sideOf = (j: Job, chat: string): JobSide | undefined => j.from.chat === chat ? 'from' : j.to.chat === chat ? 'to' : undefined;

// A retried job keeps its ID but each attempt starts at a new message.
function active(j: Job, c: Conversation) {
  const turn = j.turns.to;
  if (!turn || c.id !== j.to.chat || j.state !== 'running') return [];
  const start = c.messages.findIndex(m => m.id === turn.message);
  return start < 0 ? [] : c.messages.slice(start).filter(m => m.jobRun?.id === j.id && m.status === 'streaming');
}
function questions(runs: ChatMessage[]) {
  return runs.flatMap(m => m.questions?.filter(q => !q.member && q.status === 'waiting') ?? []);
}

function hold(s: ChatSession): Job['hold'] {
  if (s.orch.conversation.messages.some(m => m.questions?.some(q => !q.member && q.status === 'waiting'))) return 'user';
  if (s.queue.length) return 'queue';
  if (s.job || s.orch.running || s.orch.holding) return s.prefs.mode === 'team' ? 'team' : 'busy';
}

// Bind the work at receipt, before later messages can move the tail of this chat.
function original(s: ChatSession): Job['of'] {
  const c = s.orch.conversation;
  const replies = c.messages.filter(m => m.agent && !m.side && !m.answering && !m.jobRun);
  const reply = replies.find(m => m.status === 'streaming') ?? replies.reverse().find(m => m.status === 'done');
  const goal = c.messages.find(m => m.id === (reply?.goal ?? reply?.replyTo));
  if (!reply?.agent || goal?.role !== 'user' || goal.job) return;
  const text = messageText(goal);
  return { message: reply.id, at: goal.createdAt, who: reply.agent,
    text: secret(c) || !clean(s.orch.questions.secrets, text) ? '[private]' : text };
}

function answerText(j: Job) {
  const p = prompts();
  return j.ask!.fallback ? p.jobNoAnswer('#' + j.from.number) :
    p.jobAnswer(peer(j.from), agentName(j.handler ?? j.from.member), j.ask!.answer!);
}

function answered(j: Job, text?: string): Job {
  if (!j.ask) return { ...j, turns: { to: j.turns.to } };
  const ask = j.ask!;
  const fallback = !text && (ask.tries >= 2 || j.wake === 'none');
  return { ...j, turns: { to: j.turns.to }, ask: { ...ask, answer: text ||
    (fallback ? prompts().jobNoAnswer('#' + j.from.number) : undefined), fallback: fallback || undefined } };
}

function interrupted(j: Job, side: JobSide, why: 'gone' | 'exit') {
  switch (j.turns[side]?.role) {
    case 'read': return { ...j, turns: { to: j.turns.to }, said: undefined };
    case 'answer': return answered(j);
    case 'last': return step(j, { type: 'last', ok: false });
    case 'mine': return step(j, { type: 'mine' });
    case 'weigh': return step(j, { type: 'plan' });
    case 'judge': return step(j, { type: 'decision', ok: false });
    default: return step(j, { type: 'return', fail: failedBy(j, why, discussing(j) ? prompts().jobReasons[why] : undefined) });
  }
}

// The sender's later instructions stay in this conversation. Never spool their text to the shared job file.
function instructions(c: Conversation, j: Job, forgets: boolean) {
  const start = c.messages.findIndex(m => m.id === j.from.message);
  const recipients = new Map<string, Set<string>>();
  for (const m of c.messages) {
    const target = m.goal ?? m.replyTo;
    if (!m.agent || !target || m.jobRun) continue;
    const names = recipients.get(target) ?? new Set<string>();
    names.add(m.agent);
    recipients.set(target, names);
  }
  const users = (start < 0 ? [] : c.messages.slice(start + 1)).filter(m => m.role === 'user' && !m.job);
  const later = users.map(m => {
    const names = new Set([...(m.steered ?? []), ...recipients.get(m.id) ?? []]);
    return prompts().jobLine(time(m.createdAt), [...names].map(a => agentName(a)).join(', ') || '—', messageText(m));
  }).join('\n');
  const parts: string[] = [];
  let offset = 0;
  while (!forgets && offset + 12000 < later.length) {
    const end = offset + (/[\uD800-\uDBFF]/.test(later[offset + 11999]) ? 11999 : 12000);
    parts.push(later.slice(offset, end));
    offset = end;
  }
  const tail = later.slice(offset);
  return { parts, upto: users.at(-1)?.id, tail };
}

function brief(j: Job, role: JobRoleHere, readonly: boolean, later = '', parts = 1, group: Job[] = [j]): string {
  const p = prompts();
  const user = p.userTag, from = peer(j.from), to = peer(j.to);
  const run = (n: number) => n + '／' + limit(j);
  const resume = (n: number) => n > 1 ? p.jobResume(run(n)) : '';
  const files = (paths: string[]) => paths.length ? p.context.edited(paths.join(', ')).trim() : '';
  const quote = p.jobSaid(user, j.quote, later, parts);
  const last = j.fails.at(-1);
  const context = (f: Job['fails'][number]) => p.jobSoFar(f.text ?? '', f.files.join(', '));
  const join = (...lines: (string | undefined)[]) => lines.filter(Boolean).join('\n');
  switch (role) {
    case 'talk': return join(p.jobDo(user, from, j.quote, agentName(j.handler ?? j.from.member), j.task, undefined, '', true), p.jobTalk);
    case 'weigh': {
      const who = agentName(j.to.member!);
      const counter = j.report?.status === 'counter';
      return join(!j.report ? p.jobNoReply(to, who) : counter ? p.jobCounter(to, who) : p.jobAgreed(to, who),
        j.report?.text ?? j.proposalReply ?? p.jobReasons.silent, quote, p.jobWeigh(j.count.proposals < 2, counter, readonly));
    }
    case 'do': {
      if (j.kind === 'ask') return p.directQuestion(from, j.task);
      if (j.settled && j.count.runs === 1) return join(p.jobSettled(from, j.task, j.own?.task, readonly, j.own?.first), p.jobDeliver(user, '#' + j.from.number));
      const sender = agentName(j.handler ?? j.from.member);
      const by = j.of && p.jobBy(time(j.of.at), agentName(j.of.who));
      const changed = j.before && j.before !== j.to.member;
      const task = j.count.runs === 1 || j.of || changed ? p.jobDo(user, from, j.quote, sender, j.task, j.of?.text, by) : '';
      const retry = changed ? p.jobSwitch(agentName(j.before!)) : j.count.runs > 1 ? p.jobRetry(from, sender, run(j.count.runs), j.task) : '';
      return join(retry, task, p.jobDeliver(user, '#' + j.from.number, !!j.of));
    }
    case 'his': return p.jobHis(from, j.task, p.jobReasons[last?.why ?? 'other'], user);
    case 'on': return answerText(j);
    case 'read': return p.jobRead(user, 1, parts);
    case 'answer': return join(p.jobQuestion(to, agentName(j.to.member!)), j.ask!.text, quote, p.jobReply);
    case 'nudge': return j.kind === 'ask' ? p.directRemind : discussing(j) ? p.jobRemind(from) : p.jobNudge(from);
    case 'judge': return join(p.jobFailed(peer(j[j.by ?? 'to']), j.count.runs,
      last && p.jobBy(agentName(last.who), time(last.at)), last && p.jobReasons[last.why]),
      ...j.fails.map(context), quote, p.jobJudge('#' + j.to.number, limit(j) - j.count.runs, user, readonly));
    case 'take': return join(j.fallback ? p.jobUnavailable(to, j.fallback, user, false) :
      p.jobTake('#' + j.to.number, run(j.count.runs), user, group.length > 1 || !!j.settled), quote, j.task);
    case 'mine': return join(resume(j.own!.runs) + p.jobMine(j.own!.task, '#' + j.to.number, j.later), quote);
    case 'last': {
      const prefix = resume(j.last!.runs);
      const direct = (x: Job) => {
        const who = p.jobWho(peer(x.to), agentName(x.to.member!));
        const failed = x.fails.at(-1);
        return succeeded(x) ? p.directAnswer(who, x.report!.text) :
          p.directMiss(who, x.fallback === 'old' ? p.directOld : x.fallback ? p.jobReasons.mute :
            failed?.text || p.jobReasons[failed?.why ?? 'other']);
      };
      if (group.length > 1 || j.settled) {
        const include = group.filter(x => x.wake !== 'none');
        const missing = include.some(x => !succeeded(x) || x.own?.state === 'failed');
        const summaries = include.flatMap(x => {
          if (x.kind === 'ask') return [direct(x)];
          const owner = x.by === 'from' ? x.handler ?? x.from.member : x.to.member;
          const target = peer(x[x.by ?? 'to']);
          const result = succeeded(x) ? [p.jobDone(target, owner && p.jobBy(agentName(owner), time(x.report!.at))),
            x.report!.text, files(x.report!.files)] : [p.jobGaveUp(target, x.count.runs), ...x.fails.map(context)];
          if (x.proposalReply) result.push(x.proposalReply);
          if (x.own) result.push(x.own.state === 'done' ? p.jobDone(from) : p.jobGaveUp(from, x.own.runs),
            p.jobSoFar(x.own.text ?? '', (x.own.files ?? []).join(', ')));
          return result;
        });
        const plan = include.find(x => x.settled);
        return join(prefix, ...summaries, quote, plan ? p.jobBoth(user, '#' + plan.to.number) :
          include.some(succeeded) ? p.jobFollow : p.jobNoMore(user), group.length > 1 && missing ? p.jobMissing : '');
      }
      if (j.kind === 'ask') return join(direct(j), quote);
      if (j.fallback && !j.count.runs) return join(prefix + p.jobUnavailable(to, j.fallback, user, true), quote);
      let attempt = 0;
      if (!succeeded(j)) return join(prefix + p.jobGaveUp(peer(j[j.by ?? 'to']), j.count.runs),
        ...j.fails.flatMap(f => [p.jobAttempt(f.idle ? 0 : ++attempt, p.jobWho(peer(j[f.side]), agentName(f.who)),
          time(f.at), p.jobReasons[f.why]), context(f)]), quote, p.jobNoMore(user));
      const info = j.report!;
      return join(prefix + p.jobDone(to, p.jobBy(agentName(j.to.member!), time(info.at))), info.text, files(info.files), quote, p.jobFollow);
    }
  }
}

export class JobDesk {
  readonly files: JobFiles;
  private readonly windows;
  private readonly shared;
  private jobs: Job[] = [];
  private dead = false;
  private pending?: NodeJS.Timeout;
  private scanning = false;
  private again = false;
  // Parallel members and one-hop relays share the same original user message.
  private readonly stopReplies = new WeakMap<ChatMessage, Map<number, Promise<ChatStop>>>();
  private readonly forwarded = new Set<string>();

  private readonly closing = new Map<string, Promise<void>>();
  private readonly launching = new Set<string>();
  private readonly unwritten = new Map<string, (live: Job) => Job | undefined>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private reachable = new Set<string>();

  constructor(private readonly store: ConversationStore, private readonly open: () => ChatSession[],
    private readonly changed: () => void, private readonly warn: (message: string) => void,
    private readonly trusted: () => boolean, private readonly options: {
      refresh?: (agents: string[]) => Promise<void>;
      background?: (chat: Conversation) => ChatSession | undefined;
      visible?: (s: ChatSession) => boolean;
    } = {}) {
    this.windows = store.windows!;
    this.shared = store.shared!;
    this.files = new JobFiles(this.shared.dir, () => this.notify(), warn);
    store.writerReleased = this.idle;
    void Promise.all([store.ready, this.files.ready]).then(() => this.notify()).catch(() => warn('Jobs unavailable'));
  }

  dispose() {
    this.dead = true;
    if (this.store.writerReleased === this.idle) this.store.writerReleased = undefined;
    this.files.dispose();
    this.unwritten.clear();
    clearTimeout(this.pending);
    for (const timer of this.timers.values()) clearInterval(timer);
  }

  private local(chat: string) {
    return this.open().find(s => s.orch.conversation.id === chat);
  }

  private forChat(chat: string) {
    return this.jobs.flatMap(job => {
      const side = sideOf(job, chat);
      return side && !(side === 'to' && (job.state === 'draft' || job.end === 'declined')) ? [{ job, side }] : [];
    });
  }

  keeps(chat: string) {
    return this.jobs.some(j => !j.end && (j.state !== 'draft' || j.own) && j.hold !== 'restart' && (j.to.chat === chat && (j.host === this.windows.id || !j.host) ||
      j.from.chat === chat && j.from.window === this.windows.id));
  }

  destination(chat: string, id: string) {
    return this.jobs.find(j => j.id === id && j.from.chat === chat && !j.stop && !j.end && j.waiting)?.to.chat;
  }

  private visible(s: ChatSession) {
    return this.options.visible?.(s) ?? s.kind !== 'background';
  }

  private remote(c: Conversation) {
    return this.jobs.find(j => this.reachable.has(j.id) && active(j, c).length);
  }

  away(c: Conversation) {
    const j = this.remote(c);
    return j && { peer: j.waiting?.peer };
  }

  async forward(c: Conversation, command: Extract<ToHost, { type: 'answerQuestion' | 'stop' }>) {
    if (this.dead || !this.trusted() || this.store.blocked(c) !== 'busy') return;
    const seen = this.remote(c);
    if (!seen) return;
    const sent = await this.files.change(seen.id, async j => {
      if (j.stop || !j.host || j.host === this.windows.id || j.host !== seen.host ||
          j.turns.to?.message !== seen.turns.to?.message || !await this.windows.alive(j.host)) return;
      const runs = active(j, c);
      if (!runs.length) return;
      if (command.type === 'stop') {
        if (command.turn || (command.chat && command.chat !== c.id) || !command.only?.length ||
            !command.only.every(id => runs.some(m => m.id === id))) return;
        return step(j, { type: 'stop', by: 'there' });
      }
      const { cardId, reply } = command;
      const q = questions(runs).find(q => q.id === cardId);
      if (j.answer || !q || !j.waiting?.cards.includes(cardId) ||
          q.questions.some(x => x.secret) || invalid(q.questions, reply) !== undefined) return;
      return { ...j, answer: { card: cardId, reply, at: Date.now() } };
    });
    if (sent?.stop) await this.repeatStop(sent);
  }

  private readonly activeJobs = new Map<ChatSession, Job>();
  private readonly offers = new WeakMap<ChatSession, Map<string, string>>();

  // The watcher may still be displaying "queued" in the first few milliseconds of a run.
  current(s: ChatSession) {
    const active = this.activeJobs.get(s);
    // An ordinary message during a personal answer stays in the queue. It cannot take over the answer.
    if (active) return active.kind === 'ask' ? undefined : active;
    const chat = s.orch.conversation.id;
    return this.jobs.find(j => j.kind !== 'ask' && !j.stop && !j.end && j.to.chat === chat && j.count.runs &&
      !succeeded(j) && !j.last && !j.settled && (!j.ask || j.ask.delivered) && j.hold !== 'restart' &&
      (j.state === 'taking' || j.state === 'running' || j.count.runs < limit(j) &&
        ['sent','queued','returned','judging'].includes(j.state)));
  }

  paused(s: ChatSession, text: string) {
    if (!continued(text)) return;
    const chat = s.orch.conversation.id;
    return this.jobs.find(j => !j.end && !j.stop && j.hold === 'restart' && sideOf(j, chat));
  }

  async resume(s: ChatSession, job: Job, text: string) {
    if (!this.trusted() || !this.store.matches(this.store.project)) return;
    // Resume all paused requests involving this chat, including their sibling shares.
    // Take one source lock at a time; neither unrelated requests nor drafts can join.
    const chat = s.orch.conversation.id;
    const paused = (await this.files.list()).filter(j => !j.stop && !j.end && j.hold === 'restart');
    const sources = new Set<string>();
    for (const request of [job, ...paused]) {
      if (!sideOf(request, chat)) continue;
      const key = JSON.stringify([request.from.chat, request.from.message]);
      if (sources.has(key)) continue;
      sources.add(key);
      await this.files.source(request.from.chat, request.from.message, async () => {
        for (const item of paused) {
          if (!sameSource(item, request) || !await this.confirmed(item)) continue;
          await this.update(item, x => step(x, { type: 'resume', window: this.windows.id }));
        }
      });
      if (!this.local(request.from.chat) && this.options.background && await this.chosen(request.from.chat)) {
        const saved = await this.store.readSaved(request.from.chat);
        if (saved) this.options.background(saved);
      }
    }
    s.orch.joinJob(text);
    this.notify();
  }

  join(s: ChatSession, j: Job, text: string) {
    if (j.to.chat !== s.orch.conversation.id || j.stop || j.end || !['running','taking'].includes(j.state) ||
        !continued(text)) return false;
    const who = j.state === 'taking' ? j.turns.from?.who : undefined;
    s.orch.joinJob(text, { number: j.from.number, who });
    return true;
  }

  offer(s: ChatSession, j: Job, id: string, text: string) {
    const side = sideOf(j, s.orch.conversation.id);
    const turn = side && j.turns[side];
    if (!turn || !['do','on','take','mine'].includes(turn.role)) return;
    this.trackOffer(s, id, turn.message);
    void s.orch.jobInput(j.id, prompts().jobHeard(prompts().userTag, '#' + j[side!].number, text));
  }

  private trackOffer(s: ChatSession, id: string, message: string) {
    const pending = this.offers.get(s) ?? new Map<string, string>();
    this.offers.set(s, pending);
    pending.set(id, message);
  }

  private acceptSupplement(s: ChatSession, j: Job, message: string, text: string) {
    const pending = this.offers.get(s);
    if (!pending || s.job !== j.id) return unavailable;
    // A supplement forwarded by the other window has no local queue entry.
    const notes = this.jobs.find(x => x.id === j.id)?.notes?.filter(n => pending.get(n.id) === message) ?? [];
    const items = s.queue.filter(q => pending.get(q.id) === message && !q.handoff && !q.phone);
    const one = items.length + notes.length === 1;
    const note = notes.find(n => one || n.text === text);
    if (note) {
      pending.delete(note.id);
      return { accepted: true };
    }
    const item = items.find(q => one || q.text === text);
    if (!item) return unavailable;
    pending.delete(item.id);
    s.queue.splice(s.queue.indexOf(item), 1);
    s.orch.joinJob(item.text, { number: j.from.number });
    return { accepted: true };
  }

  notice(j: Job) {
    const p = prompts();
    const cached = this.jobs.find(x => x.id === j.id);
    const actual = cached && cached.rev > j.rev ? cached : j;
    const who = actual.turns.from?.role === 'take' ? actual.turns.from.who : actual.to.member;
    const now = actual.stop || actual.end === 'stopped' ? p.jobEnded.stopped :
      succeeded(actual) ? p.jobEnded.done : who && ['running','taking'].includes(actual.state) ?
        p.jobDoing(agentName(who), actual.count.runs + '／' + limit(actual)) : p.jobEnded.failed;
    return p.jobNow(peer(j.from), j.task, now);
  }

  async intervene(s: ChatSession, candidate: Job, text: string, target?: string, at = Date.now()) {
    let used = false;
    // Reserve the local session before the first await so the queue cannot overtake the user's message.
    await s.withJob(candidate.id, at, undefined, async () => {
      // The retry can win the lease just before the user speaks. Re-read before falling
      // through to a normal send, which would otherwise run "continue" a second time.
      for (let attempt = 0; attempt < 3; attempt++) {
        const j = await this.files.read(candidate.id);
        if (!j || j.end || j.stop || j.to.chat !== s.orch.conversation.id || this.dead || succeeded(j)) return;
        if (this.join(s, j, text)) { used = true; return; }
        const user = { text, target, used: false };
        await this.execute(j, 'his', s, undefined, user);
        if (user.used) { used = true; return; }
        if (attempt < 2) await delay(25);
      }
    });
    return used;
  }

  private async exchange(j: Job, s: ChatSession, who: string, message: string) {
    const requested = await this.files.change(j.id, x => {
      const turn = x.turns.from;
      if (x.stop || x.state !== 'taking' || !turn || turn.swap || turn.message !== j.turns.from?.message) return;
      return { ...x, turns: { from: { ...turn, swap: Date.now() } } };
    });
    if (!requested) return;
    const until = Date.now() + 30000;
    while (!this.dead && s.job === j.id && Date.now() < until) {
      const next = await this.files.read(j.id);
      if (!next || next.stop || next.end) return;
      if (!next.turns.from && next.hold === 'his') {
        // The old CLI has finished and committed its result. Still require its execution lease.
        const release = await this.files.run(j.id);
        if (release) {
          let acquired = false;
          try {
            const owner = await this.files.begin(j.id, { role: 'his', who, message, at: Date.now(), window: this.windows.id }, false, next.rev);
            if (owner) { acquired = true; return release; }
          } finally { if (!acquired) release(); }
        }
      }
      await delay(50);
    }
  }

  private async syncRun(j: Job, s: ChatSession) {
    if (s.job !== j.id) return;
    if (j.ask?.answer && !j.ask.delivered && !this.forwarded.has(j.ask.id)) {
      const ask = j.ask;
      this.forwarded.add(ask.id);
      // Do not block the watcher while the CLI confirms a mid-turn delivery.
      void s.orch.jobInput(j.id, answerText(j)).then(ok => ok && !this.dead ?
        this.files.change(j.id, x => !x.stop && x.ask?.id === ask.id && !x.ask.delivered &&
          x.turns.to?.message === j.turns.to?.message && x.state === 'running' ?
          { ...x, ask: { ...x.ask, delivered: true }, resumed: true } : undefined) : undefined)
        .catch(() => this.warn('Cannot record answer receipt'));
    }
    const pending = questions(active(j, s.orch.conversation));
    const cards = pending.filter(q => !q.questions.some(x => x.secret)).map(q => q.id);
    const peer = pending.length ? this.open().find(x => x !== s && this.visible(x) &&
      this.store.numbers?.get(x.orch.conversation.id)) : undefined;
    const waiting = pending.length ? { cards, peer: peer && this.store.numbers?.get(peer.orch.conversation.id) } : undefined;
    const opened = j.quiet && this.visible(s);
    if (j.answer && !j.answer.taken) {
      const accepted = await this.update(j, x => ({ ...x, answer: { ...x.answer!, taken: true } }));
      const answer = accepted?.answer;
      if (!answer) return;
      const q = questions(active(j, s.orch.conversation)).find(c => c.id === answer.card);
      if (s.job === j.id && q && !q.questions.some(x => x.secret) && invalid(q.questions, answer.reply) === undefined)
        s.orch.questions.answer(answer.card, answer.reply);
      return;
    }
    if (opened || j.answer || JSON.stringify(waiting) !== JSON.stringify(j.waiting)) {
      await this.update(j, x => ({ ...x, waiting, answer: undefined, ...(opened && { quiet: undefined, opened: true }) }));
    }
  }

  label(s: ChatSession) {
    return tabJobs(this.forChat(s.orch.conversation.id), s.orch.conversation, s.orch.running);
  }

  view(chat: string) {
    const jobs: Record<string, JobView> = {};
    const queue: QueuedView[] = [];
    for (const { job, side } of this.forChat(chat)) {
      const turn = job.turns.from;
      const asking = turn?.role === 'answer' && this.local(job.from.chat)?.orch.conversation.messages
        .some(m => m.id === turn.message && m.questions?.some(q => !q.member && q.status === 'waiting'));
      if (side === 'from' && job.finalTask) {
        const card = this.local(chat)?.orch.conversation.messages.find(m => m.id === job.from.reply)?.jobs?.find(x => x.id === job.id);
        if (card) card.task = job.finalTask ?? job.task;
      }
      jobs[job.id] = jobView(job, side, { asking });
      if (side === 'to' && job.state === 'queued' && job.hold !== 'restart') {
        const { number, name } = job.from;
        queue.push({ id: job.id, text: job.task || job.quote, job: { id: job.id, number, name, direct: job.kind === 'ask' ? true : undefined } });
      }
    }
    return { jobs, queue };
  }

  private async candidates(chat: string) {
    const chats = [];
    for (const { number, name } of await this.store.otherChats(chat) ?? []) {
      const id = this.store.numbers!.id(number);
      const c = id && await this.store.readSaved(id);
      if (!c) continue;
      const messages = [...c.messages].reverse();
      const excerpt = (m?: ChatMessage) => m ? messageText(m).slice(0, 300) : '';
      const user = excerpt(messages.find(m => m.role === 'user' && !m.job));
      const reply = excerpt(messages.find(m => m.role === 'agent' && m.status === 'done'));
      const hidden = secret(c) || !clean(this.local(c.id)?.orch.questions.secrets ?? [], user, reply);
      chats.push({ number, name, ...(!hidden && { user, reply }) });
    }
    return { chats, note: 'Nothing was sent. Pick the chat whose own work is waiting to start, then call hand_over again with chat, why and only that work as task.' };
  }

  async scheduled(c: Conversation) {
    // No file scan for the common case. Read through the watcher on a new handoff or after reload.
    if (!c.messages.some(m => m.jobs?.some(x => x.view?.later && x.view.state === 'draft'))) return [];
    const pending = (await this.files.list()).filter(j => j.from.chat === c.id && j.state === 'draft' && j.later && !j.own);
    // Don't advertise the manual override as work the model should start on its next turn.
    const ready: Job[] = [];
    for (const j of pending) if (await this.answered(c, j)) ready.push(j);
    return ready;
  }

  private async answered(c: Conversation, j: Job) {
    const question = jobId(c.id, j.from.message, j.to.chat, true);
    const card = c.messages.flatMap(m => m.jobs ?? []).find(x => x.id === question);
    if (!card) return true;
    // A question can already be archived, or have only a local failure card (no session).
    const asked = await this.files.read(question);
    return asked ? !asked.stop && succeeded(asked) && (asked.state === 'ready' || asked.end === 'done') : card.view.state === 'done';
  }

  async releaseScheduled(s: ChatSession, owner: ChatMessage, id: string, args: unknown) {
    const c = s.orch.conversation;
    if (this.dead || !this.trusted() || !this.store.matches(this.store.project) || !this.shared.holds(c) ||
        !handRequest(args) || args.start === undefined || !c.messages.includes(owner)) return unavailable;
    if (args.task && !clean(s.orch.questions.secrets, args.task)) return confidential;
    const result = await this.files.change(id, async j => {
      if (!j.later || j.own || j.state !== 'draft' || j.from.chat !== c.id || j.to.number !== args.chat ||
          !await this.confirmed(j) || owner.status !== 'streaming' || s.orch.conversation !== c) return;
      // A failed question leaves the manual button available, but a model cannot start the dependent work.
      if (args.start && !await this.answered(c, j)) return;
      return step(j, args.start ? { type: 'send', window: this.windows.id, task: args.task } : { type: 'decline' });
    });
    return result ? sent(result) : unavailable;
  }

  async send(s: ChatSession, owner: ChatMessage, source: ChatMessage, args: unknown, readonly: boolean, sentAt?: number): Promise<object> {
    const c = s.orch.conversation;
    if (this.dead || !owner.agent || source.role !== 'user' || source.job || !c.messages.includes(source) ||
        !this.trusted() || !this.store.matches(this.store.project) || !this.shared.holds(c)) return unavailable;
    if (!handRequest(args) || args.start !== undefined || args.mine !== undefined || args.theirs !== undefined) return { error: 'To start a new chat, set fresh: true with name and task, without chat. Otherwise use hand_over with chat, task, and optional mode (do, ask, result, draft or settle), after (go or tell), member, why, once. To stop work, use only mode: stop and the chat number explicitly given by the user. To see the chats first, leave out both chat and task.' };
    if (args.fresh) {
      if (continued(messageText(source)) || owner.status !== 'streaming') return unavailable;
      const name = args.name!.trim();
      if (!clean(s.orch.questions.secrets, messageText(source), args.task!, name, args.why ?? '', args.member ?? '')) return confidential;
      const prefs = c.prefs ?? s.prefs;
      const fresh = newConversation();
      fresh.name = fresh.title = name;
      fresh.prefs = { ...prefs, ...(readonly && { autonomy: 'readonly' as const }) };
      return this.dispatch(s, c, owner, source, args, readonly, false, fresh);
    }
    const n = args.chat;
    if (!n) return this.candidates(c.id);
    const mention = new RegExp('#' + n + '(?![0-9])');
    const numbered = mention.test(messageText(source));
    if (args.mode === 'stop' && !numbered) {
      // Short numeric replies apply to stops only. They cannot authorize a writable handover.
      const bare = new RegExp('^' + n + '\\s*[號号]?$');
      if (!bare.test(messageText(source).trim()) &&
          !s.orch.questions.answersFor(source).some(value => mention.test(value) || bare.test(value.trim())))
        return { error: 'Ask the user for the exact chat number before stopping work.' };
    }
    // A bare continuation can resume a recorded pause. It never authorizes a fresh delegation.
    if (continued(messageText(source))) return unavailable;
    const numbers = this.store.numbers!;
    if (!numbers.id(n)) await numbers.refresh();
    const id = numbers.id(n);
    if (id === c.id) return { error: 'That is this chat. Do the work here.' };
    const target = id ? await this.store.readSaved(id) : undefined;
    if (args.mode === 'stop') {
      if (!id || !target) return absent;
      if (sentAt === undefined || owner.status !== 'streaming' || s.orch.conversation !== c) return unavailable;
      let replies = this.stopReplies.get(source);
      if (!replies) this.stopReplies.set(source, replies = new Map());
      const result = replies.get(n) ?? this.stopAcross(id, sentAt).catch(() => 'pending' as const);
      replies.set(n, result);
      const state = await result;
      return { chat: n, state, note: t().composer.chatStop[state](n) };
    }
    if (!id || !target) {
      const key = jobId(c.id, source.id, '#' + n, args.mode === 'ask');
      if (owner.status === 'streaming' && !c.messages.some(m => m.jobs?.some(card => card.id === key))) {
        (owner.jobs ??= []).push({ id: key, number: n, name: '', task: '', kind: args.mode === 'ask' ? 'ask' : 'work',
          view: { state: 'absent', actions: [] } });
        s.orch.jobCut(owner, key);
      }
      return absent;
    }
    return this.dispatch(s, c, owner, source, args, readonly, numbered, target);
  }

  private async dispatch(s: ChatSession, c: Conversation, owner: ChatMessage, source: ChatMessage, args: HandRequest,
    readonly: boolean, numbered: boolean, target: Conversation): Promise<object> {
    const numbers = this.store.numbers!;
    const id = target.id;
    const asking = args.mode === 'ask';
    const key = jobId(c.id, source.id, id, asking);
    const issue = async (n: number) => {
      const existing = await this.files.read(key);
      if (args.take) {
        const taken = existing && await this.files.change(key, j => step(j, { type: 'take' }));
        return taken?.end === 'taken' ? { taken: true } : { error: 'Already started or unavailable' };
      }
      if (asking && (existing || c.messages.some(m => m.jobs?.some(card => card.id === key))))
        return { error: 'Already asked this chat about this message. No new question was sent.' };
      if (existing) return sent(existing);
      const other = this.local(id);
      const prefs = other && this.visible(other) ? other.prefs : target.prefs;
      const pool = prefs ? chatMembers(s.deps.available(), prefs) : s.deps.available();
      if (args.member && !pool.includes(args.member)) return { error: 'Not a member of this chat' };
      const windows = (await this.windows.windows())?.filter(w => w.chats.includes(id)) ?? [];
      const working = this.jobs.some(j => j.to.chat === id && j.state === 'running' && !j.end);
      const old = !args.fresh && (windows.some(w => !w.jobs) || (!working && !other && !windows.length && await this.shared.writing(id)));
      const quote = messageText(source);
      if (!numbered && !args.why && !args.fresh) return { error: 'Explain the choice in why' };
      const name = chatName(summary(c)), targetName = chatName(summary(target));
      if (!clean(s.orch.questions.secrets, quote, args.task ?? '', args.why ?? '', name, targetName, args.member ?? '')) return confidential;
      const number = numbers.get(c.id) ?? await numbers.assign(c.id).then(() => numbers.get(c.id));
      if (!number || owner.status !== 'streaming' || s.orch.conversation !== c) return unavailable;
      const at = Date.now();
      const settle = args.mode === 'settle';
      const member = asking ? assignee(target, prefs ?? s.prefs, pool.filter(a => respondent(s, target, a)),
        a => !!s.deps.adapters[a]?.memberQuestions, args.member) : args.member;
      if (asking && !member) {
        const text = prompts().directGone;
        (owner.jobs ??= []).push({ id: key, number: n, name: targetName, task: args.task!, kind: 'ask',
          view: { state: 'gaveup', actions: [], who: args.member, text } });
        s.orch.jobCut(owner, key);
        return { error: text };
      }
      const j: Job = { v: 1, rev: 1, id: key, at, since: at, state: args.mode === 'draft' || args.when ? 'draft' : 'sent',
        later: args.when ? true : undefined,
        kind: asking ? 'ask' : settle ? 'settle' : args.mode === 'result' ? 'result' : 'work',
        from: { chat: c.id, name, number, member: owner.agent!, message: source.id, reply: owner.id, window: this.windows.id, readonly: readonly || undefined },
        to: { chat: id, number: n, name: targetName, member, named: member ? true : undefined,
          session: asking && member ? respondent(s, target, member) : undefined },
        quote, task: args.task ?? '', why: args.why, wake: asking || settle ? 'go' : args.after ?? 'tell', once: !asking && args.once || undefined,
        readonly: asking || (readonly && !numbered) || undefined, fallback: old ? 'old' : undefined, turns: {}, fails: [],
        count: { runs: 0, proposals: settle ? 1 : 0, replies: 0, questions: 0, nudges: 0, judges: 0, probes: 0 } };
      const card = { id: key, fresh: args.fresh ? source.id : undefined, number: n, name: targetName, kind: j.kind, task: j.task, why: j.why, view: jobView(j, 'from') };
      (owner.jobs ??= []).push(card);
      s.orch.jobCut(owner, key);
      for (let i = 0; i < 3; i++) {
        await this.store.save(c, false);
        if (!this.store.saveStatus(c.id) && await this.confirmed(j)) {
          let created: Job;
          try { created = await this.files.create(j); } catch { break; }
          // The source chat writer serializes new requests. Do not retire its previous
          // draft until the replacement exists, or on an unrelated destination.
          if (!asking) await this.retireDrafts(created).catch(() => this.warn('Could not retire previous draft'));
          return old && !asking ? { ...sent(created), local: true } : sent(created);
        }
      }
      card.view = { state: 'notsaved', actions: [] };
      this.changed();
      return { error: 'Not saved. Nothing sent.' };
    };
    const result = await this.files.source(c.id, source.id, async () => {
      if (!args.fresh) return issue(args.chat!);
      // The source message survives both archival and a second wake. Check it inside
      // the same lock that publishes the card, before reserving another chat number.
      for (const m of c.messages) {
        const prior = m.jobs?.find(card => card.fresh === source.id && card.view.state !== 'notsaved');
        if (prior) return { sent: true, chat: prior.number, state: prior.view.state, note: finish, reused: true };
      }
      const failed = { error: 'Could not save the new chat. Nothing sent.' };
      let reply: Awaited<ReturnType<typeof issue>> = failed;
      try {
        await this.store.use(target, async () => {
          await this.store.save(target, false);
          if (this.store.saveStatus(id) || !await this.store.readSaved(id)) return;
          const number = await numbers.assign(id);
          if (number) reply = await issue(number);
        });
      } catch { /* A failed reservation must not leave an empty entry in history. */ }
      if (!('sent' in reply)) await this.store.remove(id).catch(() => this.warn('Could not remove the unused chat'));
      return reply;
    });
    if (!('sent' in result) || 'local' in result || 'reused' in result) return result;
    const until = Date.now() + 3000;
    while (!this.dead && Date.now() < until) {
      const current = await this.files.read(key);
      if (current && current.state !== 'sent') return sent(current);
      await delay(50);
    }
    return result;
  }

  private async retireDrafts(created: Job) {
    for (const j of await this.files.list()) {
      if (j.state !== 'draft' || j.later || j.id === created.id || j.from.chat !== created.from.chat ||
          j.to.chat !== created.to.chat || j.at > created.at) continue;
      await this.files.change(j.id, x => step(x, { type: 'decline' }));
    }
  }

  private async confirmed(j: Job) {
    const from = await this.store.readSaved(j.from.chat);
    return from?.messages.some(m => m.id === j.from.reply && m.jobs?.some(c => c.id === j.id && c.number === j.to.number));
  }

  // The end of ordinary work does not change a job file. Wake the watcher after releasing the chat writer.
  private readonly idle = (chat: string) => {
    if (this.jobs.some(j => (j.to.chat === chat && (j.state === 'queued' || j.nudge)) ||
        (j.from.chat === chat && (j.state === 'ready' || j.state === 'returned' || j.state === 'judging' || j.ask || j.fallback))))
      this.notify();
  };

  // A watcher is only a hint. Re-read the full live set even after a missed event.
  notify() {
    if (this.dead || this.pending) return;
    if (this.scanning) { this.again = true; return; }
    this.pending = setTimeout(() => {
      this.pending = undefined;
      this.scanning = true;
      void this.scan().catch(() => this.warn('Cannot read jobs')).finally(() => {
        this.scanning = false;
        if (this.again) { this.again = false; this.notify(); }
      });
    }, 20);
    this.pending.unref();
  }

  private async scan() {
    if (this.dead || !this.trusted() || !this.store.matches(this.store.project)) return;
    const next = await this.files.list();
    for (const id of this.forwarded) {
      if (!next.some(j => j.ask?.id === id || j.notes?.some(n => n.id === id))) this.forwarded.delete(id);
    }
    for (const message of this.unwritten.keys()) {
      if (!next.some(j => j.turns.to?.message === message || j.turns.from?.message === message)) this.unwritten.delete(message);
    }
    const reachable = new Set<string>();
    for (const j of next) {
      if (j.state === 'running' && j.host && j.host !== this.windows.id && await this.windows.alive(j.host))
        reachable.add(j.id);
    }
    const changed = next.length !== this.jobs.length || next.some((j,i) =>
      j.id !== this.jobs[i].id || j.rev !== this.jobs[i].rev || reachable.has(j.id) !== this.reachable.has(j.id));
    this.reachable = reachable;
    this.jobs = next;
    if (changed) this.changed();
    for (const j of next) {
      if (this.dead) return;
      try { await this.advance(j); } catch { this.warn('Cannot advance job'); }
    }
  }

  private async chosen(chat: string, fallback = true) {
    if (this.shared.owns(chat)) return true;
    if (await this.shared.writing(chat)) return false;
    const windows = await this.windows.windows();
    if (!windows) return false;
    const open = windows.filter(w => w.chats.includes(chat));
    if (open.some(w => !w.jobs)) return false;
    const available = open.length ? open : windows.filter(w => w.jobs && w.tabs.includes(chat));
    return available.length ? available.sort((a,b) => a.id.localeCompare(b.id))[0].mine : fallback;
  }

  private update(j: Job, edit: (live: Job) => Job | undefined) {
    return this.files.change(j.id, x => x.rev === j.rev ? edit(x) : undefined);
  }

  // A reader can briefly deny atomic replacement on Windows. Retry the same outcome,
  // never the CLI. If the file stays busy the normal scan picks it up after release.
  private async writeResult(id: string, side: JobSide, message: string, edit: (live: Job) => Job | undefined) {
    for (let attempt = 0; !this.dead; attempt++) {
      try {
        await this.files.change(id, x => x.turns[side]?.message !== message ? undefined :
          x.stop ? step(x, { type: 'exit', side }) : edit(x));
        return;
      } catch (error) {
        if (!['EPERM','EBUSY','EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        if (attempt === 3) {
          if (!this.dead) this.unwritten.set(message, edit);
          return;
        }
        await delay(100 * 2 ** attempt);
      }
    }
  }

  // The source writer covers the initial reply and its handoffs. Read archived siblings too:
  // a notification-only delivery can already be off the live list when the other one finishes.
  private async family(j: Job, c: Conversation) {
    const group = (await this.files.list()).filter(x => sameSource(x, j));
    const ids = new Set(group.map(x => x.id));
    for (const m of c.messages) {
      if (!m.jobs || m.id !== j.from.reply && m.replyTo !== j.from.message && m.goal !== j.from.message) continue;
      for (const card of m.jobs) {
        if (ids.has(card.id)) continue;
        const sibling = await this.files.read(card.id);
        if (sibling && sameSource(sibling, j)) group.push(sibling);
      }
    }
    return batch(j, group).sort((a,b) => a.at - b.at || a.id.localeCompare(b.id));
  }

  private async finishGroup(j: Job) {
    for (const id of j.last!.jobs) {
      if (id !== j.id) await this.files.change(id, other => sameSource(j, other) ? step(other, { type: 'integrated' }) : undefined);
    }
  }

  private async advance(j: Job) {
    if (j.end) {
      if (j.last && j.last.jobs.length > 1) await this.finishGroup(j);
      // Each live window writes its own final card. Neither side should wait to write until the other has saved.
      const source = await this.snapshot(j, 'from');
      const target = j.end === 'declined' || await this.snapshot(j, 'to');
      if (source && target) await this.files.archive(j.id);
      return;
    }
    if ((j.state === 'draft' && !j.own) || (j.hold === 'restart' && !j.stop)) return;
    // A local turn can outlive its CLI on disk if even recording the interruption
    // failed. Recheck the writer, execution lock and revision before settling it.
    for (const side of ['to','from'] as const) {
      const turn = j.turns[side], chat = j[side].chat;
      if (turn?.window !== this.windows.id || this.launching.has(chat) || this.local(chat)?.job === j.id ||
          await this.shared.writing(chat)) continue;
      const release = await this.files.run(j.id, turn.role === 'mine' ? 'own' : 'run');
      if (!release) continue;
      try {
        const result = this.unwritten.get(turn.message);
        await this.update(j, x => x.stop ? step(x, { type: 'exit', side }) :
          result ? result(x) : interrupted(x, side, 'exit'));
      } finally { release(); }
      return;
    }
    if (j.stop) {
      await this.acknowledge(j);
      return;
    }
    const me = this.windows.id;
    let from = this.local(j.from.chat);
    const to = this.local(j.to.chat);
    const sender = await this.windows.alive(j.from.window);
    const receiver = j.host && await this.windows.alive(j.host);
    const unsafe = async () => this.shared.writing(j.to.chat);
    // All windows must reach the same conclusion, even a third window that cannot act as receiver.
    const canReceive = !sender && !j.host && j.state === 'sent' && !j.fallback &&
      (to || (await this.windows.windows())?.some(w => w.jobs && (w.chats.includes(j.to.chat) || w.tabs.includes(j.to.chat))));
    if (!sender && !receiver && !canReceive) {
      if (await unsafe() || await this.shared.writing(j.from.chat)) return;
      const release = await this.files.run(j.id);
      if (!release) return;
      try {
        const own = await this.files.run(j.id, 'own');
        if (!own) return;
        try { await this.update(j, x => step(x, { type: 'restart' })); } finally { own(); }
      } finally { release(); }
      return;
    }
    if (!sender && j.turns.from && !await this.shared.writing(j.from.chat)) {
      // A read-only answer can be lost while the receiver still owns the work lease.
      const release = ['answer','read'].includes(j.turns.from.role) ? () => {} :
        await this.files.run(j.id, j.turns.from.role === 'mine' ? 'own' : 'run');
      if (!release) return;
      try { await this.update(j, x => interrupted(x, 'from', 'gone')); } finally { release(); }
      return;
    }
    // A restored but unvisited source tab has no ChatSession yet. Never manufacture a
    // sender in a window with no registration, including when both windows restarted.
    const dormant = !from && this.options.background && !j.turns.from && j.wake !== 'none' &&
      !this.closing.has(j.from.chat) && await this.chosen(j.from.chat, false);
    if (!j.turns.from && j.from.window !== me && (dormant || from && await this.chosen(j.from.chat, false))) {
      await this.update(j, x => ({ ...x, from: { ...x.from, window: me } }));
      return;
    }
    const mine = j.from.window === me;
    if (mine && dormant && (j.state === 'returned' || j.state === 'ready' || j.state === 'judging' || j.ask || j.fallback || j.own)) {
      const saved = await this.store.readSaved(j.from.chat);
      if (saved && !this.closing.has(j.from.chat)) from = this.options.background?.(saved);
    }
    const readySource = mine && from && !hold(from) ? from : undefined;
    if (j.hold === 'quota') {
      if ((mine || j.host === me && !sender) && j.alarm && Date.now() >= j.alarm.due) {
        await this.files.change(j.id, async live => {
          if (live.rev !== j.rev || !mine && await this.windows.alive(live.from.window)) return;
          return wakeQuota(live, Date.now(), !mine);
        });
      }
      return;
    }
    if (mine && j.state === 'taking' && from?.job === j.id && j.turns.from && !j.turns.from.swap) {
      const note = j.notes?.find(n => !n.same);
      if (note && !this.forwarded.has(note.id)) {
        this.forwarded.add(note.id);
        this.trackOffer(from, note.id, j.turns.from.message);
        void from.orch.jobInput(j.id, prompts().jobHeard(prompts().userTag, '#' + j.to.number, note.text))
          .then(ok => this.dead ? undefined : this.files.change(j.id, x => x.stop || x.end ? undefined :
            { ...x, notes: ok ? x.notes?.map(n => n.id === note.id ? { ...n, same: true } : n) :
              x.notes?.filter(n => n.id !== note.id) }))
          .catch(() => this.warn('Cannot record supplement receipt'));
      }
    }
    if (j.turns.from?.swap && mine && from?.job === j.id) from.orch.stopJob(j.id);
    if (j.ask && !j.ask.delivered && !j.turns.from && !j.hold && !j.last && !j.report) {
      if (!j.ask.answer && mine) {
        if (j.wake === 'none' || j.ask.tries >= 2) await this.update(j, x => answered(x));
        else if (readySource) this.launch(j, 'answer', readySource);
      }
      if (j.state === 'returned') {
        if (!receiver && mine) await this.update(j, x => ({ ...x, ask: undefined,
          fails: [...x.fails, failedBy(x, 'gone')] }));
        else if (j.ask.answer && j.host === me) await this.update(j, x => ({ ...x, state: 'queued', since: Date.now() }));
        return;
      }
    }
    if (j.hold === 'his' && j.state !== 'running') {
      // The requesting window can disappear while waiting for the old CLI to exit.
      if (mine && Date.now() - j.since >= 30000)
        await this.update(j, x => ({ ...x, state: 'closed', hold: undefined, end: 'failed', ended: Date.now(),
          fails: [...x.fails, failedBy(x, 'his')] }));
      return;
    }
    if (readySource && j.wake !== 'none' && !j.from.readonly && !j.hold && j.own?.state === 'waiting' && j.settled && !j.turns.from) {
      this.launch(j, 'mine', readySource);
      return;
    }
    if (j.state === 'sent') {
      const age = Date.now() - j.since;
      if (j.fallback) {
        if (mine && (j.kind === 'ask' || discussing(j) || j.from.readonly || j.wake === 'none')) await this.update(j, x => step(x, { type: 'mute' }));
        else if (readySource) this.launch(j, 'take', readySource);
      } else if (mine && age >= 20000) await this.update(j, x => step(x, { type: 'mute' }));
      else if (await this.chosen(j.to.chat, mine) && await this.confirmed(j)) {
        const hidden = !to || !this.visible(to) && !to.job && !hold(to);
        const saved = hidden && this.options.background && await this.store.readSaved(j.to.chat);
        const session = saved ? this.options.background?.(saved) : to;
        if (!session || this.closing.has(j.to.chat)) return;
        await this.update(j, x => step({ ...x, quiet: !this.visible(session) || undefined, opened: undefined },
          { type: 'receive', host: me, hold: hold(session), of: j.kind === 'result' ? original(session) : undefined }));
      } else if (mine && (j.notices ?? 0) < 2 && age >= ((j.notices ?? 0) + 1) * 5000) {
        await this.update(j, x => ({ ...x, notices: (x.notices ?? 0) + 1 }));
      }
      return;
    }
    if (j.state === 'queued') {
      // Waiting for other work is not lost delivery. Start the grace period at loss, not receipt.
      if (mine && !receiver) {
        if (!j.lostAt) await this.update(j, x => ({ ...x, lostAt: Date.now() }));
        else if (Date.now() - j.lostAt >= 20000) await this.update(j, x => step(x, { type: 'reselect' }));
      } else if (mine && receiver && j.lostAt) await this.update(j, x => ({ ...x, lostAt: undefined }));
      else if (mine && j.kind !== 'ask' && j.hold === 'user' && !j.from.readonly && j.wake !== 'none')
        await this.update(j, x => step(x, { type: 'mute' }));
      else if (j.host === me && to) {
        const reason = hold(to);
        if (reason !== j.hold) await this.update(j, x => ({ ...x, hold: reason }));
        else if (!reason && j.ask && !j.ask.delivered && !j.ask.answer) return;
        else if (!reason && await this.confirmed(j)) this.launch(j, discussing(j) ? 'talk' : j.ask?.answer && !j.ask.delivered ? 'on' : 'do', to);
        else if (!reason) await this.update(j, x => step(x, { type: 'invalid' }));
      } else if (j.host === me && !to) {
        await this.update(j, x => step(x, { type: 'mute' }));
      }
      return;
    }
    if (j.state === 'running' && j.host === me && to) {
      await this.syncRun(j, to);
    } else if (j.state === 'running' && !receiver && mine) {
      const release = await this.files.run(j.id);
      if (!release) return;
      try {
        if (!await unsafe()) await this.update(j, x => interrupted(x, 'to', 'gone'));
      } finally { release(); }
    } else if (j.state === 'returned' && j.nudge) {
      if (j.wake === 'none') await this.update(j, x => step(x, { type: 'skipNudge' }));
      else if (to && j.host === me && !hold(to)) this.launch(j, 'nudge', to);
      else if ((mine && !receiver) || (j.host === me && (!to || hold(to) === 'user'))) await this.update(j, x => step(x, { type: 'skipNudge' }));
    } else if (j.state === 'returned' && (mine || j.wake === 'none')) {
      if (discussing(j) && j.wake !== 'none' && j.count.judges < 2) {
        if (readySource) this.launch(j, 'weigh', readySource);
      } else if (judgeable(j)) {
        if (readySource) this.launch(j, 'judge', readySource);
      } else await this.update(j, x => step(x, { type: 'finish' }));
    } else if (j.state === 'judging' && !j.turns.from && readySource) {
      this.launch(j, 'take', readySource);
    } else if (j.state === 'ready' && !j.turns.from && readySource) {
      const pending = batch(j, this.jobs.filter(x => sameSource(x, j))).filter(collecting);
      if (pending[0]?.id === j.id && pending.every(x => x.state === 'ready' && !x.hold))
        this.launch(j, 'last', readySource);
    }
  }

  // Do not block the watcher (and hence a stop request) while a CLI is running.
  private launch(j: Job, role: JobRoleHere, s: ChatSession) {
    const c = s.orch.conversation;
    if (this.launching.has(c.id) || this.shared.owns(c.id)) return;
    this.launching.add(c.id);
    void this.store.use(c, async latest => {
      if (this.dead || this.closing.has(c.id) || this.local(c.id) !== s || s.orch.conversation !== c || hold(s)) return;
      if (latest !== c || s.orch.snapshot) s.orch.load(latest);
      // Do not install a background roster or the legacy read-only fallback on a user's session.
      const background = this.visible(s) ? undefined : withValidPrefs(latest.prefs ?? { ...s.prefs, autonomy: 'readonly' });
      await s.withJob(j.id, j.at, background, () => this.execute(j, role, s, background));
      // A desktop message queued during this job inherits this chat's writer.
      while (!this.dead && (s.orch.running || s.orch.holding)) await delay(50);
      await s.flush();
    }).catch(() => this.warn('Could not run job')).finally(() => {
      this.launching.delete(c.id);
      this.changed();
    });
  }

  // The receiving window knows its own roster and limits. Only the reset time crosses windows.
  private async reset(s: ChatSession, pool: string[]): Promise<number> {
    const limits = () => s.deps.limits();
    const guessed = pool.filter(id => limits()[id]?.exhausted?.unknown);
    if (guessed.length) await this.options.refresh?.(guessed);
    const now = Date.now();
    const times = pool.map(id => {
      const limit = limits()[id];
      if (limit?.exhausted?.unknown) return spentUntil({ ...limit, exhausted: null }) || 0;
      return exhaustedUntil(limit) ?? 0;
    }).filter(Boolean);
    return times.length ? Math.max(now, Math.ceil(Math.min(...times) * 1000)) : 0;
  }

  private async waitForQuota(j: Job, s: ChatSession, role: JobRoleHere, pool: string[]) {
    const reset = await this.reset(s, pool);
    await this.update(j, x => {
      if (role === 'on' || role === 'talk' || role === 'nudge' || role === 'do' && x.kind === 'ask') return quotaHold(x, 'to', reset);
      if (role === 'do') {
        // The sender may decide to take over. A retry ordered by that judge waits for #2 instead.
        if (x.targetReset !== undefined || x.wake === 'none') return quotaHold(x, 'to', reset);
        return { ...x, state: 'returned', since: Date.now(), targetReset: reset, by: 'to',
          fails: [...x.fails, { side: 'to', who: pool[0], why: 'quota', idle: true, files: [], at: Date.now() }] };
      }
      return quotaHold(x, 'from', reset, role === 'judge' ? x.targetReset : undefined);
    });
  }

  private async prepare(j: Job, role: JobRoleHere, s: ChatSession, prefs: Prefs, who: string) {
    const c = s.orch.conversation;
    const later = instructions(c, j, !!s.deps.adapters[who]?.forgets?.());
    const session = () => c.sessions[who]?.id;
    const parts = later.parts.length + 1;
    const done = () => ({ job: j, tail: later.tail, parts });
    if (parts === 1 || j.said && j.said.upto === later.upto && j.said.who === who && j.said.session === session()) return done();
    // Reserve the sender like an ordinary job turn. A reader never owns the execution lock or starts a retry.
    // A successful first slice must not reset the retry budget of a later one that lost its session.
    const retried = new Set<number>();
    for (let i = 0; i < later.parts.length;) {
      const message = randomUUID();
      const turn = { role, who, message, at: Date.now(), window: this.windows.id };
      const reading = await this.files.begin(j.id, { ...turn, role: 'read' }, false, j.rev, role);
      if (!reading) return;
      const prior = session();
      let stopped = false, ok = false;
      try {
        const read = await s.orch.runJob({ job: j.id, message, who, role: 'read', to: who, replyTo: j.from.message,
          text: prompts().jobRead(prompts().userTag, i + 1, parts) + '\n' + later.parts[i], prefs: { ...prefs, autonomy: 'readonly' } });
        stopped = read.status === 'stopped';
        await s.flush();
        await this.store.drain();
        ok = read.status === 'done' && !!session() && !this.store.saveStatus(c.id) &&
          (await this.store.readSaved(c.id))?.sessions[who]?.id === session();
      } catch { /* Never proceed to the writer on a missing receipt. */ }
      const reset = !!i && prior !== session();
      const failed = (!ok || reset) && retried.has(i);
      if (!ok || reset) retried.add(i);
      const next = await this.files.change(j.id, x => {
        if (x.turns.from?.message !== message) return;
        if (stopped && !x.stop) x = { ...x, stop: { by: 'here', at: Date.now(), tries: 0 } };
        if (x.stop) return step(x, { type: 'exit', side: 'from' });
        const idle: Job = { ...x, turns: { to: x.turns.to }, said: undefined };
        if (failed) {
          if (role === 'answer' && idle.ask) return answered({ ...idle, ask: { ...idle.ask, tries: 2 } });
          if (x.turns.to) return step(idle, { type: 'stop', by: 'here' });
          return { ...idle, report: undefined, state: 'closed', end: 'failed', ended: Date.now(),
            fails: [...idle.fails, { side: 'from', who, why: 'other', files: [], at: Date.now() }] };
        }
        if (ok && !reset && i === later.parts.length - 1) idle.said = { who, session: session()!, upto: later.upto! };
        return idle;
      });
      if (this.dead || !next || next.stop || next.end || failed || next.hold) return;
      j = next;
      i = reset ? 0 : ok ? i + 1 : i;
    }
    return done();
  }

  private async execute(j: Job, role: JobRoleHere, s: ChatSession, background?: Prefs, user?: { text: string; target?: string; used: boolean }) {
    const side = ['do','talk','on','his','nudge'].includes(role) ? 'to' : 'from';
    const last = role === 'last';
    const c = s.orch.conversation;
    let later = '', parts = 1;
    const base = background ?? s.prefs;
    const prefs: Prefs = { ...base, autonomy: background?.autonomy === 'readonly' ? 'readonly' :
      shownAutonomy(base, s.deps.discussionAutonomy?.()) };
    const readonly = side === 'from' ? j.from.readonly || prefs.autonomy === 'readonly' : j.readonly;
    let group = side === 'from' && ['judge','take','last'].includes(role) ? await this.family(j, c) : [j];
    if (role === 'answer' || role === 'judge' || role === 'nudge' || role === 'talk' || role === 'weigh' ||
        last && !group.some(x => x.wake !== 'none' && (succeeded(x) || x.own?.state === 'done')) || readonly) prefs.autonomy = 'readonly';
    const named = user ? user.target : side === 'to' && (j.to.named || role === 'nudge' || role === 'on') ? j.to.member : undefined;
    const pool = s.orch.jobPool(prefs).filter(a => !named || a === named);
    if (side === 'to' && j.kind === 'ask' &&
        (!named || !pool.length || respondent(s, c, named) !== j.to.session)) {
      await this.update(j, x => ({ ...x, state: 'returned', hold: undefined, since: Date.now(), nudge: undefined,
        fails: [...x.fails, { ...failedBy(x, 'gone', prompts().directGone), idle: true }] }));
      return;
    }
    const ready = pool.filter(a => {
      const limit = s.deps.limits()[a];
      return !exhaustedUntil(limit) || j.probing === side && limit?.exhausted?.unknown;
    });
    const who = s.orch.jobMember(prefs, named, side === 'from' ? j.handler ?? j.from.member : undefined,
      ready.filter(a => side !== 'to' || a !== j.before || ready.length === 1));
    if (!who && pool.length && (role !== 'nudge' || discussing(j)) && role !== 'answer' && !user) return this.waitForQuota(j, s, role, pool);
    if (!who && role === 'answer' && j.ask) {
      await this.update(j, x => answered({ ...x, ask: { ...x.ask!, tries: 2 } }));
      return;
    }
    if (!who && user) return;
    if (!who || side === 'to' && j.kind === 'result' && !j.of) {
      await this.update(j, x => step(x, { type: role === 'nudge' ? 'skipNudge' : role === 'do' ? 'mute' : 'invalid' }));
      return;
    }
    if (role === 'take' && readonly) {
      await this.update(j, x => ({ ...x, state: 'ready', since: Date.now(), from: { ...x.from, readonly: true } }));
      return;
    }
    const team = role === 'do' && !j.to.named && prefs.mode === 'team' && chatMembers(s.deps.available(), prefs).length > 1;
    if (team) prefs.roles = { ...prefs.roles, lead: who };
    if (side === 'from') {
      const prepared = await this.prepare(j, role, s, prefs, who);
      if (!prepared) return;
      j = prepared.job;
      later = prepared.tail;
      parts = prepared.parts;
    }
    const aside = role === 'his' && j.state === 'taking';
    let release = !aside && ['do','on','his','take','mine'].includes(role) ?
      await this.files.run(j.id, role === 'mine' ? 'own' : 'run') : () => {};
    if (!release) return;
    let began = false;
    const message = randomUUID();
    try {
      const begin = () => this.files.begin(j.id, { role, who, message, at: Date.now(), window: this.windows.id },
        team, user ? undefined : j.rev, undefined, last ? group.map(x => x.id) : undefined);
      const current = aside ? j : await (last ? this.files.source(j.from.chat, j.from.message, async () => {
        group = await this.family(j, c);
        const claimed = group.find(x => x.last);
        if (claimed?.end) { await this.finishGroup(claimed); return; }
        const pending = group.filter(collecting);
        if ((claimed ?? pending[0])?.id !== j.id ||
            pending.some(x => x.state !== 'ready' || x.hold || x.stop || x.turns.from)) return;
        return begin();
      }) : begin());
      if (!current) return;
      began = !aside;
      if (began) this.activeJobs.set(s, current);
      await this.closing.get(c.id);
      const live = await this.files.read(j.id);
      if (this.dead || !live || live.stop || live.end) return;
      if (user) user.used = true;
      const text = (aside ? this.notice(current) + '\n' + prompts().jobAside : brief(current, role,
        !!readonly || role === 'do' && prefs.autonomy === 'readonly', later, parts, group)) +
        (user ? '\n' + user.text : '');
      let decision: { later?: true; task?: string; take?: true; more?: boolean; theirs?: boolean; mine?: string } | undefined;
      let report: Job['report'];
      let reportedBy: string | undefined;
      const secrets = s.orch.questions.secrets;
      const result = await s.orch.runJob({ job: j.id, message, who, role, text, userText: user?.text, prefs, once: j.once,
        ordered: role === 'mine' && j.later, afterQuestion: last && group.some(x => x.kind === 'ask'),
        reportedBy: () => reportedBy, retrySend: !!current.unsent,
        to: team ? undefined : who, replyTo: side === 'from' ? j.from.message : undefined,
        mark: role !== 'talk' && role !== 'do' && role !== 'on' ? undefined : { id: j.id, kind: j.kind, number: j.from.number, name: j.from.name,
          what: role === 'talk' ? 'proposal' : role === 'on' ? 'answer' : current.count.runs > 1 ? 'again' : j.settled ? 'final' : 'job',
          task: role === 'on' ? text : j.task, view: jobView(current, side) },
        decide: async args => {
          if (decision) return unavailable;
          if (role === 'weigh') {
            if (!handRequest(args) || args.start !== undefined || args.fresh || args.chat !== undefined && args.chat !== j.to.number ||
                args.when && !args.mine || args.member && args.member !== j.to.member || args.take || !args.task ||
                args.mode && !['do','settle'].includes(args.mode))
              return { error: 'Keep the same chat and member. Use mode (do or settle), task (their work), mine (your separate work) and theirs (for a counter-proposal).' };
            if (args.mine && (readonly || args.mode === 'settle'))
              return { error: readonly ? 'This chat is read-only. Omit mine.' : 'Use mine only to finalize with mode: do.' };
            if (args.mine && args.task.trim() === args.mine.trim()) return { error: 'The two assignments must differ.' };
            const needsChoice = args.mode !== 'settle' && j.report?.status === 'counter';
            if (needsChoice && args.theirs === undefined)
              return { error: 'Set theirs: true to accept their order, or theirs: false to keep yours.' };
            if (!needsChoice && args.theirs !== undefined && j.report?.status !== 'agree')
              return { error: 'Only set theirs when finalizing a counter-proposal.' };
            if (args.mode === 'settle' && j.count.proposals >= 2) return { error: 'Proposal limit reached. Finalize with do.' };
            if (!clean(secrets, args.task, args.mine ?? '')) return confidential;
            const live = await this.files.read(j.id);
            if (live?.stop || live?.state !== 'judging' || live.turns.from?.message !== message) return unavailable;
            decision = { task: args.task, later: args.when ? true : undefined, more: args.mode === 'settle', mine: args.mine, theirs: needsChoice ? args.theirs : undefined };
            return { accepted: true, note: finish };
          }
          // Adapters may materialize omitted defaults. A judge cannot retarget or change the original policy.
          if (!handRequest(args) || args.start !== undefined || args.fresh || args.chat !== undefined && args.chat !== j.to.number ||
              args.when || args.member && args.member !== j.to.member || args.mine || args.theirs !== undefined ||
              args.mode && args.mode !== 'do' || args.once ||
              (args.take ? readonly : !args.task))
            return { error: readonly ? 'Use only task to retry this chat.' : 'Use task to retry this chat or take: true to take over.' };
          const live = await this.files.read(j.id);
          if (live?.stop || live?.state !== 'judging' || live.turns.from?.message !== message) return unavailable;
          if (args.task && !clean(secrets, args.task)) return confidential;
          // A tool call only proposes a decision. Commit it after the judge exits and its reply is saved.
          decision = args.take ? { take: true } : { task: args.task };
          return { accepted: true, note: finish };
        },
        report: async (args, turn) => {
          const statuses = role === 'talk' || role === 'nudge' && discussing(j) ? ['agree','counter'] :
            role === 'answer' ? ['answer'] : aside && !began ? ['same','swap'] : ['done','blocked'];
          const options = [...statuses];
          if (j.kind !== 'ask' && (role === 'do' || role === 'on')) options.push('question');
          if (j.kind !== 'ask' && ['do','on','take','mine'].includes(role)) options.push('same');
          const invalid = { error: `Use report_back with status (${options.join(' or ')}), text (1–4000 characters) and optional files (array of paths).` };
          if (!delivery(args) || j.kind === 'ask' && !statuses.includes(args.status)) return invalid;
          if (!clean(secrets, args.text, ...args.files ?? [])) return confidential;
          // Only a new final report can correct an earlier one. Do not reopen questions or transfers.
          if (report && !statuses.includes(args.status)) return invalid;
          if (aside && !began) {
            if (args.status === 'same' && user && clean(secrets, user.text)) {
              const note = await this.files.change(j.id, x => x.stop || x.state !== 'taking' ||
                x.turns.from?.message !== j.turns.from?.message || x.turns.from?.swap || x.notes?.some(n => n.id === message) ?
                undefined : { ...x, notes: [...x.notes ?? [], { id: message, text: user.text, at: Date.now() }] });
              if (!note) return unavailable;
              // An inbox may not support mid-turn input. Do not claim receipt just because the file was written.
              const until = Date.now() + 6000;
              while (!this.dead && Date.now() < until) {
                await delay(150);
                const current = await this.files.read(j.id);
                const receipt = current?.notes?.find(n => n.id === message);
                if (receipt?.same) return { accepted: true };
                if (!receipt || current?.stop || current?.turns.from?.message !== j.turns.from?.message) break;
              }
              return { error: 'Supplement not confirmed. Tell the user it may not have reached the active turn.' };
            }
            if (args.status !== 'swap') return invalid;
            const lock = await this.exchange(j, s, who, message);
            if (!lock) return { error: 'Transfer not confirmed. Do not edit.' };
            release = lock;
            began = true;
            return { yours: true };
          }
          if (args.status === 'question' && (role === 'do' || role === 'on')) {
            const sent = await this.files.change(j.id, x => {
              if (x.stop || x.turns.to?.message !== message || x.wake === 'none' || x.count.questions >= 2 ||
                  x.ask && !x.ask.delivered) return;
              return { ...x, ask: { id: randomUUID(), at: Date.now(), text: args.text, tries: 0 },
                count: { ...x.count, questions: x.count.questions + 1 }, resumed: undefined };
            });
            return sent ? { accepted: true } : { error: prompts().jobNoAnswer('#' + j.from.number) };
          }
          if (args.status === 'same' && ['do','on','take','mine'].includes(role))
            return this.acceptSupplement(s, j, message, args.text);
          if (!statuses.includes(args.status)) return invalid;
          if (report && reportedBy === turn && report.status === args.status && report.text === args.text &&
              JSON.stringify(report.files) === JSON.stringify(args.files ?? [])) return { error: 'Already reported' };
          reportedBy = turn;
          report = { status: args.status, text: args.text, files: args.files ?? [], at: Date.now() };
          return { accepted: true, note: finish };
        } });
      await s.flush();
      if (!began) return;
      await this.store.drain();
      await this.closing.get(c.id);
      const persisted = async () => !this.store.saveStatus(c.id) && (await this.store.readSaved(c.id))?.messages.some(m =>
        m.id === result.message && m.status === result.status && m.jobRun?.id === j.id);
      let saved = await persisted();
      for (let retry = 0; retry < 2 && !saved && !this.dead && this.shared.holds(c); retry++) {
        await this.store.save(c, false);
        await this.store.drain();
        saved = await persisted();
      }
      if (this.dead) return;
      const ok = saved && !result.missedHandoff && result.status === 'done';
      // Autopilot can start another iteration after a check. The earlier delivery no longer covers it.
      if (team && reportedBy !== result.message) report = undefined;
      const safe = !secret(c) && clean(secrets, result.text, ...result.files);
      const why = !saved ? 'unsaved' : !ok ? result.why : report ? 'blocked' : role === 'his' ? 'his' : 'silent';
      // Tool paths are inferred data. Suppress them with the rest of the run on a privacy hit.
      const paths = safe ? result.files : [];
      const delivered = ok && report && clean(secrets, report.text, ...report.files)
        ? { ...report, files: [...new Set([...report.files, ...paths])] } : undefined;
      const exhausted = why === 'quota' && (role !== 'nudge' || discussing(current) || current.kind === 'ask');
      const replacement = exhausted && role === 'do' && !named &&
        pool.some(a => a !== result.who && !exhaustedUntil(s.deps.limits()[a]));
      const reset = exhausted && !replacement ? await this.reset(s, pool) : 0;
      await this.writeResult(j.id, side, message, x => {
        if (role === 'take' && x.turns.from?.swap)
          return { ...x, turns: {}, state: 'returned', hold: 'his', since: Date.now() };
        if (role === 'judge' && x.state !== 'judging') return step(x, { type: 'decision', ok: false });
        if (result.status === 'stopped' && !last) {
          const stopped = step(x, { type: 'stop', by: side === 'from' ? 'here' : 'there' });
          return stopped && step(stopped, { type: 'exit', side });
        }
        if (role === 'answer') return answered(x, delivered?.text);
        if (side === 'to' && x.ask && !x.ask.delivered && !delivered && ok)
          return { ...x, state: 'returned', since: Date.now(), turns: { from: x.turns.from },
            waiting: undefined, answer: undefined };
        if (side === 'to' && x.ask && !x.ask.delivered)
          x = { ...x, ask: undefined };
        if (role === 'his' || role === 'on') return step(x, { type: 'return', report: delivered,
          fail: delivered?.status === 'done' ? undefined : failedBy(x, why, delivered?.text ?? (safe ? result.text.slice(0, 300) : undefined),
            delivered?.files ?? paths, result.who) });
        if (x.kind !== 'ask' && result.unsent && !report && !decision) {
          const refund = step(x, { type: 'unsent', side });
          if (refund) return refund;
        }
        // A partial read-only reply is not an answer. Resume the same session on reset,
        // without offering a handoff or spending the one reminder on a quota error.
        if (exhausted && x.kind === 'ask' && side === 'to' && !report) {
          const count = { ...x.count };
          if (role === 'nudge') count.nudges--;
          else count.runs--;
          const waiting: Job = { ...x, state: 'returned', turns: {}, count, waiting: undefined, answer: undefined,
            nudge: role === 'nudge' || undefined, since: Date.now() };
          return quotaHold(waiting, 'to', reset);
        }
        const reminder = role === 'nudge' && discussing(x);
        if (exhausted && !result.worked && !decision && !report && (role === 'talk' || role === 'weigh' || reminder)) {
          // A quota wait cannot turn a reminder into another proposal or a work attempt.
          const key = reminder ? 'nudges' : role === 'talk' ? 'replies' : 'judges';
          const next: Job = { ...x, turns: {}, state: role === 'talk' ? 'queued' : 'returned',
            nudge: reminder || undefined, count: { ...x.count, [key]: x.count[key] - 1 } };
          return pool.some(a => a !== who && !exhaustedUntil(s.deps.limits()[a])) ? next : quotaHold(next, side, reset);
        }
        if (role === 'weigh') return step(x, { type: 'plan', ...(ok ? decision : {}) });
        if (role === 'talk' || reminder) {
          const detail = safe && result.text.trim() ? result.text.slice(0, 4000) : prompts().jobReasons[why];
          return step(x, { type: 'return', report: delivered,
            fail: delivered ? undefined : failedBy(x, why, detail, paths, result.who) });
        }
        if (exhausted) {
          const idle = !result.worked && !report && !decision;
          if (role === 'do' || role === 'take') {
            const fail = failedBy(x, 'quota', safe ? result.text.slice(0, 300) : undefined, paths, result.who);
            if (idle) fail.idle = true;
            const next = step(x, { type: 'return', fail });
            if (!next) return;
            if (idle) next.count = { ...next.count, runs: next.count.runs - 1 };
            if (x.probing === 'to' && x.count.probes >= 3) return { ...next, state: 'closed', end: 'failed', ended: Date.now() };
            if (x.once || next.count.runs >= limit(next)) return next;
            if (role === 'take') return { ...next, targetReset: undefined };
            if (replacement) return { ...next, state: 'queued', before: result.who, targetReset: undefined };
            next.targetReset = reset;
            // A guessed one-hour expiry at the sender is not evidence of a refill.
            if (x.probing === 'to' && x.sourceReset !== undefined) return quotaHold(next, 'from', x.sourceReset, reset);
            if (x.probing === 'to' || x.wake === 'none' || x.targetReset !== undefined)
              return quotaHold(next, 'to', reset);
            return next;
          }
          if (!idle || x.once) return step(x, role === 'last' ? { type: 'last', ok: false } :
            role === 'mine' ? { type: 'mine' } : { type: 'decision', ok: false });
          const next = { ...x, turns: { ...x.turns, from: undefined } };
          if (role === 'last' && next.last) next.last = { ...next.last, state: 'failed', runs: next.last.runs - 1 };
          if (role === 'mine' && next.own) next.own = { ...next.own, state: 'waiting', runs: next.own.runs - 1 };
          if (role === 'judge') {
            next.state = 'returned';
            next.count = { ...next.count, judges: next.count.judges - 1 };
          }
          return pool.some(a => a !== who && !exhaustedUntil(s.deps.limits()[a])) ? next :
            quotaHold(next, 'from', reset, role === 'judge' ? x.targetReset : undefined);
        }
        if (last) return step(x, { type: 'last', ok: !!ok, stopped: result.status === 'stopped' });
        if (role === 'judge') return step(x, { type: 'decision', ok: !!ok, multi: group.length > 1, ...decision });
        if (role === 'mine') return step(x, { type: 'mine', report: delivered });
        const lost = x.kind === 'ask' && side === 'to' && !c.sessions[who];
        const detail = lost ? prompts().directGone : delivered?.text ?? (safe ? result.text.slice(0, 300) : undefined);
        const fail = delivered?.status === 'done' ? undefined : failedBy(x, why, detail || undefined, delivered?.files ?? paths, result.who);
        return step(x, { type: 'return', report: delivered, multi: group.length > 1, fail, nudge: role === 'do' && result.canReport });
      });
    } catch {
      if (began && !this.dead) await this.files.change(j.id, x => x.turns[side]?.message !== message ? undefined :
        interrupted(x, side, 'exit'));
    } finally {
      const active = this.activeJobs.get(s);
      if (active && s.queue.length && !this.dead) {
        // The queue drains synchronously, before the next watcher event.
        const latest = await this.files.read(j.id).catch(() => undefined);
        if (latest) Object.assign(active, latest, { stop: latest.stop, report: latest.report });
      }
      this.activeJobs.delete(s);
      this.offers.delete(s);
      release();
      if (began && !this.dead) await this.files.change(j.id, x => x.turns[side]?.message === message ? step(x, { type: 'exit', side }) : undefined);
    }
  }

  private async snapshot(j: Job, side: JobSide): Promise<boolean> {
    const id = j[side].chat;
    const s = this.local(id);
    const saved = await this.store.readSaved(id);
    if (!saved) return !this.shared.entry(id);
    const card = (c: Conversation) => side === 'from' ?
      c.messages.find(m => m.id === j.from.reply)?.jobs?.find(x => x.id === j.id) :
      c.messages.slice().reverse().find(m => m.job?.id === j.id)?.job;
    const view = jobView(j, side);
    const apply = (c: Conversation) => {
      const mark = card(c);
      if (!mark) return false;
      const changed = side === 'from' && j.finalTask && mark.task !== (j.finalTask ?? j.task);
      if (!changed && mark.view?.at === view.at && mark.view?.state === view.state) return false;
      if (changed) mark.task = j.finalTask ?? j.task;
      mark.view = view;
      return true;
    };
    if (!apply(saved)) {
      if (s && apply(s.orch.conversation)) this.changed();
      return true;
    }
    const writer = side === 'from' ? j.from.window : j.host ?? j.from.window;
    if (writer !== this.windows.id && await this.windows.alive(writer)) return false;
    const base = s?.orch.conversation ?? saved;
    if (s && hold(s) || this.shared.owns(id) || this.store.saveStatus(id)) return false;
    return await this.store.use(base, async latest => {
      if (latest === saved || apply(latest)) await this.store.save(latest, false);
      if (s && s.orch.conversation !== latest) apply(s.orch.conversation);
      this.changed();
    }) && !this.store.saveStatus(id);
  }

  /** Cancel inbound work before releasing the writer: an idle chat immediately picks up its next job. */
  async stopAcross(chat: string, at: number): Promise<ChatStop> {
    if (this.dead || !this.trusted() || !this.store.matches(this.store.project)) return 'unresponsive';
    const waiting = (j: Job) => j.to.chat === chat && j.at <= at && !j.stop && !j.end && !j.turns.to &&
      (j.state === 'sent' || j.state === 'queued' || j.hold === 'quota' && (j.alarm?.side === 'to' || j.alarm?.both));
    let cancelled = false, failed = false;
    const jobs = await this.files.list().catch(() => { failed = true; return []; });
    for (const job of jobs.filter(waiting)) {
      try {
        const next = await this.files.change(job.id, j => waiting(j)
          ? step(j, { type: 'withdraw' }) ?? step(j, { type: 'stop', by: 'there' }) : undefined);
        if (next) cancelled = true;
        if (next?.stop && !next.end) await this.repeatStop(next);
      } catch { failed = true; }
    }
    const here = this.receiveStop(chat);
    const result = await (here ? here(at) : this.windows.stop(chat, at));
    if (failed) return 'pending';
    if (result === 'unresponsive' && !await this.shared.writing(chat)) return cancelled ? 'stopped' : 'idle';
    return result;
  }

  /** An observer may show the same chat, even in this window. Only its bound writer can claim the file. */
  readonly receiveStop = (chat: string) => {
    if (this.dead || !this.trusted() || !this.store.matches(this.store.project)) return;
    const s = this.open().find(x => x.orch.conversation.id === chat && this.shared.holds(x.orch.conversation));
    if (!s || (!s.queue.length && s.workThrough(Infinity) === 'idle')) return;
    return async (at: number): Promise<ChatStop> => {
      const end = Date.now() + 10000;
      if (this.dead || s.orch.conversation.id !== chat || !this.shared.holds(s.orch.conversation)) return 'newer';
      s.clearThrough(at);
      if (s.workThrough(at) === 'newer') return 'newer';
      const id = s.job;
      if (id) {
        try {
          const j = await this.files.read(id);
          if (j && s.job === id && s.workThrough(at) === 'active')
            await this.stop(chat, id, j.to.chat === chat ? 'there' : 'here');
        } catch {
          if (s.job === id && s.workThrough(at) === 'active') s.orch.halt();
          return 'pending';
        }
      } else if (s.workThrough(at) === 'active') s.orch.halt();
      // The next message may inherit the same writer without an idle interval.
      while (s.orch.conversation.id === chat && s.workThrough(at) === 'active') {
        if (Date.now() >= end) return 'pending';
        await delay(25);
      }
      return 'stopped';
    };
  };

  async action(chat: string, id: string, action: string): Promise<void> {
    if (this.dead || !this.trusted() || !/^[a-f0-9]{64}$/.test(id)) return;
    if (action === 'stop') return this.stop(chat, id, 'card');
    if (action === 'send' || action === 'decline') {
      const next = await this.files.change(id, async j => {
        if (j.from.chat !== chat || j.state !== 'draft') return;
        // A settled dependency cannot be bypassed with a stale manual send.
        if (j.own) return action === 'decline' ? step(j, { type: 'stop', by: 'card' }) : undefined;
        if (action === 'decline') return step(j, { type: 'decline' });
        if (!this.store.matches(this.store.project) || !await this.confirmed(j)) return;
        return step(j, { type: 'send', window: this.windows.id });
      });
      if (next?.stop && !next.end) await this.repeatStop(next);
      return;
    }
    if (action !== 'withdraw' && action !== 'unwatch') return;
    const stopped = await this.files.change(id, j => {
      const side = sideOf(j, chat);
      if (action === 'unwatch') return side === 'from' ? step(j, { type: 'unwatch' }) : undefined;
      if (!side || !['sent','queued','running'].includes(j.state)) return;
      // A job that was tried before, has just begun, or was settled (the sender may be at its own share)
      // can no longer be taken back. It is not wanted all the same: stop it instead of ignoring the press.
      return step(j, { type: 'withdraw' }) ?? step(j, { type: 'stop', by: side === 'from' ? 'card' : 'there' });
    });
    if (stopped?.stop && !stopped.end) await this.repeatStop(stopped);
  }

  // The panel's Dispose and the tab event may describe the same close. The
  // aborted adapter must not publish a failure before the stop is recorded.
  close(chat: string) {
    const active = this.closing.get(chat);
    if (active) return active;
    const done = this.closeJobs(chat).finally(() => this.closing.delete(chat));
    this.closing.set(chat, done);
    return done;
  }

  private async closeJobs(chat: string) {
    const windows = await this.windows.windows();
    if (windows?.some(w => !w.mine && (w.chats.includes(chat) || w.tabs.includes(chat)))) return;
    for (const j of await this.files.list()) {
      if (j.state === 'draft' && (!j.own || j.from.chat !== chat)) continue;
      if (j.from.chat === chat) {
        const left = await this.files.change(j.id, x => {
          const next = step(x, { type: 'leave' });
          return next?.ask && !next.ask.answer && !next.stop ? answered(next) : next;
        });
        if (!left) continue;
        this.local(chat)?.orch.stopJob(j.id);
        if (left.stop && !left.end) await this.repeatStop(left);
      } else if (j.to.chat === chat) await this.stop(chat, j.id, 'tab');
    }
  }

  async stop(chat: string, id: string, by: NonNullable<Job['stop']>['by']) {
    const j = await this.files.change(id, x => {
      if (x[by === 'card' || by === 'here' ? 'from' : 'to'].chat !== chat) return;
      if (by === 'tab' && x.state === 'taking') return;
      if (by === 'there' && !x.turns.to) {
        // He may be speaking to the receiving chat before it has requested a swap.
        const s = this.local(chat);
        if (s?.job === id) s.orch.stopJob(id);
        return;
      }
      return step(x, { type: 'stop', by });
    });
    if (by === 'here') this.local(chat)?.orch.stopJob(id);
    if (j && !j.end) await this.repeatStop(j);
  }

  private async repeatStop(j: Job) {
    const id = j.id;
    await this.acknowledge(j);
    if (this.dead) return;
    const timer = setInterval(() => {
      void this.files.change(id, x => x.stop && x.stop.tries < 5 && Object.values(x.turns).some(t => !t.stopSeen)
        ? { ...x, stop: { ...x.stop, tries: x.stop.tries + 1 } } : undefined).then(x => {
        if (x && x.stop!.tries < 5) return;
        clearInterval(timer);
        this.timers.delete(id);
      }).catch(() => this.warn('Could not repeat stop'));
    }, 2000).unref();
    this.timers.set(id, timer);
  }

  private async acknowledge(j: Job) {
    for (const side of ['to','from'] as const) {
      const turn = j.turns[side];
      if (!turn) continue;
      if (turn.window === this.windows.id) {
        const s = this.local(j[side].chat);
        if (!s || s.job !== j.id || turn.stopSeen) continue;
        s.orch.stopJob(j.id);
        await this.files.change(j.id, x => step(x, { type: 'seen', side }));
      } else if (!await this.windows.alive(turn.window) && !await this.shared.writing(j[side].chat)) {
        const release = await this.files.run(j.id, turn.role === 'mine' ? 'own' : 'run');
        if (release) {
          release();
          await this.files.change(j.id, x => step(x, { type: 'exit', side }));
        }
      }
    }
  }
}
