import { chatSpeakers } from './chatRecord';
import { basicNames } from './agents/memberTools';
import type { AgentId, Conversation, Job, JobRole, JobSight, JobStatus, JobTurnNote, JobView, JobWhy, MemberName, Prefs } from './types';

type Check = (x: unknown) => boolean;
const str: Check = x => typeof x === 'string';
const id: Check = x => typeof x === 'string' && !!x.trim();
const num: Check = x => Number.isSafeInteger(x) && Number(x) >= 0;
const flag: Check = x => x === true;
const opt = (is: Check): Check => x => x === undefined || is(x);
const list = (is: Check): Check => x => Array.isArray(x) && x.every(is);
const one = (...set: string[]): Check => x => typeof x === 'string' && set.includes(x);
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const fields = (shape: Record<string, Check>): Check => x => record(x) && Object.entries(shape).every(([k, is]) => is(x[k]));
const chat = { chat: id, number: (x: unknown) => num(x) && Number(x) > 0, name: str };
const turn = fields({ role: one('do','on','talk','nudge','his','judge','weigh','answer','read','take','mine','last'),
  who: id, message: id, at: num, window: id, stopSeen: opt(num), swap: opt(num) });
const selection = fields({ options: list(str), text: opt(str) });
const reply: Check = x => record(x) && (x.cancel === true || (record(x.answers) && Object.values(x.answers).every(selection)));
const files = list(str);
const status = one('done','blocked','question','agree','counter','answer','same','swap');
const reason = one('exit','timeout','quota','blocked','silent','unsaved','gone','mute','his','other');
const valid = fields({
  v: x => x === 1, id, rev: num, at: num, kind: one('work','result','settle','ask'),
  from: fields({ ...chat, member: id, message: id, reply: id, window: id, readonly: opt(flag) }),
  to: fields({ ...chat, member: opt(id), named: opt(flag), team: opt(flag), session: opt(id) }),
  quote: str, task: x => typeof x === 'string' && x.length <= 4000, why: opt(str),
  of: opt(fields({ message: id, who: id, at: num, text: str })), readonly: opt(flag), once: opt(flag),
  later: opt(flag), wake: one('go','tell','none'), state: one('draft','sent','queued','running','returned','judging','taking','ready','closed'),
  since: num, hold: opt(one('busy','queue','team','user','quota','his','restart')), until: opt(num), host: opt(id), quiet: opt(flag),
  opened: opt(flag), before: opt(id), resumed: opt(flag), targetReset: opt(num), sourceReset: opt(num), probing: opt(one('from','to')),
  alarm: opt(fields({ side: one('from','to'), due: num, toDue: opt(num), probe: opt(flag), both: opt(flag) })),
  waiting: opt(fields({ cards: list(id), peer: opt(num) })),
  fallback: opt(one('old','mute','busyyou')), lostAt: opt(num), notices: opt(num), unsent: opt(num),
  finalTask: opt(str), proposalReply: opt(str),
  nudge: opt(flag), by: opt(one('from','to')), handler: opt(id),
  turns: fields({ from: opt(turn), to: opt(turn) }),
  report: opt(fields({ status, text: str, files, at: num })),
  fails: list(fields({ side: one('to','from'), who: id, why: reason, text: opt(str), files, at: num, idle: opt(flag) })),
  count: fields({ runs: num, proposals: num, replies: num, questions: num, nudges: num, judges: num, probes: num }),
  own: opt(fields({ task: str, first: opt(flag), state: one('waiting','running','done','failed'), runs: num, unsent: opt(num), text: opt(str), files: opt(files) })),
  ask: opt(fields({ id, text: str, at: num, tries: num, answer: opt(str), delivered: opt(flag), fallback: opt(flag) })), settled: opt(one('agreed','theirs','ours')),
  stop: opt(fields({ by: one('card','there','tab','here'), at: num, tries: num })),
  said: opt(fields({ who: id, session: id, upto: id })), notes: opt(list(fields({ id, text: str, at: num, same: opt(flag) }))),
  answer: opt(fields({ card: id, reply, at: num, taken: opt(flag) })),
  last: opt(fields({ jobs: list(id), state: one('running','done','failed'), runs: num })),
  end: opt(one('done','failed','stopped','withdrawn','taken','declined')), ended: opt(num),
});

export function isJob(x: unknown): x is Job {
  if (!valid(x)) return false;
  const j = x as Job;
  return (j.kind !== 'ask' || !!j.readonly && !!j.to.named && !!j.to.session && !j.to.team) &&
    j.from.chat !== j.to.chat && (!j.to.named || !!j.to.member) &&
    (j.state === 'closed' ? !!j.end && j.ended !== undefined : !j.end && j.ended === undefined) &&
    (j.state !== 'running' || !!j.turns.to) && (j.state !== 'queued' || !!j.host);
}

