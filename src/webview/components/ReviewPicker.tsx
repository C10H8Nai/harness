import { useEffect, useRef, useState } from 'react';
import { reviewBlocked, usable } from '../../core/members';
import type { AgentId, AgentView, ChatMessage } from '../../core/types';
import { t } from '../../i18n';
import { cx } from '../util';
import { post } from '../vscode';
import { AvatarFace } from './Looks';

/** What the review buttons need: the chat's agents (its members applied) and the reviewer it remembers. */
export interface ReviewChoice {
  agents: AgentView[];
  /** The chat's reviewer; automatic when undefined. */
  reviewer?: AgentId;
  pick: (reviewer?: AgentId) => void;
}

/**
 * Review and its reviewer menu. The menu only sets the chat's reviewer, shared by all its answers; Review sends this
 * answer to them. Automatic review needs a second member; a picked reviewer may be the author, also in a one-member chat.
 */
export function ReviewButton({ message, choice, busy }: { message: ChatMessage; choice: ReviewChoice; busy: boolean }) {
  const [open, setOpen] = useState<'up' | 'down'>();
  const ref = useRef<HTMLDivElement>(null);
  const s = t();
  const a = s.message.actions;
  const r = a.reviewer;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(undefined);
    const onKey = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && setOpen(undefined);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const members = choice.agents.filter(usable);
  const picked = choice.reviewer ? choice.agents.find((x) => x.id === choice.reviewer) : undefined;
  const autoBlocked = reviewBlocked(choice.agents, undefined, message.agent);
  // Shown on the buttons themselves: the CEO may be scrolled up to an older answer, far from the chat's end.
  const why = reviewBlocked(choice.agents, choice.reviewer, message.agent);
  const choose = (id?: AgentId) => {
    choice.pick(id);
    setOpen(undefined);
  };
  // Open towards the room: the first answers sit near the top of the chat.
  const toggle = () => setOpen(open ? undefined : (ref.current?.getBoundingClientRect().top ?? Infinity) < 240 ? 'down' : 'up');

  return (
    <div className={cx('picker', 'review-pick', open && 'open')} ref={ref}>
      <button
        className="action review-run"
        title={why ?? a.review.title}
        disabled={busy || !!why}
        onClick={() => post({ type: 'review', id: message.id, ...(choice.reviewer && { reviewer: choice.reviewer }) })}
      >
        <i className="codicon codicon-eye" />
        {a.review.label}
      </button>
      <button
        className={cx('action', 'review-who', why && 'stale')}
        title={why ? `${r.title}: ${picked ? `${picked.label}, ` : ''}${why}` : r.title}
        aria-haspopup="true"
        aria-expanded={!!open}
        onClick={toggle}
      >
        {picked ? picked.label : r.auto}
        <i className="codicon codicon-chevron-down" />
      </button>
      {open && (
        <div className={cx('picker-menu', 'review-menu', open)} role="menu" aria-label={r.title}>
          <button role="menuitemradio" aria-checked={!choice.reviewer} className="picker-option" onClick={() => choose()}>
            <span className="review-mark">{!choice.reviewer && <i className="codicon codicon-check" />}</span>
            <span>
              <span className="picker-option-label">{r.auto}</span>
              <span className="picker-option-desc">{autoBlocked ?? r.autoDesc}</span>
            </span>
          </button>
          {members.map((x) => (
            <button key={x.id} role="menuitemradio" aria-checked={choice.reviewer === x.id} className="picker-option" onClick={() => choose(x.id)}>
              <span className="review-mark">{choice.reviewer === x.id && <i className="codicon codicon-check" />}</span>
              <span className={cx('avatar', 'small', `agent-${x.id}`)}>
                <AvatarFace agent={x.id} />
              </span>
              <span>
                <span className="picker-option-label">{x.label}</span>
                {x.id === message.agent && <span className="picker-option-desc">{r.author}</span>}
                {x.barred?.readonly && <span className="picker-option-desc">{s.notices.roleWhy.access(s.composer.autonomy.readonly.label, x.barred.readonly)}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
