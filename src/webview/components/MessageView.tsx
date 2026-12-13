import { useEffect, useState } from 'react';
import { stripPlanBlock } from '../../core/plan';
import {
  AGENT_LABELS,
  type AgentId,
  type BackgroundTask,
  type ChatMessage,
  type MessageKind,
  type Part,
  type PlanTask,
  type RouteInfo,
  type TaskStatus,
  type TeamStatus,
  type ToolPart,
  messageText,
} from '../../core/types';
import { t } from '../../i18n';
import { type Piece, AGENT_SHORT, cx, formatDuration, formatTokens, isFileTool, toolIcon } from '../util';
import { post } from '../vscode';
import { Markdown } from './Markdown';
import { IncomingQuestion, QuestionForm } from './QuestionForm';

const TEAM_STATUS_ICONS: Record<TeamStatus['status'], string> = {
  done: 'pass-filled',
  continue: 'sync',
  blocked: 'question',
};

const TASK_STATUS_ICONS: Record<TaskStatus, string> = {
  pending: 'circle-large-outline',
  running: 'loading codicon-modifier-spin',
  done: 'pass-filled',
  error: 'error',
  stopped: 'debug-stop',
  skipped: 'circle-slash',
};

interface Props {
  byId: ReadonlyMap<string, ChatMessage>;
  message: ChatMessage;
  /** Team or another message is running: actions that start work are disabled. */
  busy: boolean;
  canReview: boolean;
  /** Agents whose last run hit the quota: retrying their failed work goes to a colleague. */
  outOfQuota: ReadonlySet<AgentId>;
  /** The stretch of the run to show, when it took in messages mid-turn; the whole run otherwise. */
  piece?: Piece;
}

export function MessageView({ message, byId, busy, canReview, outOfQuota, piece }: Props) {
  if (message.role === 'user') return <UserMessage message={message} />;
  if (message.role === 'system') {
    return (
      <div className="notice">
        <i className="codicon codicon-info" /> {messageText(message)}
      </div>
    );
  }
  return <AgentMessage message={message} byId={byId} busy={busy} canReview={canReview} outOfQuota={outOfQuota} piece={piece} />;
}

function UserMessage({ message }: { message: ChatMessage }) {
  return (
    <div className="msg user">
      <div className="bubble">
        <Markdown text={messageText(message)} />
      </div>
      {message.steered?.length ? (
        <div className="msg-steered">{message.steeredLate?.length ? t().composer.steeredLate : t().composer.steered}</div>
      ) : null}
    </div>
  );
}