export interface HandRequest {
  fresh?: boolean; name?: string; when?: 'later'; start?: boolean;
  chat?: number; task?: string; why?: string; member?: AgentId; mode?: 'do' | 'result' | 'draft' | 'settle' | 'ask' | 'stop'; mine?: string;
  after?: 'go' | 'tell'; take?: boolean; once?: boolean; theirs?: boolean;
}
export function handRequest(x: unknown): x is HandRequest {
  if (!record(x)) return false;
  if (x.start !== undefined) return typeof x.start === 'boolean' && chat.number(x.chat) &&
    Object.keys(x).every(k => ['chat','start','task'].includes(k)) &&
    (x.task === undefined || x.start && typeof x.task === 'string' && !!x.task.trim() && x.task.length <= 4000);
  if (x.when !== undefined && (x.when !== 'later' || !x.task || x.fresh || x.take || x.mode && x.mode !== 'do')) return false;
  if (x.mode === 'ask' && (x.take || !x.task || !chat.number(x.chat))) return false;
  if (x.mode === 'stop') return chat.number(x.chat) && Object.keys(x).every(k => k === 'mode' || k === 'chat');
  if (x.fresh !== undefined && typeof x.fresh !== 'boolean') return false;
  if (x.fresh) {
    if (x.chat !== undefined || !x.task || x.take || x.mode && x.mode !== 'do' ||
        x.theirs !== undefined || x.mine !== undefined || typeof x.name !== 'string' || !x.name.trim()) return false;
  } else if (x.name !== undefined) return false;
  return Object.keys(x).every(k => ['chat','task','why','member','mine','mode','after','take','once','theirs','fresh','name','when'].includes(k)) &&
    opt(chat.number)(x.chat) && opt(id)(x.member) && opt(id)(x.why) && opt(one('do','result','draft','settle','ask'))(x.mode) &&
    (x.mine === undefined || typeof x.mine === 'string' && !!x.mine.trim() && x.mine.length <= 4000) &&
    (x.mode !== 'draft' && x.mode !== 'settle' || !!x.task && !x.take) &&
    opt(one('go','tell'))(x.after) && [x.once, x.take, x.theirs].every(b => b === undefined || typeof b === 'boolean') &&
    (x.task === undefined ? !x.chat || x.take === true || x.mode === 'result' : typeof x.task === 'string' && !!x.task.trim() && x.task.length <= 4000);
}

export function delivery(x: unknown): x is { status: Extract<JobStatus, 'done' | 'blocked' | 'question' | 'agree' | 'counter' | 'answer' | 'same' | 'swap'>; text: string; files?: string[] } {
  return record(x) && Object.keys(x).every(k => ['status','text','files'].includes(k)) &&
    one('done','blocked','question','agree','counter','answer','same','swap')(x.status) && typeof x.text === 'string' && !!x.text.trim() && x.text.length <= 4000 && opt(files)(x.files);
}

export type JobEvent =
  | { type: 'receive'; host: string; hold?: Job['hold']; of?: Job['of'] }
  | { type: 'begin'; turn: JobTurnNote; team?: boolean; before?: JobRole; jobs?: string[] }
  | { type: 'return'; report?: Job['report']; fail?: Job['fails'][number]; nudge?: boolean; multi?: boolean }
  | { type: 'decision'; ok: boolean; task?: string; take?: boolean; multi?: boolean }
  | { type: 'plan'; task?: string; more?: boolean; mine?: string; theirs?: boolean; later?: true }
  | { type: 'send'; window: string; task?: string }
  | { type: 'resume'; window: string }
  | { type: 'leave' | 'decline' | 'integrated' | 'invalid' }
  | { type: 'mine'; report?: Job['report'] }
  | { type: 'unsent'; side: 'from' | 'to' }
  | { type: 'finish' | 'mute' | 'withdraw' | 'take' | 'unwatch' | 'restart' | 'reselect' | 'skipNudge' }
  | { type: 'stop'; by: NonNullable<Job['stop']>['by'] }
  | { type: 'seen' | 'exit'; side: 'from' | 'to' }
  | { type: 'last'; ok: boolean; stopped?: boolean };

export const limit = (j: Job) => j.once || j.kind === 'ask' ? 1 : 3;
export function succeeded(j: Job): boolean { return j.report?.status === 'done'; }
export function judgeable(j: Job): boolean {
  return j.kind !== 'ask' && (j.kind !== 'settle' || !!j.settled) && j.state === 'returned' && j.wake !== 'none' && !succeeded(j) && !j.nudge && !(j.once && j.fails.length) &&
    j.count.runs < limit(j) && j.count.judges < 2;
}

export function quotaHold(j: Job, side: JobSide, reset: number, target?: number, now = Date.now()): Job {
  const next = now + 3600_000 * 2 ** j.count.probes;
  const other = target === undefined ? Infinity : target || next;
  const receiver = other <= (reset || next);
  const at = receiver ? target : reset;
  if (!at && j.count.probes >= 3 && j.kind === 'ask' && side === 'to')
    return { ...j, state: 'returned', since: now, nudge: undefined, hold: undefined, probing: undefined,
      alarm: undefined, until: undefined, fails: [...j.fails, failedBy(j, 'quota')] };
  if (!at && j.count.probes >= 3) return { ...j, state: 'closed', since: now, end: 'failed', ended: now,
    hold: undefined, probing: undefined, alarm: undefined, until: undefined };
  return { ...j, hold: 'quota', probing: undefined, until: at || undefined,
    sourceReset: target === undefined ? undefined : reset, alarm: {
      side: receiver ? 'to' : side, due: at || next, probe: !at || undefined,
      both: target !== undefined || undefined, toDue: target !== undefined && !receiver ? other : undefined } };
}

