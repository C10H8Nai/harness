import { useEffect, useRef, useState } from 'react';
import { agentName } from '../../core/appearance';
import { type AgentId, type QuestionCard, type QuestionReply, type Selection } from '../../core/types';
import { t } from '../../i18n';
import { post } from '../vscode';

function jump(id: string) {
  const el = document.getElementById(id);
  el?.focus({ preventScroll: true });
  el?.scrollIntoView({ block: 'center' });
}

function Answer({ card, index }: { card: QuestionCard; index: number }) {
  const q = card.questions[index];
  const answer = card.answers?.[q.id];
  return <div className="question-answer">{q.secret ? t().question.hidden : [
    ...q.options.filter((o) => answer?.options.includes(o.id)).map((o) => o.label), answer?.text,
  ].filter(Boolean).join(', ')}</div>;
}

function label(card: QuestionCard) {
  const s = t().question;
  const peer = card.member;
  if (!peer) return s[card.status];
  if (peer.failure) return s.failures[peer.failure];
  const name = agentName(peer.target);
  if (card.status === 'waiting') return s.waitingOn(name);
  if (card.status === 'answered') return peer.proxy ? s.proxy : s.answeredBy(name);
  return s[card.status];
}

export function IncomingQuestion({ card, from }: { card: QuestionCard; from: AgentId }) {
  return <section className="member-incoming" id={'incoming-' + card.id} tabIndex={-1}>
    <button type="button" className="link-button" onClick={() => jump('question-' + card.id)}>
      {t().question.incoming(agentName(from))}
    </button>
    <div>{card.questions[0].prompt}</div>
    <small>{label(card)}</small>
    {card.status === 'answered' && <Answer card={card} index={0} />}
  </section>;
}

export function QuestionForm({ card, blocked }: { card: QuestionCard; blocked?: boolean }) {
  const s = t().question;
  const waiting = card.status === 'waiting';
  const status = useRef<HTMLDivElement>(null);
  const submitting = useRef(false);
  const [draft, setDraft] = useState<Record<string, Selection>>({});
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState(false);
  const invalid = error ?? (editing ? undefined : card.invalid);

  useEffect(() => {
    if (!waiting) setDraft({});
    submitting.current = false;
  }, [waiting, card.invalid]);

  const change = (id: string, value: Selection) => {
    if (card.invalid !== undefined) submitting.current = false;
    setDraft((old) => ({ ...old, [id]: value }));
    setEditing(true);
    setError(undefined);
  };

  const send = (reply: QuestionReply) => {
    if (submitting.current) return;
    submitting.current = true;
    setEditing(false);
    status.current?.focus();
    post({ type: 'answerQuestion', cardId: card.id, reply });
  };

  return (
    <form id={'question-' + card.id} tabIndex={-1} className="question-card" data-status={card.status} onSubmit={(event) => {
      event.preventDefault();
      if (!waiting || blocked) return;
      const answers: Record<string, Selection> = Object.create(null);
      for (const q of card.questions) {
        const answer = draft[q.id];
        if (!answer?.text?.trim() && !answer?.options.length) {
          setError(q.id);
          event.currentTarget.querySelectorAll('fieldset')[card.questions.indexOf(q)].querySelector('input')?.focus();
          return;
        }
        answers[q.id] = answer.text?.trim() ? answer : { options: answer.options };
      }
      send({ answers });
    }}>
      <div className="question-status" ref={status} role="status" tabIndex={-1}>{label(card)}</div>
      {card.member?.work && <button className="link-button" type="button" onClick={() => jump('incoming-' + card.id)}>
        {s.viewWork(agentName(card.member.target))}
      </button>}
      {card.member?.clarifies && <button className="link-button" type="button" onClick={() => jump('question-' + card.member!.clarifies)}>
        {s.original}
      </button>}
      {card.questions.map((q, index) => {
        const value = draft[q.id] ?? { options: [] };
        const invalidHere = waiting && invalid === q.id;
        return (
          <fieldset disabled={blocked} key={q.id} aria-invalid={invalidHere}>
            <legend>{q.header && <small>{q.header}</small>}{q.prompt}</legend>
            {waiting && <>
              {q.multiple && <small>{s.multiple}</small>}
              {q.options.map((o) => (
                <label className="question-option" key={o.id}>
                  <input type={q.multiple ? 'checkbox' : 'radio'} name={card.id + '-' + q.id}
                    checked={value.options.includes(o.id)}
                    onClick={() => {
                      if (!q.multiple && value.options.includes(o.id)) change(q.id, { ...value, options: [] });
                    }}
                    onChange={(e) => change(q.id, !q.multiple ? { ...value, options: [o.id] } : {
                      ...value, options: e.target.checked ? [...value.options, o.id] : value.options.filter((id) => id !== o.id),
                    })} />
                  <span>{o.label}{o.description && <small>{o.description}</small>}</span>
                </label>
              ))}
              {(!q.options.length || q.allowOther) && (
                <label>
                  {!q.options.length ? s.text : value.options.length ? s.note : s.other}
                  <input className="question-text" type={q.secret ? 'password' : 'text'} autoComplete="off"
                    placeholder={q.options.length && !value.options.length ? s.otherPlaceholder : undefined}
                    value={value.text ?? ''} onChange={(e) => change(q.id, {
                      ...value, text: e.target.value || undefined,
                    })} />
                </label>
              )}
              {invalidHere && <div className="question-error" role="alert">{s.invalid}</div>}
            </>}
            {card.status === 'answered' && <Answer card={card} index={index} />}
          </fieldset>
        );
      })}
      {waiting && <div className="question-actions">
        <button type="submit" disabled={blocked}>{card.member ? s.answerInstead : s.submit}</button>
        <button type="button" disabled={blocked} onClick={() => send({ cancel: true })}>{s.cancel}</button>
      </div>}
    </form>
  );
}
