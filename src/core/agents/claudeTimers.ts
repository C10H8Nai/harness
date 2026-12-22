import { truncate } from '../proc';
import type { AgentEvent, BackgroundTask, TaskTimer } from '../types';

/**
 * How a timer that never went off is noticed (P01S31 D6): checked this often, and given up once Claude has sat idle this
 * long past its time. Time is counted in checks, so what the computer slept through doesn't count: the CLI's own timer
 * is late by as much then. Tests shorten both.
 */
export const TIMER_WATCH = { every: 30_000, grace: 5 * 60_000 };

/** How far a time worked out for a job may be from when it goes off. */
const NEAR_MS = 60_000;
/**
 * How late Claude's CLI runs a repeating job (https://code.claude.com/docs/en/scheduled-tasks.md#jitter): by up to half
 * the gap to the next run, 30 minutes at most. The same each time when the gaps are equal; otherwise it varies.
 */
const MOST_LATE_MS = 30 * 60_000;
/** The one schedule the CLI doesn't tie to the clock: it runs this long after the last run (measured, 2.1.354). */
const EVERY_FIVE = '*/5 * * * *';
const FIVE_MS = 285_000;

/** The two ways Claude's CLI says a timer started a turn. It doesn't say which one. */
const WAKE_KINDS: Record<string, TaskTimer['kind']> = { loop_wakeup: 'wakeup', schedule_wakeup: 'cron' };

/** What is known of when a timer goes off next. */
interface Due {
  /** The time itself, from the CLI or its own rules: the one shown. Missing when only the range below is known. */
  dueAt?: number;
  /** It goes off no earlier and no later than this. Past `by` it is overdue; without it, nothing can be said. */
  from?: number;
  by?: number;
  /** What the time after it is counted from. */
  base?: number;
}

interface Entry {
  description?: string;
  toolId?: string;
  timer: TaskTimer;
  due: Due;
  /** Listed with the run. One a resumed session brought back is only once the process goes on for something else. */
  shown: boolean;
  /** Keeps the process going. One the user already stopped doesn't. */
  holds: boolean;
  /** How long Claude has been idle past its time. */
  late: number;
}

/**
 * The timers of one Claude process (P01S31): set with ScheduleWakeup (one at a time, each replaces the last) or with
 * CronCreate, read from the tools' results. They live in the CLI, so its process has to stay while any is waiting.
 * A result in a shape this doesn't know sets no timer here, and the run ends as it would without one.
 */
export class ClaudeTimers {
  private readonly calls = new Map<string, { name: string; input: any }>();
  private readonly entries = new Map<string, Entry>();
  private watch?: NodeJS.Timeout;

  constructor(
    private readonly emit: (e: AgentEvent) => void,
    /** `lost`: a timer was given up, so the process may have nothing left to wait for. */
    private readonly cli: { session: () => string | undefined; inTurn: () => boolean; lost: () => void },
    /** Jobs of this session that ended with their process: resuming brings them back (D7). */
    restored: BackgroundTask[] = [],
  ) {
    for (const { id, description, timer } of restored) {
      if (!timer) continue;
      // The runs it missed aren't made up for: a repeating one goes on from now.
      const due = timer.recurring ? resumed(timer, Date.now()) : given(timer, timer.dueAt);
      this.entries.set(id, { description, timer: { ...timer, dueAt: due.dueAt }, due, shown: false, holds: false, late: 0 });
    }
  }

  /** A timer is waiting to go off, so the process has to stay. */
  get waiting(): boolean {
    return [...this.entries.values()].some((x) => x.holds);
  }

  called(toolId: string, name: string, input: unknown): void {
    if (/^(?:ScheduleWakeup|Cron(?:Create|Delete|List))$/.test(name)) this.calls.set(toolId, { name, input });
  }

  answered(toolId: string, result: any, error: boolean, text: string): void {
    const call = this.calls.get(toolId);
    if (!call) return;
    this.calls.delete(toolId);
    const { name, input } = call;
    if (name === 'CronDelete') {
      // "No scheduled job with id": as gone as one just deleted.
      if (typeof input?.id === 'string' && (!error || /no scheduled job/i.test(text))) this.gone(input.id);
      return;
    }
    if (error || !result || typeof result !== 'object') return;
    if (name === 'ScheduleWakeup') {
      const dueAt = time(result.scheduledFor);
      if (dueAt || result.stopped === true) this.endWakeup('stopped');
      // Its own id each time: a task that ended never runs again, and a stop asked for the last one isn't for this one.
      if (dueAt) this.add(toolId, { kind: 'wakeup', dueAt }, line(input?.reason) ?? line(input?.prompt), toolId);
    } else if (name === 'CronCreate') {
      if (typeof result.id !== 'string' || !result.id) return;
      const cron = typeof input?.cron === 'string' ? input.cron.trim().replace(/\s+/g, ' ') : undefined;
      const dueAt = time(result.nextFireAt);
      if (!dueAt) return;
      const slot = cron && cron !== EVERY_FIVE && evenGap(cron) ? lastCron(cron, dueAt) : undefined;
      this.add(result.id, {
        kind: 'cron',
        dueAt,
        ...(cron && { cron }),
        ...(result.recurring === true && { recurring: true }),
        ...(slot && { offset: dueAt - slot }),
        ...(this.cli.session() && { session: this.cli.session() }),
      }, line(input?.prompt), toolId);
    } else if (Array.isArray(result.jobs)) {
      const jobs = new Map<unknown, any>(result.jobs.map((j: any) => [j?.id, j]));
      for (const [id, x] of [...this.entries]) {
        if (x.timer.kind !== 'cron') continue;
        const job = jobs.get(id);
        if (!job) this.gone(id);
        else if (time(job.nextFireAt)) this.update(id, x, given(x.timer, time(job.nextFireAt)));
      }
    }
  }

