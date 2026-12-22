import type { StopWork } from '../../core/types';
import { t } from '../../i18n';
import { post } from '../vscode';

/** The choice the CEO is making, for the work there was when it was last asked (P01S14C02). */
export interface StopChoosing {
  /** The member's runs to stop; none: everything (P01S25). */
  only?: string[];
  runs: string[];
  tasks: string[];
  /** A button was pressed, waiting for how it went. */
  sent?: boolean;
  /** Why the turn couldn't be stopped on its own. */
  note?: string;
}

/**
 * Stop with background tasks running (P01S14C02): stop only the turn in progress, so the tasks go on and report, or
 * end everything as Stop always did. Closing it lets the work go on. `who`: the one member it is about (P01S25).
 */
export function StopChoice({ work, who, chat, choosing, onChoosing }: { work: StopWork; who?: string; chat: string; choosing: StopChoosing; onChoosing: (c: StopChoosing | null) => void }) {
  const s = t().composer.stopChoice;
  const [n, timers] = [work.tasks.length, work.timers];
  const text = choosing.note ? s.failed(choosing.note) : work.turn ? s.title(n, timers) : s.noTurn(n, timers);
  const send = (turn: boolean) => {
    post({ type: 'stop', only: choosing.only, turn, chat, runs: choosing.runs, tasks: choosing.tasks });
    onChoosing({ ...choosing, sent: true, note: undefined });
  };
  return (
    <div className="composer-note stop-choice" role="group" aria-label={s.title(n, timers)} onKeyDown={(e) => e.key === 'Escape' && onChoosing(null)}>
      <i className="codicon codicon-debug-stop" />
      <span className="stop-choice-text">{who && <b>{t().message.stopMember(who)}</b>} {text}</span>
      <button className="stop-choice-turn" title={s.turnHint} disabled={choosing.sent || !work.turn} onClick={() => send(true)}>
        {s.turn}
      </button>
      <button className="stop-choice-all" title={s.allHint} disabled={choosing.sent} onClick={() => send(false)}>
        {s.all}
      </button>
      <button className="icon-button subtle" title={s.cancel} onClick={() => onChoosing(null)}>
        <i className="codicon codicon-close" />
      </button>
    </div>
  );
}