export function wakeQuota(j: Job, now = Date.now(), receiverOnly = false): Job | undefined {
  // When the sender is gone, the receiver can run its own work only, at its own deadline.
  const a = receiverOnly && j.alarm?.toDue !== undefined ?
    { side: 'to' as const, due: j.alarm.toDue, probe: !j.targetReset } : j.alarm;
  if (j.end || j.stop || j.hold !== 'quota' || !a || now < a.due || receiverOnly && a.side !== 'to') return;
  const retry = a.side === 'to' && j.state === 'returned' && !j.nudge;
  return { ...j, hold: undefined, until: undefined, alarm: undefined, probing: a.probe ? a.side : undefined,
    sourceReset: a.side === 'to' && a.probe ? j.sourceReset : undefined,
    count: { ...j.count, probes: j.count.probes + Number(!!a.probe) },
    ...(retry && { state: 'queued', since: now }), ...(a.side === 'to' && { resumed: true, targetReset: undefined }) };
}

// No event may erase a stop or revive a closed job.
export function step(j: Job, e: JobEvent, now = Date.now()): Job | undefined {
  if (j.state === 'closed') return;
  const move = (state: Job['state'], extra: Partial<Job> = {}): Job =>
    ({ ...j, state, since: state === j.state ? j.since : now, ...extra });
  const close = (end: Job['end'], extra: Partial<Job> = {}) => move('closed', { end, ended: now, hold: undefined, alarm: undefined, until: undefined, waiting: undefined, answer: undefined, ...extra });
  if (j.state === 'draft' && !j.own) {
    if (e.type === 'decline') return close('declined');
    if (e.type === 'send') return move('sent', {
      from: { ...j.from, window: e.window },
      // A stop addressed to work before this release must leave the new work alone.
      ...(j.later && { later: undefined, at: now }),
      ...(j.later && e.task && { task: e.task, finalTask: e.task }),
    });
    return;
  }
  const occupied = j.turns.to || j.turns.from;
  if (e.type === 'seen' || e.type === 'exit') {
    const t = j.turns[e.side];
    if (!j.stop || !t) return;
    if (e.type === 'seen') return t.stopSeen ? undefined :
      move(j.state, { turns: { ...j.turns, [e.side]: { ...t, stopSeen: now } } });
    const turns = { ...j.turns };
    delete turns[e.side];
    return turns.from || turns.to ? move(j.state === 'running' && !turns.to ? 'returned' : j.state, { turns }) : close('stopped', { turns });
  }
  if (j.stop || j.hold === 'restart' && e.type !== 'resume' && e.type !== 'stop' && e.type !== 'integrated') return;
  switch (e.type) {
    case 'leave': {
      // Closing the sender cancels its own turn, not the recipient's run. Clearing
      // the sender's receipt also prevents an aborted turn from posting a job stop.
      if (j.turns.from?.role === 'take') return step(j, { type: 'stop', by: 'here' }, now);
      const extra: Partial<Job> = { wake: 'none', turns: { to: j.turns.to }, nudge: undefined };
      if (j.own && ['waiting','running'].includes(j.own.state)) extra.own = { ...j.own, state: 'failed' };
      if (j.last?.state === 'running') extra.last = { ...j.last, state: 'failed' };
      if (j.later) return close('failed', { ...extra, wake: j.wake });
      if (j.state === 'ready' || j.state === 'judging' || j.state === 'returned' && (!j.ask || j.ask.delivered))
        return close(succeeded(j) && (extra.own ?? j.own)?.state !== 'failed' ? 'done' : 'failed', extra);
      return move(j.state, extra);
    }
    case 'integrated':
      if (j.state !== 'ready' || occupied || j.last) return;
      return close(succeeded(j) && j.own?.state !== 'failed' ? 'done' : 'failed');
    case 'plan': {
      if (j.turns.from?.role !== 'weigh' || j.state !== 'judging' || j.settled) return;
      if (j.wake === 'none') return close('failed', { turns: {} });
      if (!e.task) return move(j.count.judges < 2 ? 'returned' : 'ready', { turns: {} });
      if (e.more && (j.count.proposals >= 2 || e.mine)) return;
      if ((!e.more && j.report?.status === 'counter') !== (e.theirs !== undefined)) return;
      const agreed = j.report?.status === 'agree';
      if (e.later && !e.mine) return;
      return move(e.later ? 'draft' : 'sent', { later: e.later, turns: {}, host: undefined, task: e.task, report: undefined, unsent: undefined,
        count: { ...j.count, judges: 0, nudges: 0, proposals: j.count.proposals + Number(!!e.more) },
        settled: e.more ? undefined : agreed ? 'agreed' : e.theirs ? 'theirs' : 'ours',
        finalTask: e.more ? undefined : e.task, proposalReply: e.more ? undefined : j.report?.text ?? j.proposalReply,
        // Record the agreement even after release. Finishing faster is not a dependency.
        own: e.mine ? { task: e.mine, ...(e.later && { first: true as const }), state: 'waiting', runs: 0 } : undefined });
    }
    case 'stop':
      if (j.hold === 'restart') return close('stopped', { turns: {}, stop: { by: e.by, at: now, tries: 0 } });
      if (j.state === 'ready' && j.hold !== 'quota') return;
      const stop = { by: e.by, at: now, tries: 0 };
      return occupied ? move(j.state, { stop }) : close('stopped', { stop });
    case 'unwatch':
      if (j.wake === 'none' || j.last) return;
      if (j.turns.from) return ['judge','weigh'].includes(j.turns.from.role) || j.hold === 'his' ? move(j.state, { wake: 'none' }) : undefined;
      return j.state === 'ready' || j.state === 'returned' || j.state === 'judging' ?
        close(succeeded(j) ? 'done' : 'failed', { wake: 'none' }) :
        move(j.state, { wake: 'none', own: j.own?.state === 'waiting' ? undefined : j.own });
    case 'take':
    case 'withdraw':
      if (occupied || j.settled || j.count.runs || !['sent','queued'].includes(j.state)) return;
      return close(e.type === 'take' ? 'taken' : 'withdrawn');
    case 'receive':
      if (j.state !== 'sent' || j.fallback) return;
      if (j.nudge && j.kind === 'settle' && !j.settled) return move('returned', { host: e.host, notices: undefined });
      return move('queued', { host: e.host, hold: e.hold, of: j.of ?? e.of, notices: undefined });
    case 'reselect':
      if (j.state !== 'queued' || occupied || j.lostAt === undefined || now - j.lostAt < 20000) return;
      return move('sent', { hold: undefined, host: undefined, lostAt: undefined });
    case 'begin': {
      const t = e.turn;
      if (t.role === 'his') {
        if (j.end || j.settled || j.turns.to || j.turns.from && j.turns.from.role !== 'judge' || !j.count.runs ||
            j.last || succeeded(j) || j.hold === 'restart' || j.ask && !j.ask.delivered ||
            !['sent','queued','returned','judging'].includes(j.state) || j.count.runs >= limit(j) && j.hold !== 'his') return;
        return move('running', { turns: { ...j.turns, to: t }, host: t.window, hold: 'his',
          to: { ...j.to, member: t.who, team: undefined }, report: undefined, fallback: undefined,
          nudge: undefined, alarm: undefined, until: undefined, ask: undefined, lostAt: undefined });
      }
      const parallel = j.settled && (j.turns.from?.role === 'mine' || j.turns.from?.role === 'read') &&
        (t.role === 'do' || t.role === 'on' || t.role === 'nudge');
      if (j.hold || j.turns.from && !parallel) return;
      if (t.role === 'answer' && j.from.window === t.window && j.wake !== 'none' &&
          j.ask && !j.ask.answer && j.ask.tries < 2 && ['queued','running','returned'].includes(j.state))
        return move(j.state, { turns: { ...j.turns, from: t }, handler: t.who, ask: { ...j.ask, tries: j.ask.tries + 1 } });
      if (t.role === 'read' && e.before && ['answer','judge','weigh','last','take','mine'].includes(e.before) &&
          step(j, { type: 'begin', turn: { ...t, role: e.before } }, now))
        return move(j.state, { turns: { ...j.turns, from: t } });
      const count = { ...j.count, runs: j.count.runs + 1, nudges: 0, judges: 0 };
      if (t.role === 'mine' && j.from.window === t.window && j.wake !== 'none' && !j.from.readonly && j.settled && !j.last &&
          j.own?.state === 'waiting' && j.own.runs < limit(j)) {
        return move(j.state, { handler: t.who, turns: { ...j.turns, from: t }, own: { ...j.own, state: 'running', runs: j.own.runs + 1 } });
      }
      if (j.turns.to || j.turns.from && !parallel) return;
      if (t.role === 'talk' && j.kind === 'settle' && !j.settled && j.state === 'queued' && !j.lostAt &&
          j.host === t.window && j.count.replies < j.count.proposals && j.count.replies < 2 && (!j.to.named || j.to.member === t.who))
        return move('running', { turns: { to: t }, to: { ...j.to, member: t.who },
          count: { ...j.count, nudges: 0, replies: j.count.replies + 1 } });
      if (t.role === 'last' && j.state === 'ready' && j.from.window === t.window && j.wake !== 'none' &&
          (!j.last || j.last.state === 'failed') && (j.last?.runs ?? 0) < limit(j) &&
          (j.wake === 'go' || !succeeded(j))) {
        return move('ready', { handler: t.who, turns: { from: t }, last: { jobs: j.last?.jobs ?? e.jobs ?? [j.id], state: 'running', runs: (j.last?.runs ?? 0) + 1 } });
      }
      if (j.last) return;
      if (t.role === 'on' && j.state === 'queued' && !j.lostAt && j.host === t.window && j.ask?.answer &&
          !j.ask.delivered && t.who === j.to.member)
        return move('running', { turns: { ...j.turns, to: t }, ask: { ...j.ask, delivered: true }, resumed: true });
      if (j.ask && !j.ask.delivered) return;
      if (t.role === 'do' && j.state === 'queued' && !j.lostAt && j.host === t.window && count.runs <= limit(j) &&
          (j.kind !== 'settle' || j.settled) && (!j.to.named || j.to.member === t.who)) {
        return move('running', { to: { ...j.to, member: t.who, team: e.team || undefined },
          ask: undefined, turns: { ...j.turns, to: t }, count, report: undefined });
      }
      if (j.wake === 'none') return;
      if (t.role === 'nudge' && j.state === 'returned' && j.nudge && !j.count.nudges && (!j.ask || j.ask.delivered) &&
          j.host === t.window && t.who === j.to.member && (j.kind === 'settle' && !j.settled || j.fails.at(-1)?.why === 'silent')) {
        return move('running', { turns: { ...j.turns, to: t }, nudge: undefined, count: { ...j.count, nudges: 1 } });
      }
      if (t.window !== j.from.window) return;
      if (t.role === 'weigh' && j.kind === 'settle' && !j.settled && j.state === 'returned' &&
          !j.nudge && j.count.judges < 2 && j.count.replies === j.count.proposals)
        return move('judging', { turns: { from: t }, handler: t.who, count: { ...j.count, judges: j.count.judges + 1 } });
      if (t.role === 'judge' && judgeable(j)) return move('judging', { turns: { from: t },
        handler: t.who, count: { ...j.count, judges: j.count.judges + 1 } });
      if (t.role === 'take' && j.kind !== 'ask' && !j.from.readonly && (j.kind !== 'settle' || j.settled) && count.runs <= limit(j) &&
          (j.state === 'judging' || j.state === 'sent' && j.fallback)) {
        return move('taking', { turns: { from: t }, handler: t.who, count, report: undefined });
      }
      return;
    }
    case 'unsent': {
      // Only a positive non-delivery refunds a turn. Never ask a judge to replay a broken transport.
      const role = j.turns[e.side]?.role;
      if (!role) return;
      if (role === 'mine' && j.own) {
        const n = (j.own.unsent ?? 0) + 1;
        if (j.later && n > 2) return close('failed', { turns: {}, own: { ...j.own, state: 'failed', runs: j.own.runs - 1 } });
        return move(j.state, { turns: { to: j.turns.to }, own: { ...j.own, runs: j.own.runs - 1,
          unsent: n, state: n <= 2 ? 'waiting' : 'failed' } });
      }
      const unsent = (j.unsent ?? 0) + 1;
      const extra = { turns: e.side === 'to' ? { from: j.turns.from } : {}, unsent };
      if (role === 'last' && j.last) {
        const last = { ...j.last, runs: j.last.runs - 1, state: 'failed' as const };
        return unsent <= 2 ? move('ready', { ...extra, last }) :
          close(succeeded(j) && j.own?.state !== 'failed' ? 'done' : 'failed', { ...extra, last });
      }
      if (role === 'talk' || role === 'weigh') {
        const key = role === 'talk' ? 'replies' : 'judges';
        if (unsent > 2 || j.wake === 'none') return close('failed', extra);
        return move(role === 'talk' ? 'queued' : 'returned', { ...extra, count: { ...j.count, [key]: j.count[key] - 1 } });
      }
      if (role === 'judge' || role === 'nudge') {
        const key = role === 'judge' ? 'judges' : 'nudges';
        const count = { ...j.count, [key]: j.count[key] - 1 };
        if (j.wake === 'none' || unsent > 2) return close('failed', { ...extra, count });
        return move('returned', { ...extra, count, nudge: role === 'nudge' || undefined });
      }
      if (role !== 'do' && role !== 'take') return;
      const count = { ...j.count, runs: j.count.runs - 1 };
      if (unsent > 2) return close('failed', { ...extra, count });
      return move(role === 'do' ? 'queued' : 'judging', { ...extra, count });
    }
    case 'mine': {
      if (j.turns.from?.role !== 'mine' || !j.own) return;
      // A source-first agreement releases only on a saved delivery from the whole local chain.
      const own: NonNullable<Job['own']> = { ...j.own, unsent: undefined, text: e.report?.text, files: e.report?.files,
        state: e.report?.status === 'done' ? 'done' : j.own.runs < limit(j) ? 'waiting' : 'failed' };
      if (j.later && own.state === 'done') return move('sent', { at: now, later: undefined, turns: {}, own });
      if (j.later && own.state === 'failed') return close('failed', { turns: {}, own });
      return move(j.state, { turns: { to: j.turns.to }, own });
    }
    case 'skipNudge':
      if (j.state !== 'returned' || !j.nudge) return;
      return move('returned', { nudge: undefined });
    case 'return': {
      const taking = j.turns.from?.role === 'take' && j.state === 'taking';
      if (!taking && (j.state !== 'running' || !j.turns.to) || !(e.report || e.fail)) return;
      // A proposal has its own reminder budget. An informal reply is data for
      // the sender, never a failed work attempt or an implicit agreement.
      if (j.kind === 'settle' && !j.settled) {
        if (e.report && !['agree','counter'].includes(e.report.status)) return;
        return move('returned', { turns: {}, report: e.report, unsent: undefined, probing: undefined,
          nudge: !e.report && !j.count.nudges && j.wake !== 'none' || undefined,
          proposalReply: e.report?.text ?? e.fail?.text ?? j.proposalReply });
      }
      // A nudge completes the same attempt. Replace the provisional missing report.
      const nudged = j.turns.to?.role === 'nudge';
      const earlier = nudged ? j.fails.at(-1) : undefined;
      const fail = earlier && e.fail ? { ...e.fail, files: [...new Set([...earlier.files, ...e.fail.files])],
        text: [earlier.text, e.fail.text].filter(Boolean).join('\n') || undefined } : e.fail;
      const report = earlier && e.report ? { ...e.report, files: [...new Set([...earlier.files, ...e.report.files])] } : e.report;
      const fails = nudged ? j.fails.slice(0, -1) : j.fails;
      const extra: Partial<Job> = { turns: taking || !j.turns.from ? {} : { from: j.turns.from }, report, hold: undefined, unsent: undefined,
        waiting: undefined, answer: undefined, probing: undefined, sourceReset: undefined, resumed: undefined,
        fails: fail ? [...fails, fail] : fails, by: taking ? 'from' : 'to',
        nudge: e.nudge && !nudged && !taking && (!j.ask || j.ask.delivered) && j.wake !== 'none' && e.fail?.why === 'silent' || undefined };
      if (taking && !(e.multi && j.wake === 'go' || j.settled) && e.report && (e.report.status === 'done' || j.count.runs >= limit(j)))
        return close(e.report.status === 'done' ? 'done' : 'failed', extra);
      return move('returned', extra);
    }
    case 'decision':
      if (j.turns.from?.role !== 'judge') return;
      if (j.state !== 'judging') return move(j.state, { turns: { to: j.turns.to } });
      if (j.wake === 'none') return close('failed', { turns: {} });
      if (!e.ok) return move(j.count.judges < 2 ? 'returned' : 'ready', { turns: {}, unsent: undefined });
      if (e.take && !j.from.readonly) return move('judging', { turns: {}, unsent: undefined });
      if (e.task) return move('sent', { task: e.task, before: undefined, host: undefined, turns: {}, unsent: undefined, fallback: undefined, report: undefined });
      return e.multi && j.wake === 'go' || j.settled ? move('ready', { turns: {} }) : close('failed', { turns: {}, unsent: undefined });
    case 'finish':
      if (j.state !== 'returned' || occupied || j.nudge || judgeable(j) ||
          j.own?.state === 'waiting' || j.own?.state === 'running') return;
      return j.wake === 'none' || (succeeded(j) && j.wake === 'tell') ?
        close(succeeded(j) && j.own?.state !== 'failed' ? 'done' : 'failed') : move('ready');
    case 'mute': {
      if (j.state !== 'sent' && j.state !== 'queued') return;
      const fallback = j.fallback ?? (j.hold === 'user' ? 'busyyou' : 'mute');
      const extra: Partial<Job> = { hold: undefined, host: undefined, fallback };
      if (j.wake === 'none' || j.kind === 'settle' && !j.settled) return close('failed', extra);
      return move(j.kind === 'ask' || j.from.readonly ? 'ready' : 'sent', extra);
    }
    case 'last': {
      if (j.state !== 'ready' || j.last?.state !== 'running') return;
      const extra: Partial<Job> = { turns: {}, unsent: undefined, last: { ...j.last, state: e.ok ? 'done' : 'failed' } };
      return !e.ok && !e.stopped && j.last.runs < limit(j) ? move('ready', extra) :
        close(succeeded(j) && j.own?.state !== 'failed' ? 'done' : 'failed', extra);
    }
    case 'invalid':
      return close('failed', { turns: {} });
    case 'restart':
      return move(j.state, { hold: 'restart', waiting: undefined, answer: undefined });
    case 'resume': {
      if (j.hold !== 'restart') return;
      const extra: Partial<Job> = { from: { ...j.from, window: e.window }, turns: {}, hold: undefined,
        host: undefined, lostAt: undefined, since: now, alarm: undefined, until: undefined, said: undefined };
      if (j.later && j.own?.state === 'running' && j.own.runs >= limit(j))
        return close('failed', { ...extra, own: { ...j.own, state: 'failed' } });
      if (j.own?.state === 'running') extra.own = { ...j.own, state: j.own.runs < limit(j) ? 'waiting' : 'failed' };
      if (j.last?.state === 'running') {
        extra.last = { ...j.last, state: 'failed' };
        if (j.last.runs >= limit(j)) return close(succeeded(j) && j.own?.state !== 'failed' ? 'done' : 'failed', extra);
      }
      if (j.kind === 'settle' && !j.settled && (j.state === 'running' || j.nudge)) {
        // Rebind a pending reminder to a live receiver. A lost reminder goes straight to the sender.
        const retry = !j.count.nudges && j.wake !== 'none';
        return move(retry ? 'sent' : 'returned', { ...extra, nudge: retry || undefined });
      }
      if (j.state === 'running') {
        if (j.count.runs >= limit(j))
          return move('returned', { ...extra, ask: undefined, fails: [...j.fails, failedBy(j, 'gone')] });
        return move('sent', { ...extra, ask: undefined });
      }
      if (j.state === 'taking') return j.count.runs < limit(j) ? move('judging', extra) :
        move('ready', { ...extra, fails: [...j.fails, failedBy(j, 'gone')] });
      if (j.state === 'judging' && j.turns.from && j.turns.from.role !== 'read') return move(j.count.judges < 2 ? 'returned' : 'ready', extra);
      if (j.state === 'returned' && j.nudge) return move('returned', { ...extra, nudge: undefined });
      if (j.state === 'queued' || j.state === 'returned' && j.ask && !j.ask.delivered) return move('sent', extra);
      return move(j.state, extra);
    }
  }
}