function AgentMessage({ message: m, byId, busy, canReview, outOfQuota, piece }: Props) {
  const agent = m.agent;
  const live = m.status === 'streaming' || m.status === 'routing';
  const head = piece?.first ?? true;
  const tail = piece?.last ?? true;
  // Only pending or legacy cards without a recorded position belong at the end.
  const shows = (id: string) => piece?.card === id || (tail && !m.questionCuts?.some((cut) => cut.card === id));
  const whole = head && tail;
  const asking = m.questions?.some((q) => q.status === 'waiting' || q.status === 'sending');
  const raw = messageText(m);
  // Plans and checks end with machine-readable blocks for the orchestrator; hide them while they stream too.
  const isPlan = m.kind === 'plan' || m.kind === 'report';
  const text = isPlan ? stripPlanBlock(raw) : raw;
  const own = piece?.parts ?? m.parts;
  const parts = isPlan ? own.map((p) => (p.type === 'text' ? { ...p, text: stripPlanBlock(p.text) } : p)) : own;
  const s = t().message;
  const kindLabel = m.kind ? s.kinds[m.kind] : undefined;
  const collapsible = whole && !live && (m.kind === 'brainstorm' || m.kind === 'debate') && text.length > 1400;
  const [expanded, setExpanded] = useState(false);
  // A stretch below a message the run took in waits on its own: what the run wrote above doesn't count.
  const waiting =
    m.status === 'streaming' &&
    (whole
      ? !text && !m.parts.some((p) => p.type === 'tool' && p.status === 'running')
      : !own.some((p) => (p.type === 'text' ? p.text.trim() : p.status === 'running')));
  // The turn is over but background tasks still run: the agent waits for them, it isn't thinking (P01S14).
  const backgroundRunning = (m.background ?? []).filter((x) => x.status === 'running').length;
  const awaitingBackground = m.status === 'streaming' && !!m.turnEnded && backgroundRunning > 0;

  return (
    <div className={cx('msg', 'agent', agent && `agent-${agent}`, m.kind === 'synthesis' && 'synthesis', m.status === 'error' && 'failed')}>
      <div className={cx('avatar', live && tail && 'pulse')}>
        {agent ? AGENT_SHORT[agent] : <i className="codicon codicon-loading codicon-modifier-spin" />}
      </div>
      <div className="msg-body">
        <div className="msg-head">
          <span className="msg-name">{agent ? AGENT_LABELS[agent] : s.router}</span>
          {head && kindLabel && <span className="kind-badge">{kindLabel}</span>}
          {head && m.route && <RouteChip route={m.route} />}
        </div>
        {head && m.subtitle && <div className="msg-subtitle">{m.subtitle}</div>}

        {head && m.status === 'routing' && <div className="thinking">{s.routing}</div>}
        {head && m.route && (m.route.via === 'llm' || m.route.via === 'heuristic') && <RouteReason route={m.route} />}

        <div className={cx('msg-content', collapsible && !expanded && 'collapsed')}>
          {/* The turn over and only background tasks left (P01S14): its tools show as done, none is still going. */}
          <Parts parts={parts} live={live && tail && !asking && !m.turnEnded} />
        </div>
        {m.incoming?.map((ref) => {
          if (!shows(ref.id)) return null;
          const card = byId.get(ref.source)?.questions?.find((c) => c.id === ref.id);
          return card && <IncomingQuestion key={ref.id} card={card} from={ref.from} />;
        })}
        {m.questions?.map((card) => shows(card.id) && <QuestionForm key={card.id} card={card} />)}
        {tail && isPlan && live && !asking && raw.includes('```team-') && (
          <div className="thinking">
            {raw.includes('```team-plan') ? s.assigning : s.summing}
            <span className="dots" />
          </div>
        )}
        {tail && m.teamStatus && (
          <div className={cx('team-status', m.teamStatus.status)}>
            <i className={`codicon codicon-${TEAM_STATUS_ICONS[m.teamStatus.status]}`} />
            <b>{s.teamStatus[m.teamStatus.status]}</b>
            {m.teamStatus.reason && <span>— {m.teamStatus.reason}</span>}
          </div>
        )}
        {tail && m.plan && <PlanCard tasks={m.plan} title={m.kind === 'report' ? s.nextIteration((m.iteration ?? 1) + 1) : undefined} />}
        {collapsible && (
          <button className="link-button" onClick={() => setExpanded((v) => !v)}>
            {expanded ? s.collapse : s.expand}
          </button>
        )}

        {tail && m.background?.length ? <BackgroundTasks tasks={m.background} /> : null}
        {tail && awaitingBackground && (
          <div className="bg-waiting">{m.turnStopped ? s.turnStopped(backgroundRunning) : s.backgroundRunning(backgroundRunning)}</div>
        )}
        {tail && !asking && waiting && !awaitingBackground && (
          <div className="thinking">
            {s.thinking}<span className="dots" />
          </div>
        )}
        {tail && live && <Elapsed since={m.createdAt} />}

        {tail && m.status === 'error' && (
          <div className="error-box">
            <i className="codicon codicon-error" />
            <span>{m.error || s.error}</span>
          </div>
        )}
        {tail && m.status === 'stopped' && <div className="stopped">{s.stopped}</div>}

        {tail && m.sideMention && <div className="msg-subtitle side-mention" role="status">{s.sideMention}</div>}
        {tail && !live && <Footer m={m} busy={busy} canReview={canReview} text={text} handOver={!!m.agent && outOfQuota.has(m.agent)} />}
      </div>
    </div>
  );
}

