import { useEffect, useRef, useState } from 'react';
import { agentName } from '../../core/appearance';
import { type AgentId, type QuestionCard, type QuestionReply, type Selection, type ViewState } from '../../core/types';
import { t } from '../../i18n';
import { awayQuestion } from '../jobText';
import { usePressed } from '../pressed';
import { cx, recordTime } from '../util';
import { post } from '../vscode';
import { ChatNumber } from './ChatNumber';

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

/** What a card about another chat says of its own (P01S34 D6); undefined leaves it to the words every card has. */
function chatLabel(card: QuestionCard, from?: AgentId): string | undefined {
  const { chat, target, proxy } = card.member!;
  if (!chat) return;
  const s = t().question.chat;
  const { number: n, problem } = chat;
  const who = agentName(target);
  if (problem) {
    const { why } = problem;
    const others = s.either((problem.others ?? []).map(agentName));
    // `reset` is in Unix seconds, as every quota time is.
    const reset = problem.reset ? recordTime(problem.reset * 1000) : '';
    if (why === 'absent') return s.problem.absent(who, n, others);
    // Nobody was named and all are out: the card then carries the asker, for want of another, and no list of others at all.
    if (why === 'quota') return target === from && !problem.others ? s.problem.quotaAll(n, reset) : s.problem.quota(who, reset, n, others);
    if (why === 'unverified' || why === 'missing') return s.problem[why](who);
    return s.problem[why](n);
  }
  if (card.status === 'waiting') return s.reading(who, n);
  if (card.status !== 'answered' || proxy) return;
  return [
    s.read[chat.state ?? 'idle'](who, n),
    chat.until && s.until(recordTime(chat.until)),
    chat.from && s.from(recordTime(chat.from, true)),
  ].filter(Boolean).join(' · ');
}

function label(card: QuestionCard, from?: AgentId) {
  const s = t().question;
  const peer = card.member;
  if (!peer) return s[card.status];
  const own = chatLabel(card, from);
  if (own) return own;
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

/** `from`: whose message the card is in, the member that asks. `away`: it asks in another window, which the answer goes to. */
export function QuestionForm({ card, blocked: closed, away, from }: { card: QuestionCard; blocked?: boolean; away?: ViewState['away']; from?: AgentId }) {
  const s = t().question;
  const chat = card.member?.chat;
  const waiting = card.status === 'waiting';
  const status = useRef<HTMLDivElement>(null);
  const submitting = useRef(false);
  const [draft, setDraft] = useState<Record<string, Selection>>({});
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState(false);
  // From there nothing tells at once that the answer came: until then it can't be given again.
  const [sent, wait] = usePressed(JSON.stringify([card.status, card.invalid]));
  const blocked = closed || sent;
  // In another window: not every question can be answered from here.
  const there = away && waiting ? awayQuestion(card) : 'answer';
  const elsewhere = there !== 'answer';
  const invalid = error ?? (editing ? undefined : card.invalid);

  useEffect(() => {
    if (!waiting) setDraft({});
    submitting.current = false;
  }, [waiting, card.invalid, sent]);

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
    if (away) wait();
    status.current?.focus();
    post({ type: 'answerQuestion', cardId: card.id, reply });
  };

  return (
    <form id={'question-' + card.id} tabIndex={-1} className={cx('question-card', chat && 'other-chat', chat?.problem && 'problem')} data-status={card.status} onSubmit={(event) => {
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
      {chat && <div className="question-title">
        <span>{s.chat.asks(from ? agentName(from) : '')}</span>
        {/* Without a name there may be no such chat: then no color of its own either. */}
        {chat.name ? <><ChatNumber number={chat.number} />{chat.name}</> : '#' + chat.number}
      </div>}
      <div className="question-status" ref={status} role="status" tabIndex={-1}>{label(card, from)}</div>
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
            {waiting && !elsewhere && <>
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
            {card.status === 'answered' && !chat && <Answer card={card} index={index} />}
          </fieldset>
        );
      })}
      {card.status === 'answered' && chat && <Answer card={card} index={0} />}
      {there === 'elsewhere' && <div className="question-elsewhere">{s.elsewhere(away!.peer)}</div>}
      {waiting && !elsewhere && <div className="question-actions">
        <button type="submit" disabled={blocked}>{card.member ? s.answerInstead : s.submit}</button>
        <button type="button" disabled={blocked} onClick={() => send({ cancel: true })}>{s.cancel}</button>
      </div>}
    </form>
  );
}