export function clean(values: Iterable<string>, ...texts: string[]): boolean {
  for (const value of values) {
    if (!value) continue;
    const short = /^[a-z0-9]{1,3}$/i.test(value);
    if (texts.some(t => short ? new RegExp('(?:^|[^a-z0-9])' + value + '(?![a-z0-9])', 'i').test(t) : t.includes(value))) return false;
  }
  return true;
}

export function handTools(enabled: boolean, tools: boolean, allowed = true): MemberName[] {
  return !enabled || !tools ? basicNames : [...basicNames, ...(allowed ? ['hand_over' as const] : []), 'report_back'];
}

export function assignee(conv: Conversation, prefs: Prefs, candidates: AgentId[], capable: (a: AgentId) => boolean,
  named?: AgentId, fallback?: (pool: AgentId[]) => AgentId | undefined): AgentId | undefined {
  if (named) return candidates.includes(named) ? named : undefined;
  const preferred = candidates.filter(capable);
  const pool = preferred.length ? preferred : candidates;
  const team = prefs.mode === 'team';
  const picked = prefs.roles?.[team ? 'lead' : 'owner'];
  if (picked && pool.includes(picked)) return picked;
  const last = chatSpeakers({ messages: conv.messages.filter(m => m.status === 'done') })[0];
  if (!team && last && pool.includes(last)) return last;
  return fallback?.(pool) ?? pool[0];
}

