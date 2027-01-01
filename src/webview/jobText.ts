import { agentName } from '../core/appearance';
import type { AgentId, ChatMessage, JobMark, JobSight, JobView, QuestionCard } from '../core/types';
import { t } from '../i18n';
import { recordTime } from './util';

/** The card of a handed-over job (P01S34C05). The host sends facts and codes; every sentence is made here, in the panel's language. */
const TRIED = new Set<JobSight>(['again', 'quiet', 'opened', 'resumed', 'switched', 'taking']);
/** Done by whoever did it: the card then tells what came of it, not what went wrong before. */
const DONE = new Set<JobSight>(['done', 'tookdone', 'bothdone']);
/** Without a time: the line names one itself, or when it began is of no use to him. */
const UNTIMED = new Set<JobSight>(['queued', 'behind', 'team', 'yourturn', 'opened', 'quota', 'stopping', 'nostop', 'withdrawn', 'unwatched', 'declined', 'notsaved', 'absent', 'paused']);
const TIMED_THERE = new Set<JobSight>(['done', 'tookdone', 'gaveup', 'stopped']);

const named = (id?: AgentId) => (id ? agentName(id) : '');

function words(n: number, v: JobView, kind?: JobMark['kind']) {
  const tries = v.run || 1;
  return {
    ...v, n, who: named(v.who), here: named(v.here), before: named(v.before), tries,
    time: v.until ? recordTime(v.until) : '',
    // The first attempt isn't counted out loud. Neither is going on after an answer, which starts no new one.
    run: tries > 1 && (DONE.has(v.state) || (v.limit && TRIED.has(v.state) && !(v.state === 'resumed' && v.ask?.answer))) ? tries : undefined,
    repeated: (v.fails?.filter((f) => !f.idle).length ?? 0) > 1, begun: !!v.run, result: kind === 'result',
    spent: v.fails?.at(-1)?.why === 'quota',
  };
}

const withTime = (text: string, at?: number) => (text && at ? `${text}${text.endsWith('）') ? '· ' : ' · '}${recordTime(at)}` : text);

/** What the sender's card says is going on. Empty while there is nothing to say yet, or for a code a newer version wrote. */
export function jobState(n: number, v: JobView, kind?: JobMark['kind']): string {
  const s = t().job;
  if (kind === 'ask') {
    const d = s.direct;
    const w = words(n, v);
    switch (v.state) {
      case 'started': case 'opened': case 'resumed': return withTime(d.answering(w), v.at);
      case 'quiet': return withTime(d.background(w), v.at);
      case 'done': return withTime(d.answered(w), v.at);
      case 'failed': case 'silent': case 'blocked': case 'unsaved': case 'gaveup':
        return withTime(d.missing(w), v.at);
      case 'quota': return d.quota(w);
      case 'team': case 'behind': case 'queued': return d.waiting(w);
    }
  }
  if (v.later) {
    if (v.state === 'draft') return s.later.ready(n);
    if (v.state === 'declined') return s.later.cancelled(n);
    if (['gaveup','stopped','stoppedthere'].includes(v.state)) return s.later.failed(n);
  }
  return withTime(s.from[v.state]?.(words(n, v)) ?? '', UNTIMED.has(v.state) ? undefined : v.at);
}

// The receiver sees fewer steps: what the host tells the two sides apart by, but this side shouldn't.
const THERE: Partial<Record<JobSight, keyof ReturnType<typeof t>['job']['to']>> = {
  queued: 'started', behind: 'started', team: 'started', yourturn: 'started', quiet: 'started', opened: 'started', again: 'started',
  switched: 'started', needsyou: 'started', settled: 'started', counter: 'proposed', agreed: 'proposed', asking: 'asks',
  unsaved: 'failed', silent: 'failed', blocked: 'failed', bothdone: 'done', halfdone: 'done', nostop: 'stopping',
};

/** Where a message of a job stands among the others of that job: only the last one follows what goes on now. */
export type JobPlace = 'last' | 'past' | 'again';

export function jobPlaces(messages: readonly ChatMessage[]): Map<string, JobPlace> {
  const places = new Map<string, JobPlace>();
  const later = new Map<string, JobPlace>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const { id, job } = messages[i];
    if (!job) continue;
    places.set(id, later.get(job.id) ?? 'last');
    // An answer in between doesn't take back that it was handed over again.
    if (job.what === 'again' || !later.has(job.id)) later.set(job.id, job.what === 'again' ? 'again' : 'past');
  }
  return places;
}

