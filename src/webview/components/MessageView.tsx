import { geminiVariant } from '../../core/geminiModels';
import { Fragment, createContext, memo, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { usable } from '../../core/members';
import { draftOf } from '../../core/restore';
import { IMAGE_FILE, isMedia, splitAttachments } from '../../core/paths';
import { stripPlanBlock } from '../../core/plan';
import { agentName, lookOf } from '../../core/appearance';
import {
  type BackgroundTask,
  type ChatMessage,
  type JobView,
  type QuestionCard,
  type MessageKind,
  type Part,
  type PlanTask,
  type RouteInfo,
  type TaskStatus,
  type TeamStatus,
  type ToolPart,
  type ViewState,
  messageText,
} from '../../core/types';
import { t, teamStatusLabel } from '../../i18n';
import { useGivesWay, usePreview } from '../previews';
import { pinMedia, replyImages } from '../replyImages';
import { MediaPlayer } from './MediaPlayer';
import { type Piece, cx, formatDuration, formatTokens, isFileTool, messageTime, toolIcon } from '../util';
import { post } from '../vscode';
import { hideStreamingSuggestion } from '../suggestion';
import { joinedText, type JobPlace } from '../jobText';
import { JobArrived, JobCard } from './JobCard';
import { AvatarFace } from './Looks';
import { Markdown } from './Markdown';
import { IncomingQuestion, QuestionForm } from './QuestionForm';
import { ReviewButton, type ReviewChoice } from './ReviewPicker';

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

// Only the action bar needs to react to a change of availability or reviewer. `attach` takes a reply's picture to the draft.
// `stop` stops just these runs (P01S25); none in a chat that can only be read here.
export const MessageActions = createContext<{ busy: boolean; review: ReviewChoice; attach: (image: string) => void; stop?: (runs: ChatMessage[]) => void } | null>(null);

interface Props {
  blocked?: boolean;
  /** Another window runs this for a job, and takes the answers given here (P01S34C05). */
  away?: ViewState['away'];
  incoming?: (QuestionCard | undefined)[];
  /** How the jobs of this chat stand now, and where the message's own one is among its messages (P01S34C05). */
  jobs?: Record<string, JobView>;
  place?: JobPlace;
  message: ChatMessage;
  handOver: boolean;
  piece?: Piece;
}

// The receiver keeps unchanged messages by reference. Include the inputs to module-level display helpers too.
type Display = Pick<ViewState, 'locale' | 'looks' | 'extraMembers'> & { day: string };

/** Offers to check the CLIs again that a message couldn't work with, saying first what that costs (P01S32C02 D7, D11). */
function Recheck({ of }: { of: ChatMessage }) {
  const s = t().descriptors;
  return of.recheck?.map(({ agent, calls }) => (
    <div key={agent} className="recheck">
      <button className="link-button" onClick={() => post({ type: 'recheck', agent })}>{s.recheck(agentName(agent))}</button>
      <span>{s.cost(agentName(agent), calls)}</span>
    </div>
  ));
}

export const MessageView = memo(function MessageView({ blocked, away, message, incoming, jobs, place = 'last', handOver, piece }: Props & Display) {
  const { job } = message;
  if (job) return <JobArrived mark={job} view={(place === 'last' && jobs?.[job.id]) || job.view} place={place} />;
  if (message.role === 'user') return <UserMessage message={message} />;
  if (message.role === 'system') {
    return (
      <>
        <div className="notice">
          <i className="codicon codicon-info" /> {messageText(message)}
        </div>
        {!blocked && <Recheck of={message} />}
      </>
    );
  }
  return <AgentMessage blocked={blocked} away={away} message={message} incoming={incoming} jobs={jobs} handOver={handOver} piece={piece} />;
});

function UserMessage({ message }: { message: ChatMessage }) {
  const raw = messageText(message);
  const { text, images, media } = splitAttachments(raw);
  // Inline references also have previews but never take a number.
  const pictures = images.length ? draftOf(raw).attachments.filter((p) => IMAGE_FILE.test(p)) : undefined;
  // Once the CEO gives themselves a name or a picture, their messages wear it like the agents' do.
  const { name, avatar } = lookOf('user');
  return (
    <div className="msg user agent-user">
      <div className="msg-body user-body">
        <div className="msg-head user-head">
          {name}
          <MessageTime ts={message.createdAt} />
        </div>
        <div className="bubble">
          {text && <Markdown text={text} chats="chips" pictures={pictures} />}
          {images.length > 0 && (
            <div className="message-images">
              {images.map((p) => (
                <MessageImage key={p} path={p} />
              ))}
            </div>
          )}
          {media.map((p) => <MediaPlayer key={p} path={p} missing={<MissingFile path={p} />} />)}
        </div>
        {message.joined ? <div className="msg-steered" role="status">{joinedText(message.joined)}</div> : message.steered?.length ? (
          <div className="msg-steered">{message.steeredLate?.length ? t().composer.steeredLate : t().composer.steered}</div>
        ) : null}
      </div>
      {(name || avatar) && (
        <div className="avatar">
          <AvatarFace agent="user" />
        </div>
      )}
    </div>
  );
}

const MissingFile = ({ path }: { path: string }) => (
  <button className="message-image missing" title={path} onClick={() => post({ type: 'openFile', path })}>{path}</button>
);

/** The original text survives in replies, so only an unavailable user attachment needs a fallback. */
function MessageImage({ path, reply = false, named }: { path: string; reply?: boolean; named?: string[] }) {
  const preview = usePreview(path, reply);
  const givesWay = useGivesWay(path, preview, named);
  const actions = useContext(MessageActions);
  if (reply && (!preview || givesWay)) return null;
  const picture = (
    <button className={cx('message-image', preview === null && 'missing')} title={preview?.file ?? path} onClick={() => post({ type: 'openFile', path: preview?.file ?? path, exact: !!preview })}>
      {preview ? <img src={preview.src} alt={path} /> : preview === null ? path : <i className="codicon codicon-loading codicon-modifier-spin" />}
    </button>
  );
  if (!reply) return picture;
  const label = t().message.attachImage;
  return (
    <div className="reply-image">
      {picture}
      <button className="icon-button attach-image" title={label} aria-label={label} onClick={() => actions?.attach(preview!.file)}>
        <i className="codicon codicon-attach" />
      </button>
    </div>
  );
}

/** `named` comes with generated pictures: those the reply shows itself, in the place its author chose. */
function ReplyImages({ paths, named, onPlay }: { paths: string[]; named?: string[]; onPlay?: (path: string) => void }) {
  const row = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const target = row.current!;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setNear(true);
        observer.disconnect();
      }
    }, { root: target.closest('.messages'), rootMargin: '320px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  return (
    <>
      <div className="reply-images" ref={row}>
        {near && paths.map(path => !isMedia(path) && <MessageImage key={path} path={path} named={named} reply />)}
      </div>
      {paths.map(path => isMedia(path) && <MediaPlayer key={path} path={path} onPlay={() => onPlay?.(path)} />)}
    </>
  );
}