export type JobSide = 'from' | 'to';
export type JobRoleHere = Extract<JobRole, 'do' | 'talk' | 'weigh' | 'on' | 'read' | 'his' | 'answer' | 'last' | 'judge' | 'nudge' | 'take' | 'mine'>;
export function failedBy(j: Job, why: JobWhy, text?: string, paths: string[] = [], who?: AgentId): Job['fails'][number] {
  const from = j.turns.from?.role === 'take';
  return { side: from ? 'from' : 'to', who: who ?? (from ? j.turns.from!.who : j.to.member!), why, idle: why === 'his' ? true : undefined, text, files: paths, at: Date.now() };
}

// These facts come from the current window, not the shared file.
interface Presentation {
  unavailable?: 'old' | 'mute' | 'busyyou' | 'notsaved' | 'absent';
  opened?: boolean; needsUser?: boolean; asking?: boolean; resumed?: boolean; before?: AgentId;
  peer?: number; remote?: true; both?: true; stage?: JobView['stage'];
}

function sight(j: Job, side: JobSide, local: Presentation): JobSight {
  if (j.end === 'declined') return 'declined';
  if (j.end === 'withdrawn' || j.end === 'taken') return 'withdrawn';
  if (j.end === 'stopped') return j.stop?.by === 'there' || j.stop?.by === 'tab' ? 'stoppedthere' : 'stopped';
  if (j.stop) return j.stop.tries >= 5 && Object.values(j.turns).some(t => !t.stopSeen) ? 'nostop' : 'stopping';
  if (j.wake === 'none' && side === 'from') return 'unwatched';
  if (local.unavailable) return local.unavailable;
  if (j.hold === 'restart') return 'paused';
  if (j.state === 'draft') return 'draft';
  if (j.hold === 'quota') return 'quota';
  if (j.fallback && (j.state === 'taking' || j.state === 'sent' || !j.count.runs && !j.fails.length)) return j.fallback;
  if (j.state === 'closed' || j.state === 'ready') {
    if (j.end === 'failed' || (!j.end && (!succeeded(j) || j.own?.state === 'failed'))) return !j.report && !j.count.replies && !j.count.runs && !j.count.probes && !j.fails.length ? 'mute' :
      j.own?.state === 'failed' && succeeded(j) && j.by !== 'from' ? 'halfdone' : 'gaveup';
    return j.by === 'from' ? 'tookdone' : j.own ? 'bothdone' : 'done';
  }
  if (j.hold === 'his') return 'yours';
  if (j.kind === 'settle' && !j.settled)
    return j.report?.status === 'counter' ? 'counter' : j.report?.status === 'agree' ? 'agreed' : 'proposed';
  if (local.needsUser || j.waiting) return 'needsyou';
  if (j.ask && !j.ask.delivered) return local.asking ? 'asking' : 'asks';
  // How it was settled is the news until the first attempt ends. From then on what goes on matters, as for any job.
  const first = j.settled && !j.fails.length && j.count.runs < 2;
  if (first && (j.state === 'sent' || j.state === 'queued')) return 'settled';
  if (j.state === 'sent') return 'sent';
  if (j.state === 'queued') return j.hold === 'queue' ? 'behind' : j.hold === 'team' ? 'team' :
    j.hold === 'user' ? 'yourturn' : 'queued';
  if (j.state === 'taking') return 'taking';
  if (succeeded(j) && j.by === 'from') return 'tookdone';
  // Once delivered, only the sender's own share is still under way.
  if (succeeded(j) ? j.settled && side === 'from' : first) return 'settled';
  if (j.kind === 'ask' && j.nudge) return j.quiet ? 'quiet' : 'started';
  if (j.state === 'running') {
    if (j.ask?.delivered && j.resumed) return 'resumed';
    if (local.before || j.before && j.before !== j.to.member) return 'switched';
    if (local.resumed || j.resumed || j.turns.to?.role === 'on') return 'resumed';
    return local.opened || j.opened ? 'opened' : j.quiet ? 'quiet' : j.count.runs > 1 ? 'again' : 'started';
  }
  if (succeeded(j)) return 'done';
  const reason = j.fails.at(-1)?.why;
  return reason === 'blocked' || reason === 'silent' || reason === 'unsaved' ? reason : 'failed';
}