function RouteChip({ route }: { route: RouteInfo }) {
  const s = t().message;
  const model = route.resolvedModel ?? route.model ?? s.route.defaultModel;
  const title = [
    `${s.route.model}: ${model}`,
    `${s.route.effort}: ${route.effort}`,
    `${s.route.tier}: ${s.tiers[route.tier]}${route.domain ? ` · ${s.route.domain}: ${s.domains[route.domain]}` : ''}`,
    `${s.route.access}: ${s.autonomy[route.autonomy]}`,
    `${s.route.reason}: ${route.reason}`,
  ].join('\n');
  return (
    <span className="route-chip" title={title}>
      {route.model ?? shortModel(model)} · {route.effort}
      {route.autonomy === 'readonly' && <i className="codicon codicon-lock" />}
    </span>
  );
}

function RouteReason({ route }: { route: RouteInfo }) {
  const s = t().message;
  return (
    <div className="route-reason">
      <i className={cx('codicon', route.via === 'llm' ? 'codicon-sparkle' : 'codicon-symbol-ruler')} />
      {s.tierTask(s.tiers[route.tier])}
      {route.domain && route.domain !== 'other' ? ` · ${s.domains[route.domain]}` : ''} — {route.reason}
    </div>
  );
}

function Parts({ parts, live }: { parts: Part[]; live: boolean }) {
  // Consecutive tool calls collapse into one group between paragraphs of text.
  const blocks: ({ kind: 'text'; text: string } | { kind: 'tools'; tools: ToolPart[] })[] = [];
  for (const p of parts) {
    if (p.type === 'text') {
      if (p.text.trim()) blocks.push({ kind: 'text', text: p.text });
    } else {
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'tools') last.tools.push(p);
      else blocks.push({ kind: 'tools', tools: [p] });
    }
  }
  return (
    <>
      {blocks.map((b, i) =>
        b.kind === 'text' ? <Markdown key={i} text={b.text} /> : <ToolGroup key={i} tools={b.tools} live={live && i === blocks.length - 1} />,
      )}
    </>
  );
}

const TOOL_ICONS: Record<ToolPart['status'], string> = {
  running: 'codicon-loading codicon-modifier-spin',
  ok: 'codicon-check',
  error: 'codicon-error',
  stopped: 'codicon-debug-stop',
};