// All rows of a split reply share one immutable webview snapshot.
const imageRows = new WeakMap<ChatMessage, Map<number, string[]>>();

/** The message's own time in its top right corner; the date and seconds in the tooltip. */
function MessageTime({ ts }: { ts: number }) {
  const { short, full } = messageTime(ts);
  return (
    <time className="msg-time" dateTime={new Date(ts).toISOString()} title={full}>
      {short}
    </time>
  );
}

function AgentMessage({ blocked, away, message: m, incoming, jobs, handOver, piece }: Props) {
  const agent = m.agent;
  const images = imageRows.get(m) ?? replyImages(m);
  imageRows.set(m, images);
  const live = m.status === 'streaming' || m.status === 'routing';
  const asking = m.questions?.some((q) => q.status === 'waiting' || q.status === 'sending');
  const head = piece?.first ?? true;
  const tail = piece?.last ?? true;
  // Only pending or legacy cards without a recorded position belong at the end.
  const shows = (id: string) => piece?.card === id || (tail && !m.questionCuts?.some((cut) => cut.card === id));
  const whole = head && tail;
  const raw = messageText(m);
  // Plans and checks end with machine-readable blocks for the orchestrator; hide them while they stream too.
  const isPlan = m.kind === 'plan' || m.kind === 'report';
  const text = isPlan ? stripPlanBlock(raw) : raw;
  const writes = (fence: string) => m.parts.some((p) => p.type === 'text' && p.text.includes(fence));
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
      : !own.some((p) => (p.type === 'text' ? p.text.trim() : p.type === 'tool' && p.status === 'running')));
  // The turn is over but background tasks still run: the agent waits for them, it isn't thinking (P01S14).
  const left = (m.background ?? []).filter((x) => x.status === 'running');
  const backgroundRunning = left.length;
  // Codex and Gemini wait for a timer without ending the turn (P01S31 D8).
  const awaitingTimer = !m.stopping && !asking && left.some((x) => x.timer?.turn === 'waits');
  const awaitingBackground = m.status === 'streaming' && backgroundRunning > 0 && (!!m.turnEnded || awaitingTimer);

  return (
    <div className={cx('msg', 'agent', agent && `agent-${agent}`, m.kind === 'synthesis' && 'synthesis', m.status === 'error' && 'failed')}>
      <div className={cx('avatar', live && tail && 'pulse')}>
        {agent ? <AvatarFace agent={agent} /> : <i className={m.status === 'routing' ? 'codicon codicon-loading codicon-modifier-spin' : 'codicon codicon-git-branch'} />}
      </div>
      <div className="msg-body">
        <div className="msg-head">
          <span className="msg-name">{agent ? agentName(agent) : s.router}</span>
          {head && kindLabel && <span className="kind-badge">{kindLabel}</span>}
          {head && m.route && <RouteChip route={m.route} />}
          {head && <MessageTime ts={m.createdAt} />}
        </div>
        {head && m.subtitle && <div className="msg-subtitle">{m.subtitle}</div>}

        {head && m.status === 'routing' && <div className="thinking">{s.routing}</div>}
        {head && m.route && (m.route.via === 'llm' || m.route.via === 'heuristic') && <RouteReason route={m.route} />}

        <div className={cx('msg-content', collapsible && !expanded && 'collapsed')}>
          {/* The turn over and only background tasks left (P01S14), or only a timer to wait for: its tools show as done, none is still going. */}
          <Parts
            start={piece && own.length ? m.parts.indexOf(own[0]) : 0}
            parts={live && tail ? hideStreamingSuggestion(parts) : parts}
            live={live && tail && !asking && !m.turnEnded && !awaitingTimer}
            images={images}
            message={m.id}
          />
        </div>
        {m.incoming?.map((ref, i) => {
          if (!shows(ref.id)) return null;
          const card = incoming?.[i];
          return card && <IncomingQuestion key={ref.id} card={card} from={ref.from} />;
        })}
        {m.questions?.map((card) => shows(card.id) && <QuestionForm key={card.id} card={card} blocked={blocked} away={away} from={agent} />)}
        {m.jobs?.map((card) => shows(card.id) && <JobCard key={card.id} card={card} view={jobs?.[card.id] ?? card.view} from={agent} />)}
        {tail && isPlan && live && !asking && writes('```team-') && (
          <div className="thinking">
            {writes('```team-plan') ? s.assigning : s.summing}
            <span className="dots" />
          </div>
        )}
        {tail && m.teamStatus && (
          <div className={cx('team-status', m.teamStatus.status)}>
            <i className={`codicon codicon-${TEAM_STATUS_ICONS[m.teamStatus.status]}`} />
            <b>{teamStatusLabel(m.teamStatus)}</b>
            {m.teamStatus.reason && <span>— {m.teamStatus.reason}</span>}
          </div>
        )}
        {tail && m.plan && <PlanCard tasks={m.plan} title={m.kind === 'report' ? s.nextIteration((m.iteration ?? 1) + 1) : undefined} />}
        {collapsible && (
          <button className="link-button history-expand" onClick={() => setExpanded((v) => !v)}>
            {expanded ? s.collapse : s.expand}
          </button>
        )}

        {tail && m.status === 'streaming' && m.reconnectNotice && <div className="thinking" role="status">{m.reconnectNotice}</div>}
        {tail && m.background?.length ? <BackgroundTasks tasks={m.background} /> : null}
        {tail && awaitingBackground && (
          <div className="bg-waiting">
            {left.every((x) => x.timer)
              ? <TimerWaiting timers={left} stopped={m.turnStopped} />
              : (m.turnStopped ? s.turnStopped : s.backgroundRunning)(backgroundRunning)}
          </div>
        )}
        {tail && !asking && !m.reconnectNotice && !m.stopping && waiting && !awaitingBackground && (
          <div className="thinking">
            {s.thinking}<span className="dots" />
          </div>
        )}
        {tail && live && (
          <div className="live-foot">
            <Elapsed since={m.createdAt} />
            {m.stopping ? <Stopping m={m} /> : <StopOne m={m} />}
          </div>
        )}

        {tail && m.status === 'error' && (
          <div className="error-box">
            <i className="codicon codicon-error" />
            <span>{m.error || s.error}</span>
          </div>
        )}
        {tail && m.status === 'error' && !blocked && <Recheck of={m} />}
        {tail && m.status === 'stopped' && <div className="stopped">{m.interrupted ? s.interrupted : s.stopped}</div>}

        {tail && m.sideMention && <div className="msg-subtitle side-mention" role="status">{s.sideMention}</div>}
        {tail && !live && <Footer m={m} text={text} handOver={handOver} />}
      </div>
    </div>
  );
}