  /** The CLI says a timer started this turn: when, or undefined if it was something else. */
  fired(source: unknown, now = Date.now()): number | undefined {
    const kind = typeof source === 'string' && Object.hasOwn(WAKE_KINDS, source) ? WAKE_KINDS[source] : undefined;
    if (!kind) return undefined;
    if (kind === 'wakeup') {
      this.endWakeup('completed');
      return now;
    }
    const jobs = [...this.entries].filter(([, x]) => x.timer.kind === 'cron');
    const due = jobs.filter(([, x]) => x.due.from !== undefined && x.due.from <= now);
    // None due yet: one of the repeating ones went off earlier than worked out.
    const [id, x] = (due.length ? due : jobs.filter(([, j]) => j.timer.recurring)).sort(([, a], [, b]) => (a.due.by ?? Number.MAX_VALUE) - (b.due.by ?? Number.MAX_VALUE))[0] ?? [];
    if (!id || !x) return now;
    if (x.timer.recurring) this.update(id, x, nextDue(x.timer, now, due.length ? x.due.base : undefined));
    else this.end(id, x, 'completed');
    return now;
  }

  /** A turn ended. `held`: the process goes on, and with it the jobs a resumed session brought back: they show now. */
  turnEnded(held: boolean): void {
    if (!held) return;
    for (const [id, x] of this.entries) if (!x.shown) this.show(id, x);
  }

  close(): void {
    clearInterval(this.watch);
    this.watch = undefined;
  }

  private add(id: string, timer: TaskTimer, description: string | undefined, toolId: string): void {
    const x: Entry = { timer, due: given(timer, timer.dueAt), description, toolId, shown: true, holds: true, late: 0 };
    this.entries.set(id, x);
    this.show(id, x);
    this.watch ??= setInterval(() => this.check(), TIMER_WATCH.every);
  }

  private show(id: string, x: Entry): void {
    x.shown = true;
    this.emit({ kind: 'background', id, status: 'running', timer: x.timer, ...(x.description && { description: x.description }), ...(x.toolId && { toolId: x.toolId }) });
  }

  private update(id: string, x: Entry, due: Due): void {
    x.due = due;
    x.timer = { ...x.timer, dueAt: due.dueAt };
    x.late = 0;
    if (x.shown) this.emit({ kind: 'background', id, timer: x.timer });
  }

  private end(id: string, x: Entry, status: BackgroundTask['status']): void {
    this.entries.delete(id);
    if (x.shown) this.emit({ kind: 'background', id, status });
  }

  private endWakeup(status: BackgroundTask['status']): void {
    for (const [id, x] of [...this.entries]) if (x.timer.kind === 'wakeup') this.end(id, x, status);
  }

  /** The CLI no longer has the job, whichever run of the session set it. */
  private gone(id: string): void {
    const x = this.entries.get(id);
    if (x) this.end(id, x, 'stopped');
    this.emit({ kind: 'timer_gone', id });
  }

  private check(now = Date.now()): void {
    let lost = false;
    for (const [id, x] of [...this.entries]) {
      // In a turn, what falls due waits for it to end.
      if (!x.holds || x.due.by === undefined || now <= x.due.by || this.cli.inTurn()) x.late = 0;
      else if ((x.late += TIMER_WATCH.every) >= TIMER_WATCH.grace) {
        this.end(id, x, 'unknown');
        lost = true;
      }
    }
    if (lost) this.cli.lost();
  }
}

/** A time the CLI gave. */
function given(timer: TaskTimer, dueAt: number | undefined): Due {
  if (!dueAt) return {};
  // With equal gaps the delay is known, so the next one follows from this time; otherwise from the scheduled minute.
  const base = timer.offset !== undefined || !timer.cron ? dueAt : lastCron(timer.cron, dueAt);
  return { dueAt, from: dueAt - NEAR_MS, by: dueAt, base };
}

/**
 * When a repeating job goes off after it did at `now`: the CLI only gives the first time. `base`: what the run that just
 * went off was counted from, when it was the one expected.
 */