export function jobView(j: Job, side: JobSide, local: Presentation = {}): JobView {
  const state = sight(j, side, local);
  const actions: JobView['actions'] = [];
  // What was settled can't be taken back, not even before it begins.
  const begun = j.count.runs || j.settled;
  if (side === 'from' && !j.stop && state !== 'unwatched') {
    if (state === 'draft') {
      if (!j.own) actions.push('send');
      actions.push('decline');
    }
    else if (state === 'needsyou') actions.push('open', 'stop');
    else if (state === 'yours') actions.push('unwatch');
    else if (state === 'sent') actions.push(begun ? 'stop' : 'withdraw');
    else if (state === 'mute' && j.state === 'taking') actions.push('stop');
    else if (['asks','asking','unsaved','silent','blocked','failed','taking','counter','agreed','settled'].includes(state)) actions.push('stop');
    else if (['queued','behind','team','yourturn','started','quiet','opened','again','resumed','switched','quota','proposed'].includes(state)) {
      actions.push(begun || state === 'quota' || state === 'proposed' ? 'stop' : 'withdraw');
      // Refused while the sender is at its own share: then there is nothing to press.
      if (step(j, { type: 'unwatch' })) actions.push('unwatch');
    }
  }
  const previous = j.fails.at(-1);
  // Out of quota before anybody began: unless the user named one, it is the whole chat that has none left.
  const nobody = state === 'failed' && previous?.why === 'quota' && previous.idle && !j.to.named;
  return { state, actions, ...(j.later && { later: j.later }), who: !nobody && (j.count.runs || j.to.named || j.count.replies) ? j.to.member : undefined, team: j.to.team,
    before: local.before ?? j.before, peer: local.peer ?? j.waiting?.peer,
    remote: local.remote ?? (j.waiting && j.host !== j.from.window ? true : undefined), both: local.both ?? j.alarm?.both, stage: local.stage ??
      (j.hold !== 'restart' ? undefined : j.turns.from || j.state === 'taking' ? 'here' :
        j.state === 'running' ? 'half' : j.state === 'ready' || j.state === 'returned' ? 'done' : 'queued'),
    here: (state === 'mute' || state === 'old') && j.state !== 'taking' ? undefined : j.by === 'from' && j.end ? j.handler : j.turns.from?.who ?? j.handler ?? j.from.member,
    side: (j.stop && j.turns.from) || (j.by === 'from' && succeeded(j)) ? 'here' : undefined, settled: j.settled,
    at: j.ended ?? j.since, until: j.until, run: state === 'proposed' ? j.count.proposals : j.count.runs, limit: limit(j),
    of: j.of?.text.slice(0, 300), unwatched: side === 'to' && j.wake === 'none' ? true : undefined,
    text: j.report?.text ?? (previous?.text?.trim() ? previous.text : undefined),
    ask: j.ask && { text: j.ask.text, answer: j.ask.answer },
    fails: j.fails.map(f => ({ who: f.who, here: f.side === 'from' ? true : undefined, why: f.why, idle: f.idle,
      text: f.text?.trim() ? f.text : undefined })) };
}

