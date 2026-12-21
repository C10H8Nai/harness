import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Subagent, SubagentStep } from '../../core/types';
import { t } from '../../i18n';
import { cx, formatDuration, formatTokens, isFileTool, subagentTime, toolIcon } from '../util';
import { post } from '../vscode';
import { Markdown } from './Markdown';
import { useMenuPlacement } from './MemberMenu';

const STATUS_ICONS: Record<Subagent['status'], string> = {
  running: 'codicon-loading codicon-modifier-spin',
  completed: 'codicon-check',
  failed: 'codicon-error',
  stopped: 'codicon-debug-stop',
  unknown: 'codicon-question',
};

const STEP_ICONS: Record<Extract<SubagentStep, { type: 'tool' }>['status'], string> = {
  running: 'codicon-loading codicon-modifier-spin',
  ok: 'codicon-check',
  error: 'codicon-error',
  stopped: 'codicon-debug-stop',
};

/** Each sub-agent after the one that started it, nested ones indented under it (P01S30 D5). */
function ordered(list: Subagent[]): { sub: Subagent; depth: number }[] {
  const ids = new Set(list.map((x) => x.id));
  const out: { sub: Subagent; depth: number }[] = [];
  const walk = (parent: string | undefined, depth: number) => {
    for (const sub of list) {
      // One whose parent isn't in the list stands at the top.
      const top = !sub.parent || !ids.has(sub.parent) || sub.parent === sub.id;
      if ((parent === undefined ? top : !top && sub.parent === parent) && !out.some((x) => x.sub === sub)) {
        out.push({ sub, depth });
        walk(sub.id, depth + 1);
      }
    }
  };
  walk(undefined, 0);
  return out;
}

/** The capsule's list of the member's latest sub-agents (P01S30 D2, D3): a row each, opened for what it did. */
export function SubagentPanel({ list, onClose }: { list: Subagent[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useMenuPlacement(ref);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const running = list.some((x) => x.status === 'running');
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.parentElement?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  // Scrolled to the bottom, it stays there as steps come in; scrolled up to read, it stays put.
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [list]);

  const s = t().subagents;
  const toggle = (id: string) =>
    setOpen((v) => {
      const next = new Set(v);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return (
    <div
      className="picker-menu agent-menu subagent-panel"
      ref={ref}
      role="dialog"
      aria-label={s.title}
      onScroll={(e) => {
        const el = e.currentTarget;
        atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
      }}
    >
      <div className="picker-title">{s.title}</div>
      {ordered(list).map(({ sub, depth }) => (
        <div key={sub.id} className={cx('subagent', sub.status)} data-id={sub.id} data-status={sub.status} style={depth ? { marginLeft: depth * 14 } : undefined}>
          <button type="button" className="subagent-row" aria-expanded={open.has(sub.id)} onClick={() => toggle(sub.id)}>
            <i className={cx('codicon', open.has(sub.id) ? 'codicon-chevron-down' : 'codicon-chevron-right')} />
            <i className={cx('codicon', 'subagent-status', STATUS_ICONS[sub.status])} title={t().message.backgroundStatus[sub.status]} />
            <span className="subagent-head">
              <span className="subagent-title">
                {sub.agentType && <span className="subagent-type">{sub.agentType}</span>}
                <span className="subagent-desc">{sub.description ?? sub.id}</span>
                {sub.background && <span className="subagent-bg">{s.background}</span>}
              </span>
              <span className="subagent-meta">
                {[
                  sub.status === 'running' ? sub.activity : t().message.backgroundStatus[sub.status],
                  time(sub, now),
                  sub.tools !== undefined ? s.tools(sub.tools) : '',
                  sub.tokens !== undefined ? s.tokens(formatTokens(sub.tokens)) : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </span>
          </button>
          {open.has(sub.id) && <SubagentBody sub={sub} nested={depth > 0} />}
        </div>
      ))}
    </div>
  );
}

function time(sub: Subagent, now: number): string {
  const ms = subagentTime(sub, now);
  return ms === undefined ? '' : formatDuration(ms);
}

function SubagentBody({ sub, nested }: { sub: Subagent; nested: boolean }) {
  const s = t().subagents;
  return (
    <div className="subagent-body">
      {sub.prompt && (
        <div className="subagent-section">
          <div className="subagent-label">{s.prompt}</div>
          <div className="subagent-prompt">
            {sub.prompt}
            {sub.promptCut ? <span className="subagent-cut">{s.promptCut(sub.promptCut)}</span> : null}
          </div>
        </div>
      )}
      {(sub.stepsCut || sub.textCut) ? (
        <div className="subagent-cut">{[sub.stepsCut ? s.stepsCut(sub.stepsCut) : '', sub.textCut ? s.textCut(sub.textCut) : ''].filter(Boolean).join(' · ')}</div>
      ) : null}
      {sub.steps?.length ? (
        <ul className="subagent-steps">
          {sub.steps.map((x, i) =>
            x.type === 'tool' ? (
              <li key={x.id} className={cx('tool', x.status)}>
                <i className={cx('codicon', `codicon-${toolIcon(x.name)}`)} />
                <span className="tool-name">{x.name}</span>
                {x.detail &&
                  (isFileTool(x.name) ? (
                    <button className="tool-detail file-ref" onClick={() => post({ type: 'openFile', path: x.detail! })}>
                      {x.detail}
                    </button>
                  ) : (
                    <span className="tool-detail">{x.detail}</span>
                  ))}
                <i className={cx('codicon', 'tool-status', STEP_ICONS[x.status])} />
              </li>
            ) : (
              <li key={`text-${i}`} className="subagent-text">
                <Markdown text={x.text} />
              </li>
            ),
          )}
        </ul>
      ) : nested ? (
        // The CLI sends a nested sub-agent's start, progress and report, never its steps (P01S30 D5).
        <div className="subagent-cut">{s.noSteps}</div>
      ) : (
        !sub.report && <div className="subagent-cut">{s.waiting}</div>
      )}
      {sub.report && (
        <div className="subagent-section">
          <div className="subagent-label">{s.report}</div>
          <div className="subagent-report">
            <Markdown text={sub.report} />
          </div>
        </div>
      )}
    </div>
  );
}
