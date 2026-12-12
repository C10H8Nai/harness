import { useEffect, useRef, useState } from 'react';
import type { QuestionCard, QuestionReply, Selection } from '../../core/types';
import { t } from '../../i18n';
import { post } from '../vscode';

export function QuestionForm({ card }: { card: QuestionCard }) {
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
    <form className="question-card" data-status={card.status} onSubmit={(event) => {
      event.preventDefault();
      if (!waiting) return;
      for (const q of card.questions) {
        const answer = draft[q.id];
        if (!answer?.text?.trim() && (!answer?.options.length || answer.text !== undefined)) {
          setError(q.id);
          event.currentTarget.querySelectorAll('fieldset')[card.questions.indexOf(q)].querySelector('input')?.focus();
          return;
        }
      }
      send({ answers: draft });
    }}>
      <div className="question-status" ref={status} role="status" tabIndex={-1}>{s[card.status]}</div>
      {card.questions.map((q) => {
        const answer = card.answers?.[q.id];
        const value = draft[q.id] ?? { options: [] };
        const invalidHere = waiting && invalid === q.id;
        return (
          <fieldset key={q.id} aria-invalid={invalidHere}>
            <legend>{q.header && <small>{q.header}</small>}{q.prompt}</legend>
            {waiting && <>
              {q.multiple && <small>{s.multiple}</small>}
              {q.options.map((o) => (
                <label className="question-option" key={o.id}>
                  <input type={q.multiple ? 'checkbox' : 'radio'} name={card.id + '-' + q.id}
                    checked={value.options.includes(o.id)}
                    onChange={(e) => change(q.id, !q.multiple ? { options: [o.id] } : {
                      ...value, options: e.target.checked ? [...value.options, o.id] : value.options.filter((id) => id !== o.id),
                    })} />
                  <span>{o.label}{o.description && <small>{o.description}</small>}</span>
                </label>
              ))}
              {(!q.options.length || q.allowOther) && (
                <label>
                  {q.options.length ? s.other : s.text}
                  <input className="question-text" type={q.secret ? 'password' : 'text'} autoComplete="off"
                    value={value.text ?? ''} onChange={(e) => change(q.id, {
                      options: q.multiple ? value.options : [], text: e.target.value || undefined,
                    })} />
                </label>
              )}
              {invalidHere && <div className="question-error" role="alert">{s.invalid}</div>}
            </>}
            {card.status === 'answered' && (
              <div className="question-answer">{q.secret ? s.hidden : [
                ...q.options.filter((o) => answer?.options.includes(o.id)).map((o) => o.label), answer?.text,
              ].filter(Boolean).join(', ')}</div>
            )}
          </fieldset>
        );
      })}
      {waiting && <div className="question-actions">
        <button type="submit">{s.submit}</button>
        <button type="button" onClick={() => send({ cancel: true })}>{s.cancel}</button>
      </div>}
    </form>
  );
}