export interface TabJobs { with: number[]; icon?: 'pending' | 'stopped' | 'error'; word?: 'error' | 'waiting' }
export function tabJobs(jobs: { job: Job; side: JobSide }[], conv: Pick<Conversation, 'messages'>, running: boolean): TabJobs {
  const pending: { number: number; time: number; order: number }[] = [];
  const result: TabJobs = { with: [] };
  let since = 0, shown: string | undefined;
  for (const m of conv.messages) {
    if (m.role === 'user') since = m.createdAt;
    else if (m.role === 'agent') shown = m.jobRun?.id;
  }
  // A failed run is no alarm while, or once, the sender sees to it. That goes for the run this chat ended on only:
  // a failure of its own work since then stays red.
  const handled = (id: string) => { if (id === shown && !result.word) result.icon = 'stopped'; };
  const closed = (v: JobView | undefined, side: JobSide, id: string) => {
    if (!v || (v.at ?? 0) < since) return;
    if (v.state === 'gaveup' || side === 'from' && v.state === 'halfdone') result.word = result.icon = 'error';
    else if (side === 'to' && v.state === 'tookdone') handled(id);
  };
  for (const m of conv.messages) {
    for (const c of m.jobs ?? []) closed(c.view, 'from', c.id);
    if (m.job) closed(m.job.view, 'to', m.job.id);
    if (m.status === 'streaming') for (const q of m.questions ?? []) {
      if (q.member?.chat && q.status === 'waiting') pending.push({ number: q.member.chat.number,
        time: m.createdAt, order: m.questionCuts?.find(c => c.card === q.id)?.order ?? Infinity });
    }
  }
  let waiting = false;
  for (const { job: j, side } of jobs) {
    const v = jobView(j, side);
    if (j.end) { closed(v, side, j.id); continue; }
    if (v.state === 'unwatched' || (j.later && j.state === 'draft')) continue;
    if (side === 'to' && !succeeded(j) && j.fails.length && j.state !== 'running') handled(j.id);
    if (side === 'to' && !['running','returned','judging'].includes(j.state)) continue;
    if (side === 'from' && (v.state === 'draft' || v.state === 'needsyou')) { result.word = 'waiting'; continue; }
    const m = conv.messages.find(m => side === 'from' ? m.id === j.from.reply : m.job?.id === j.id);
    pending.push({ number: side === 'from' ? j.to.number : j.from.number, time: m?.createdAt ?? j.at,
      order: m?.questionCuts?.find(c => c.card === j.id)?.order ?? Infinity });
    waiting = true;
  }
  if (waiting) {
    result.with = pending.sort((a,b) => a.time - b.time || a.order - b.order).map(p => p.number);
    if (!running && !result.icon) result.icon = 'pending';
  }
  return result;
}