function RouteChip({ route }: { route: RouteInfo }) {
  const s = t().message;
  const model = route.resolvedModel ?? route.model ?? s.route.defaultModel;
  const gemini = route.agent === 'gemini' ? geminiVariant(model) : undefined;
  const effort = gemini?.effort ?? route.effort;
  const showEffort = route.agent !== 'gemini' || !/^gemini-pro-orchestrator(?:-|$)/.test(model);
  const title = [
    `${s.route.model}: ${model}`,
    ...(showEffort ? [`${s.route.effort}: ${effort}`] : []),
    `${s.route.tier}: ${s.tiers[route.tier]}${route.domain ? ` · ${s.route.domain}: ${s.domains[route.domain]}` : ''}`,
    `${s.route.access}: ${s.autonomy[route.autonomy]}`,
    `${s.route.reason}: ${route.reason}`,
  ].join('\n');
  return (
    <span className="route-chip" title={title}>
      {gemini?.family ?? route.model ?? shortModel(model)}{showEffort && ` · ${effort}`}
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

function Parts({ parts, live, start, images, message }: { parts: Part[]; live: boolean; start: number; images: Map<number, string[]>; message: string }) {
  // Between paragraphs of text, tool calls collapse into one group and the pictures they made share one row.
  const blocks: ({ kind: 'text'; text: string; part: number } | { kind: 'tools'; tools: ToolPart[] } | { kind: 'images'; paths: string[] } | { kind: 'wake'; at: number })[] = [];
  let tools: ToolPart[] | undefined;
  let paths: string[] | undefined;
  for (const [index, p] of parts.entries()) {
    if (p.type === 'text') {
      if (!p.text.trim()) continue;
      blocks.push({ kind: 'text', text: p.text, part: start + index });
      tools = paths = undefined;
    } else if (p.type === 'wake') {
      blocks.push({ kind: 'wake', at: p.at });
      tools = paths = undefined;
    } else if (p.type === 'image') {
      if (!paths) blocks.push({ kind: 'images', paths: (paths = []) });
      paths.push(p.path);
    } else {
      if (!tools) blocks.push({ kind: 'tools', tools: (tools = []) });
      tools.push(p);
    }
  }
  return (
    <>
      {blocks.map((b, i) => {
        if (b.kind === 'tools') return <ToolGroup key={i} tools={b.tools} live={live && b.tools === tools} />;
        if (b.kind === 'wake') return <TimerWoke key={i} at={b.at} />;
        if (b.kind === 'images') return <ReplyImages key={i} paths={b.paths} named={[...images.values()].flat()} />;
        const paths = images.get(b.part);
        return (
          <Fragment key={i}>
            <Markdown text={b.text} part={b.part} chats />
            {paths && <ReplyImages paths={paths} onPlay={(path) => pinMedia(message, path, b.part)} />}
          </Fragment>
        );
      })}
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
              <span className="avatar small" title={agentName(t.agent)}>
                <AvatarFace agent={t.agent} />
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

function Footer({ m, text, handOver }: { m: ChatMessage; text: string; handOver: boolean }) {
  const { busy, review } = useContext(MessageActions)!;
  const actions: ({ icon: string; label: string; title: string; run: () => void; primary?: boolean } | { label: string; node: ReactNode })[] = [];
  const s = t().message;
  const a = s.actions;
  // Plans, reviews and summaries are about other work; plan tasks and the report keep their own brief.
  const work = m.kind !== 'synthesis' && m.kind !== 'review' && m.kind !== 'plan' && !m.command;
  const redoable = work && m.kind !== 'task' && m.kind !== 'report';

  if ((m.status === 'error' || m.status === 'stopped') && !m.command && !m.answering) {
    // Mirrors the host: discussions and picked agents (a reviewer, a role) stay with their author, other work goes to a colleague with quota left.
    const elsewhere = handOver && !m.picked && m.kind !== 'brainstorm' && m.kind !== 'debate' && m.kind !== 'fix';
    const retry = elsewhere ? a.retryElsewhere(agentName(m.agent!)) : a.retry;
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
    if (work && review.agents.some(usable)) {
      actions.push({ label: 'review', node: <ReviewButton message={m} choice={review} busy={busy} /> });
    }
    if (redoable && m.route && m.route.tier !== 'critical') {
      actions.push({ icon: 'arrow-up', ...a.stronger, run: () => post({ type: 'rerun', id: m.id, stronger: true }) });
    }
  }

  return (
    <div className="msg-footer">
      <div className="msg-actions">
        {actions.map((a) =>
          'node' in a ? (
            <Fragment key={a.label}>{a.node}</Fragment>
          ) : (
            <button key={a.label} className={cx('action', a.primary && 'primary')} title={a.title} disabled={busy} onClick={a.run}>
              <i className={`codicon codicon-${a.icon}`} />
              {a.label}
            </button>
          ),
        )}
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

/** Where a timer the agent set woke it (P01S31): what follows is what it did then. */
function TimerWoke({ at }: { at: number }) {
  const { short, full } = messageTime(at);
  return (
    <div className="timer-woke" title={full}>
      <i className="codicon codicon-clock" /> {t().message.timerWoke(short)}
    </div>
  );
}

/** When the first of these timers goes off, as the CLI said or Harness worked out; none when one has no time and may come first. */
function nextTimer(timers: BackgroundTask[]): number | undefined {
  const due = Math.min(...timers.map((x) => x.timer?.dueAt ?? NaN));
  return Number.isNaN(due) ? undefined : due;
}

const timerTime = (at: number | undefined) => (at === undefined ? '' : messageTime(at).short);

/** Only timers are left: when the next one goes off, and how far off that is. */
function TimerWaiting({ timers, stopped }: { timers: BackgroundTask[]; stopped?: boolean }) {
  const now = useNow();
  const s = t().message;
  const at = nextTimer(timers);
  const minutes = at === undefined ? 0 : Math.ceil((at - now) / 60_000);
  return (
    <>
      <i className="codicon codicon-clock" />{' '}
      {(stopped ? s.timerTurnStopped : s.timerWaiting)(minutes > 0 ? s.timerIn(timerTime(at), Math.floor(minutes / 60), minutes % 60) : timerTime(at))}
    </>
  );
}

/** The tasks a run left in the background (P01S14): what each is, when it began and how it ended. A timer: when it goes off next. */
function BackgroundTasks({ tasks }: { tasks: BackgroundTask[] }) {
  const s = t().message;
  return (
    <div className="bg-tasks" aria-label={s.background}>
      {tasks.map((x) => x.timer ? (
        <div key={x.id} className={cx('bg-task', 'timer', x.status)} data-id={x.id} data-status={x.status}>
          <i className={cx('codicon', x.status === 'running' ? 'codicon-clock' : BACKGROUND_ICONS[x.status])} />
          <span className="bg-desc">{s.timer(x.description ?? '')}</span>
          <span className="bg-status">{x.status === 'running' ? s.timerNext(timerTime(x.timer.dueAt)) : s.backgroundStatus[x.status]}</span>
        </div>
      ) : (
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

/** Stops this reply alone (P01S25): the button by the input stops everything. */
function StopOne({ m }: { m: ChatMessage }) {
  const stop = useContext(MessageActions)?.stop;
  if (!stop || !m.agent || m.status !== 'streaming') return null;
  const s = t().message;
  return (
    <button className="action stop-one" title={s.stopOneHint(agentName(m.agent))} onClick={() => stop([m])}>
      <i className="codicon codicon-debug-stop" />
      {m.kind === 'task' ? s.stopTask : s.stopOne}
    </button>
  );
}

/** A stop that takes longer than this says what it waits for. Codex alone in its server is ended after 5 s. */
const STOP_SLOW_MS = 6000;

/** From Stop until the run has ended (P01S25C03). */
function Stopping({ m }: { m: ChatMessage }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), Math.max(0, m.stopping! + STOP_SLOW_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [m.stopping]);
  const s = t().message;
  const why = m.stopNotice ?? (slow && m.agent ? s.stopSlow(agentName(m.agent)) : undefined);
  return (
    <span className="stopping" role="status">
      <i className="codicon codicon-loading codicon-modifier-spin" />
      <span>{[s.stopping, why].filter(Boolean).join(' ')}</span>
    </span>
  );
}

/** The time, every second. */
function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

function Elapsed({ since }: { since: number }) {
  const now = useNow();
  return <div className="elapsed">{formatDuration(now - since)}</div>;
}

function shortModel(model: string): string {
  return model.replace(/^claude-/, '');
}

export const RoundHeader = memo(function RoundHeader({ kind, agents }: { kind: MessageKind; agents: string } & Pick<ViewState, 'locale'>) {
  return (
    <div className="round-header">
      <span className="round-line" />
      <span className="round-label">
        <i className={cx('codicon', kind === 'debate' ? 'codicon-comment-discussion' : 'codicon-lightbulb')} />
        {t().message.kinds[kind === 'debate' ? 'debate' : 'brainstorm']} · {agents}
      </span>
      <span className="round-line" />
    </div>
  );
});
