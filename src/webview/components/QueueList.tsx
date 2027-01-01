import { useEffect, useState } from 'react';
import { agentName } from '../../core/appearance';
import { type AgentId, type Followup, type QueuedView } from '../../core/types';
import { t } from '../../i18n';
import { usePressed } from '../pressed';
import { pendingRows, type PendingRow } from '../util';
import { post } from '../vscode';

const VISIBLE = 3;

function status(copy: Followup, short = false) {
  const c = t().composer;
  if (copy.unconfirmed) return short ? c.pendingUnknown : c.unconfirmed;
  if (copy.steering) return short ? (copy.sent ? c.pendingStep : c.pendingWait) : c.readAfterStep;
  if (copy.agent) return short ? c.pendingTurn : c.readAfterTurn;
  return short ? c.pendingRouting : c.aheadRouting;
}

export function Recipient({ id, dotOnly }: { id: AgentId; dotOnly?: boolean }) {
  return <b className={`pending-recipient agent-${id}`} data-agent={id}>{!dotOnly && agentName(id)}</b>;
}

function Item({ row }: { row: PendingRow }) {
  const [expanded, setExpanded] = useState(false);
  // Stays after the click: the message may reach the CLI just before the host hears of it (P01S25C03).
  const [asked, setAsked] = useState(false);
  const [removing, remove] = usePressed(row.id);
  const c = t().composer;
  const guide = row.kind === 'guide' ? row : undefined;
  const handoff = row.kind === 'handoff';
  // From another chat (P01S34C05): the host takes it back there, so nothing returns to the input here.
  const job = row.kind === 'guide' ? undefined : row.job;
  const label = guide ? c.followup : job ? (job.direct ? t().job.direct.queue : t().job.queued)(job.number) : handoff ? c.pendingHandoff : c.pendingQueue;
  const recipients = row.kind === 'guide' ? row.copies.flatMap((copy) => copy.agent ?? []) : row.recipients;
  // A mixed row must not hide an uncertain delivery behind an ordinary wait.
  const urgent = guide?.copies.find((copy) => copy.unconfirmed) ?? guide?.copies.find((copy) => copy.steering) ?? guide?.copies[0];
  const names = recipients === 'all' ? c.mentionAll : recipients?.map((id) => agentName(id)).join(', ');
  const locked = guide?.sentTo.length ? c.retractSent(guide.sentTo.map((id) => agentName(id)).join(', ')) : undefined;
  const title = [label, !handoff && names, urgent && status(urgent), row.text].filter(Boolean).join(' · ');

  return (
    <div className={guide ? 'followup' : handoff ? 'queue-item handoff' : 'queue-item'}>
      <div className="pending-line">
        <button className="pending-summary" aria-expanded={expanded} title={title} onClick={() => setExpanded(!expanded)}>
          <strong>{label}</strong>
          {recipients === 'all' ? <b>{names}</b> : !!recipients?.length && (
            <b className="pending-names">{recipients.map((id) => <Recipient key={id} id={id} dotOnly={handoff} />)}</b>
          )}
          <span className={guide ? 'followup-text' : undefined}>{row.text}</span>
          {urgent && <>
            <small className="followup-status">{status(urgent)}</small>
            <small className="pending-short">{status(urgent, true)}</small>
          </>}
        </button>
        {guide ? (
          <button className="followup-retract" title={locked ?? (guide.unconfirmed ? c.retractUnconfirmed : c.retractTitle)}
            aria-disabled={!!locked} onClick={() => { setAsked(true); if (!locked) post({ type: 'retract', id: row.id }); }}>
            {c.retract}
          </button>
        ) : (
          <>
            {!handoff && !job && (
              <button className="icon-button subtle" title={c.queuedAhead} onClick={() => post({ type: 'sendQueued', id: row.id })}>
                <i className="codicon codicon-arrow-up" />
              </button>
            )}
            {/* Nothing comes back to the input to show it was taken: until the row goes, a job can't be removed again. */}
            <button className="icon-button subtle" title={job ? t().job.remove : handoff ? c.cancelHandoff : c.unqueue} disabled={!!job && removing}
              onClick={() => { if (job) remove(); post({ type: 'unqueue', id: row.id }); }}>
              <i className="codicon codicon-close" />
            </button>
          </>
        )}
      </div>
      {asked && locked && <div className="pending-why" role="status">{locked}</div>}
      {expanded && (
        <div className="pending-detail">
          {guide ? guide.copies.map((copy) => (
            <div key={copy.agent ?? 'routing'}>{copy.agent && <Recipient id={copy.agent} />} {status(copy)}</div>
          )) : !handoff && <div>{names}</div>}
          <div>{row.text}</div>
        </div>
      )}
    </div>
  );
}

/** One view of two independent delivery paths. The host still owns the queue and all take-back rules. */
export function QueueList({ queue, followups }: { queue: QueuedView[]; followups?: Followup[] }) {
  const [showAll, setShowAll] = useState(false);
  const rows = pendingRows(followups, queue);
  const extra = rows.length - VISIBLE;
  useEffect(() => {
    if (extra <= 0) setShowAll(false);
  }, [extra]);
  if (!rows.length) return null;
  const c = t().composer;
  return (
    <div className="queue">
      <div className="pending-list">
        {(showAll ? rows : rows.slice(0, VISIBLE)).map((row) => <Item key={row.id} row={row} />)}
      </div>
      {extra > 0 && (
        <button className="pending-more" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
          {showAll ? c.pendingLess : c.pendingMore(extra)}
        </button>
      )}
    </div>
  );
}