function ToolGroup({ tools, live }: { tools: ToolPart[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const running = tools.filter((t) => t.status === 'running');
  const failed = tools.filter((t) => t.status === 'error').length;
  // Cut off by Stop or a stopped turn: not a failure (P01S14C02).
  const stopped = tools.filter((t) => t.status === 'stopped').length;
  const current = running[running.length - 1] ?? (live ? tools[tools.length - 1] : undefined);
  const s = t().message;

  return (
    <div className={cx('tool-group', open && 'open')}>
      <button className="tool-summary" onClick={() => setOpen((v) => !v)}>
        <i className={cx('codicon', open ? 'codicon-chevron-down' : 'codicon-chevron-right')} />
        {current ? (
          <>
            {/* Only a tool still running spins (P01S14). */}
            <i
              className={cx(
                'codicon',
                TOOL_ICONS[current.status],
              )}
            />
            <span className="tool-name">{current.name}</span>
            {current.detail && <span className="tool-detail">{current.detail}</span>}
            <ToolElapsed tool={current} />
          </>
        ) : (
          <span>
            {s.tools(tools.length)}
            {failed > 0 && <span className="tool-failed"> · {s.toolsFailed(failed)}</span>}
            {stopped > 0 && <span className="tool-stopped"> · {s.toolsStopped(stopped)}</span>}
          </span>
        )}
      </button>
      {open && (
        <ul className="tool-list">
          {tools.map((t) => (
            <li key={t.id} className={cx('tool', t.status)}>
              <i className={cx('codicon', `codicon-${toolIcon(t.name)}`)} />
              <span className="tool-name">{t.name}</span>
              {t.detail &&
                (isFileTool(t.name) ? (
                  <button className="tool-detail file-ref" onClick={() => post({ type: 'openFile', path: t.detail! })}>
                    {t.detail}
                  </button>
                ) : (
                  <span className="tool-detail">{t.detail}</span>
                ))}
              <ToolElapsed tool={t} />
              <i
                className={cx(
                  'codicon',
                  'tool-status',
                  TOOL_ICONS[t.status],
                )}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PlanCard({ tasks, title }: { tasks: PlanTask[]; title?: string }) {
  const s = t().message;
  const done = tasks.filter((task) => task.status === 'done').length;
  return (
    <div className="plan-card">
      <div className="plan-head">
        <i className="codicon codicon-checklist" />
        {title ?? s.teamTasks} · {done}/{tasks.length}
      </div>
      <ul className="plan-tasks">
        {tasks.map((t, i) => {
          const status = s.taskStatus[t.status];
          const deps = t.dependsOn.map((d) => tasks.findIndex((x) => x.id === d) + 1).filter((n) => n > 0);
          const meta = [t.scope, deps.length ? s.after(deps.join(', ')) : ''].filter(Boolean).join(' · ');
          return (
            <li key={t.id} className={cx('plan-task', t.status, `agent-${t.agent}`)}>
              <i className={`codicon codicon-${TASK_STATUS_ICONS[t.status]} task-status`} title={status} />
              <span className="avatar small" title={AGENT_LABELS[t.agent]}>
                {AGENT_SHORT[t.agent]}
              </span>
              <div className="task-text">
                <button
                  className="task-title"
                  disabled={!t.messageId}
                  title={t.messageId ? s.goToTask : status}
                  onClick={() => document.getElementById(`msg-${t.messageId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                >
                  {i + 1}. {t.title}
                </button>
                {meta && <span className="task-meta">{meta}</span>}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Footer({ m, busy, canReview, text, handOver }: { m: ChatMessage; busy: boolean; canReview: boolean; text: string; handOver: boolean }) {
  const actions: { icon: string; label: string; title: string; run: () => void; primary?: boolean }[] = [];
  const s = t().message;
  const a = s.actions;
  // Plans, reviews and summaries are about other work; plan tasks and the report keep their own brief.
  const work = m.kind !== 'synthesis' && m.kind !== 'review' && m.kind !== 'plan';
  const redoable = work && m.kind !== 'task' && m.kind !== 'report';

  // Incoming requests belong to one specific run. Do not offer retry or failover.
  if (!m.answering && (m.status === 'error' || m.status === 'stopped')) {
    // Mirrors the host: discussions stay with their author, other work goes to a colleague with quota left.
    const elsewhere = handOver && m.kind !== 'brainstorm' && m.kind !== 'debate' && m.kind !== 'fix';
    const retry = elsewhere ? a.retryElsewhere(AGENT_LABELS[m.agent!]) : a.retry;
    actions.push({ icon: elsewhere ? 'arrow-swap' : 'refresh', ...retry, run: () => post({ type: 'rerun', id: m.id, stronger: false }), primary: true });
  }
  if (!m.answering && m.status === 'done') {
    if (m.kind === 'review') {
      actions.push({ icon: 'tools', ...a.fix, run: () => post({ type: 'fix', id: m.id }), primary: true });
    }
    if (m.kind === 'report' && m.goal && m.teamStatus?.status !== 'done') {
      const id = m.id;
      const ready = m.plan?.length && m.plan.every((t) => t.status === 'pending');
      actions.push({
        icon: 'debug-continue',
        label: a.continue.label,
        title: ready ? a.continueReady : a.continue.title,
        run: () => post({ type: 'continueTeam', id }),
        primary: m.teamStatus?.status === 'continue',
      });
    }
    if (m.kind === 'synthesis' && m.round) {
      const round = m.round;
      actions.push({ icon: 'comment-discussion', ...a.debate, run: () => post({ type: 'debate', round }) });
    }
    if (work && canReview) {
      actions.push({ icon: 'eye', ...a.review, run: () => post({ type: 'review', id: m.id }) });
    }
    if (redoable && m.route && m.route.tier !== 'critical') {
      actions.push({ icon: 'arrow-up', ...a.stronger, run: () => post({ type: 'rerun', id: m.id, stronger: true }) });
    }
  }

  return (
    <div className="msg-footer">
      <div className="msg-actions">
        {actions.map((a) => (
          <button key={a.label} className={cx('action', a.primary && 'primary')} title={a.title} disabled={busy} onClick={a.run}>
            <i className={`codicon codicon-${a.icon}`} />
            {a.label}
          </button>
        ))}
        {text && <CopyButton text={text} />}
      </div>
      <div className="msg-stats">
        {m.usage && (
          <span title={s.tokens}>
            {formatTokens(m.usage.input)} → {formatTokens(m.usage.output)}
          </span>
        )}
        {m.endedAt && <span>{formatDuration(m.endedAt - m.createdAt)}</span>}
      </div>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="action"
      title={t().message.copyAnswer}
      onClick={() => {
        post({ type: 'copy', text });
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
    >
      <i className={cx('codicon', done ? 'codicon-check' : 'codicon-copy')} />
    </button>
  );
}

/** How long a tool has run, counting while it runs and fixed once it ends (P01S14). */
function ToolElapsed({ tool }: { tool: ToolPart }) {
  const running = tool.status === 'running' && !tool.endedAt;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  // A tool cut off with its run (no end of its own) has no time to show.
  const end = tool.endedAt ?? (running ? now : undefined);
  if (!tool.startedAt || end === undefined) return null;
  return <span className="tool-elapsed">{formatDuration(end - tool.startedAt)}</span>;
}

const BACKGROUND_ICONS: Record<BackgroundTask['status'], string> = {
  running: 'codicon-loading codicon-modifier-spin',
  completed: 'codicon-check',
  failed: 'codicon-error',
  stopped: 'codicon-debug-stop',
  unknown: 'codicon-question',
};

/** The tasks a run left in the background (P01S14): what each is, when it began and how it ended. */
function BackgroundTasks({ tasks }: { tasks: BackgroundTask[] }) {
  const s = t().message;
  return (
    <div className="bg-tasks" aria-label={s.background}>
      {tasks.map((x) => (
        <div key={x.id} className={cx('bg-task', x.status)} data-id={x.id} data-status={x.status}>
          <i className={cx('codicon', BACKGROUND_ICONS[x.status])} />
          <span className="bg-desc">{x.description ?? x.id}</span>
          <span className="bg-id">{x.id}</span>
          <span className="bg-started">{clock(x.startedAt)}</span>
          <span className="bg-status">{s.backgroundStatus[x.status]}</span>
        </div>
      ))}
    </div>
  );
}

/** Local time of day, HH:MM:SS. */
function clock(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <div className="elapsed">{formatDuration(now - since)}</div>;
}

function shortModel(model: string): string {
  return model.replace(/^claude-/, '');
}

export function RoundHeader({ kind, agents }: { kind: MessageKind; agents: string[] }) {
  return (
    <div className="round-header">
      <span className="round-line" />
      <span className="round-label">
        <i className={cx('codicon', kind === 'debate' ? 'codicon-comment-discussion' : 'codicon-lightbulb')} />
        {t().message.kinds[kind === 'debate' ? 'debate' : 'brainstorm']} · {agents.join(', ')}
      </span>
      <span className="round-line" />
    </div>
  );
}
