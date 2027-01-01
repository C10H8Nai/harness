import { useContext, useRef } from 'react';
import { agentName } from '../../core/appearance';
import type { AgentId, JobCard as Card, JobMark, JobSight, JobView } from '../../core/types';
import { t } from '../../i18n';
import { ChatLinks } from '../chatLinks';
import { jobLines, jobLive, jobState, markState, type JobPlace } from '../jobText';
import { usePressed } from '../pressed';
import { cx } from '../util';
import { post } from '../vscode';
import { ChatNumber } from './ChatNumber';

/** The other chat, as a reply links to one. Without a name there may be no such chat: then no color or link of its own. */
function Title({ around: [before, after], number, name }: { around: string[]; number: number; name: string }) {
  const links = useContext(ChatLinks);
  const open = () => links?.open(number);
  return (
    <div className="job-title">
      {before}
      {name ? (
        <a className="chat-link" role="link" tabIndex={0} onClick={open} onKeyDown={(e) => e.key === 'Enter' && open()}>
          <ChatNumber number={number} /> <span className="chat-link-name">{name}</span>
        </a>
      ) : `#${number}`}
      {after}
    </div>
  );
}

/** Nothing was handed over yet, or ever: the title must not say it was. */
const UNSENT: readonly JobSight[] = ['draft', 'declined', 'notsaved', 'absent'];

/** What this chat handed to another one, where the reply did it. `view`: how it stands now; `from`: who handed it over. */
export function JobCard({ card, view, from }: { card: Card; view?: JobView; from?: AgentId }) {
  const s = t().job;
  const chat = useContext(ChatLinks)?.chat;
  const status = useRef<HTMLDivElement>(null);
  // A damaged record, or one of a newer version, must not take the page down: what isn't known is left out.
  const v = { ...view, actions: (view?.actions ?? []).filter((a) => a in s.actions) } as JobView;
  const [waiting, wait] = usePressed(JSON.stringify([v.state, v.at, v.actions]));
  const press = (action: JobView['actions'][number]) => {
    post({ type: 'job', chat: chat!, job: card.id, action });
    // Going to the other chat changes nothing here to wait for.
    if (action === 'open') return;
    wait();
    // The button goes out of use and would take the keyboard's place with it.
    status.current?.focus({ preventScroll: true });
  };

  const kind = card.kind === 'ask' ? 'ask' : UNSENT.includes(v.state) ? 'draft' : card.kind === 'settle' ? 'settle' : card.fresh ? 'fresh' : 'work';
  const decided = card.kind === 'settle' && (!!v.settled || v.state === 'bothdone' || v.state === 'halfdone');
  const task = card.task || v.of;
  const lines = jobLines(card.number, v, card.kind);
  return (
    <section className={cx('job-card', jobLive(v) && 'live', (v.state === 'gaveup' || v.state === 'halfdone') && 'problem')} data-job={card.id}>
      <Title around={s.title[kind](from ? agentName(from) : '')} number={card.number} name={card.name} />
      {task && <div className="job-task">{decided ? s.final(task) : task}</div>}
      {card.why && <div className="job-why">{s.because(card.why)}</div>}
      <div className={cx('job-state', (v.state === 'failed' || v.state === 'quota') && 'warn')} ref={status} role="status" tabIndex={-1}>{jobState(card.number, v, card.kind)}</div>
      {!!lines.length && <div className="job-lines">{lines.join('\n')}</div>}
      {!!v.actions.length && (
        <div className="question-actions">
          {v.actions.map((action) => (
            <button key={action} type="button" data-action={action} className={cx((action === 'send' || action === 'open') && 'main')} disabled={waiting || !chat} onClick={() => press(action)}>
              {action === 'open' ? s.actions.open(card.number) :
                v.later && (action === 'send' || action === 'decline') ? s.later[action] : s.actions[action]}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/** A job that came from another chat: not his own words, so not his bubble either. `view`: as it stands now, for the last message of it. */
export function JobArrived({ mark, view, place }: { mark: JobMark; view?: JobView; place: JobPlace }) {
  const task = mark.task || view?.of;
  return (
    <section className="member-incoming job-mark" data-job={mark.id}>
      <Title around={t().job.arrived[mark.kind === 'ask' ? 'ask' : mark.what === 'again' ? 'job' : mark.what]} number={mark.number} name={mark.name} />
      {task && <div className="job-task">{task}</div>}
      <div className="job-state" role="status">{markState(mark, view, place)}</div>
    </section>
  );
}