/** What the receiver's message says below the job. */
export function markState(mark: JobMark, v: JobView | undefined, place: JobPlace): string {
  const s = t().job;
  if (place === 'again') return s.retried;
  if (!v) return '';
  // Nobody waits for it any more, which stays true once it is done.
  let state = v.unwatched && v.state === 'done' ? 'started' : (THERE[v.state] ?? (v.state as keyof typeof s.to));
  if (state === 'started' && mark.what === 'answer' && !v.unwatched) state = 'resumed';
  const w = words(mark.number, v, mark.kind);
  if (mark.kind === 'ask') {
    if (state === 'started') return s.direct.arriving;
    if (state === 'done') return withTime(s.direct.replied(w.n), v.at);
    if (state === 'gaveup' || state === 'failed') return s.direct.unanswered;
  }
  if (state === 'started' && w.tries > 1 && v.limit) w.run = w.tries;
  return withTime(s.to[state]?.(w) ?? '', TIMED_THERE.has(v.state) && state !== 'started' ? v.at : undefined);
}

/** What is listed below the state: the question and its answer, what came of it, or why each attempt failed. */
export function jobLines(n: number, v: JobView, kind: JobMark['kind']): string[] {
  const s = t().job;
  const last = v.fails?.at(-1)?.text;
  if (kind === 'ask' && ['started', 'opened', 'quiet', 'quota', 'resumed'].includes(v.state)) return [];
  if (kind === 'ask' && ['failed', 'silent', 'blocked', 'unsaved', 'gaveup'].includes(v.state)) {
    const failure = v.fails?.at(-1);
    const reason = v.text || last || (failure && s.why[failure.why]);
    return reason ? [reason] : [];
  }
  let tried = 0;
  // While it is being stopped, `side` tells which run is, not whose words these are.
  const fromPeer = kind === 'settle' && v.state !== 'tookdone' && (v.side !== 'here' || v.state === 'stopping' || v.state === 'nostop');
  const came = v.text && (DONE.has(v.state) || v.text !== last) ? (fromPeer ? s.reply(n, v.text) : v.text) : undefined;
  return [
    // Once #2 is done or has failed, what it asked on the way is of no more use. Nor beside a question only he can answer.
    ...(v.ask && ['asks', 'asking', 'resumed'].includes(v.state) ? [s.asked(n, v.ask.text), ...(v.ask.answer ? [s.answer(v.ask.answer)] : [])] : []),
    // Given up waiting, he still gets to know how it ended: a result outdoes the attempts before it. Out of quota is what
    // the state itself says while it goes on; it is listed in the end, where the attempts are counted.
    ...(DONE.has(v.state) || (v.state === 'unwatched' && came) ? [] : (v.fails ?? []).flatMap((f) => {
      const i = f.idle ? 0 : ++tried;
      return f.why === 'quota' && jobLive(v) ? [] : [s.attempt(i, agentName(f.who), n, !!f.here, f.text || s.why[f.why])];
    })),
    ...(came ? [came] : []),
  ];
}

/** Below his words that went into a job under way, instead of starting it again. */
export const joinedText = ({ number, who }: NonNullable<ChatMessage['joined']>): string => t().job.joined(number, named(who));

/**
 * What the watching window lets him do about a question of a run in another one. A confidential answer isn't written
 * down for that window to find, and what members ask each other is theirs: the host takes neither from here.
 */
export const awayQuestion = (card: QuestionCard): 'answer' | 'elsewhere' | 'none' =>
  card.member ? 'none' : card.questions.some((q) => q.secret) ? 'elsewhere' : 'answer';

/** What the watching window lets him do with a run in another one: it stops only what runs for a job, and only once. */
export function awayStop(messages: readonly ChatMessage[], jobs: Record<string, JobView> = {}): { runs: string[]; stopping: boolean } {
  return {
    runs: messages.flatMap((m) => (m.status === 'streaming' && m.jobRun ? [m.id] : [])),
    stopping: messages.some((m) => m.job && ['stopping', 'nostop'].includes(jobs[m.job.id]?.state)),
  };
}

/** Still under way, which the card's frame shows: something can be done about it, or it is being stopped. */
export const jobLive = (v: JobView): boolean => !!v.actions.length || v.state === 'stopping' || v.state === 'nostop';