function nextDue(timer: TaskTimer, now: number, base = now): Due {
  const { cron, offset } = timer;
  if (!cron) return {};
  if (cron === EVERY_FIVE) return given(timer, now + FIVE_MS);
  const after = Math.max(base, now);
  if (offset !== undefined) {
    const slot = nextCron(cron, after - offset);
    return given(timer, slot && slot + offset);
  }
  const slot = nextCron(cron, after);
  const following = slot && nextCron(cron, slot);
  if (!slot || !following) return {};
  return { from: slot - NEAR_MS, by: slot + Math.min(MOST_LATE_MS, (following - slot) / 2), base: slot };
}

/** When a repeating job goes off first in a session resumed at `now`. */
function resumed(timer: TaskTimer, now: number): Due {
  // Counted from a run this process didn't see.
  return timer.cron === EVERY_FIVE ? { from: now, by: now + 5 * MINUTE } : nextDue(timer, now);
}

const MINUTE = 60_000;
/** Lowest and highest of minute, hour, day of the month, month and day of the week (7 is Sunday too). */
const FIELDS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;

interface Cron {
  fields: Set<number>[];
  /** Both days are given: either one matching will do, as in every cron. */
  eitherDay: boolean;
}

/** A five-field expression of numbers, ranges, lists and steps, in local time. Undefined for anything else. */
function parseCron(expression: string): Cron | undefined {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== FIELDS.length) return undefined;
  const fields: Set<number>[] = [];
  for (const [i, part] of parts.entries()) {
    const [low, high] = FIELDS[i];
    const values = new Set<number>();
    for (const item of part.split(',')) {
      const m = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
      if (!m) return undefined;
      const step = Number(m[3] ?? 1);
      const from = Number(m[1] ?? low);
      const to = Number(m[2] ?? (m[1] === undefined || m[3] !== undefined ? high : from));
      if (!step || from < low || to > high || from > to) return undefined;
      for (let n = from; n <= to; n += step) values.add(i === 4 ? n % 7 : n);
    }
    fields.push(values);
  }
  return { fields, eitherDay: !parts[2].startsWith('*') && !parts[4].startsWith('*') };
}

function onDay({ fields, eitherDay }: Cron, d: Date): boolean {
  const day = fields[2].has(d.getDate());
  const weekday = fields[4].has(d.getDay());
  return fields[3].has(d.getMonth() + 1) && (eitherDay ? day || weekday : day && weekday);
}

/** The time between any two runs, when it is always the same: only then does the CLI keep a job's delay the same. */
export function evenGap(expression: string): number | undefined {
  const cron = parseCron(expression);
  if (!cron) return undefined;
  const [minutes, hours, days, months, weekdays] = cron.fields;
  // Every day of the month and every month; which days of the week repeats by itself.
  if (days.size < 31 || months.size < 12) return undefined;
  const week: number[] = [];
  for (let day = 0; day < 7; day++) {
    for (let hour = 0; weekdays.has(day) && hour < 24; hour++) {
      for (let m = 0; hours.has(hour) && m < 60; m++) if (minutes.has(m)) week.push((day * 24 + hour) * 60 + m);
    }
  }
  const gap = (7 * 24 * 60) / week.length;
  return week.every((at, i) => at === week[0] + i * gap) ? gap * MINUTE : undefined;
}

/** The first minute after `after` the expression matches. */
export function nextCron(expression: string, after: number): number | undefined {
  const cron = parseCron(expression);
  if (!cron) return undefined;
  const d = new Date(after);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  // Whole days and hours are skipped, so this covers the four years to the next 29 February.
  for (let i = 0; i < 2000; i++) {
    if (!onDay(cron, d)) d.setHours(24, 0, 0, 0);
    else if (!cron.fields[1].has(d.getHours())) d.setHours(d.getHours() + 1, 0, 0, 0);
    else if (!cron.fields[0].has(d.getMinutes())) d.setMinutes(d.getMinutes() + 1);
    else return d.getTime();
  }
  return undefined;
}

/** The last minute up to `at` the expression matches, within a day: what the CLI added to it is the job's own delay. */
function lastCron(expression: string, at: number): number | undefined {
  const cron = parseCron(expression);
  if (!cron) return undefined;
  const start = Math.floor(at / MINUTE) * MINUTE;
  for (let ms = start; ms > start - 24 * 60 * MINUTE; ms -= MINUTE) {
    const d = new Date(ms);
    if (cron.fields[0].has(d.getMinutes()) && cron.fields[1].has(d.getHours()) && onDay(cron, d)) return ms;
  }
  return undefined;
}

/** A time the CLI gave in milliseconds. Zero, as when a wakeup is cancelled, is none. */
function time(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;
}

/** The first line of what a timer is for. */
export function line(v: unknown): string | undefined {
  const first = typeof v === 'string' ? v.trim().split('\n')[0].trim() : '';
  return first ? truncate(first, 140) : undefined;
}
