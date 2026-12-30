import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import { exhaustedUntil } from '../../core/quota';
import { chatName, type AgentId, type AgentLimits, type AgentView, type ChatMessage, type ContextUsage, type Effort, type LimitWindow, type Prefs, type Subagent, type TelegramView, type ViewState } from '../../core/types';
import { formatReset, t } from '../../i18n';
import { contextText, cx, latestSubagents, limitLevel, limitsTooltip, liveWindow, relativeTime } from '../util';
import { post } from '../vscode';
import { ChatNumber } from './ChatNumber';
import { HistoryMenu } from './HistoryMenu';
import { geminiCard } from '../geminiCard';
import { EffortSlider } from './EffortSlider';
import { AvatarFace, LooksDialog } from './Looks';
import { CliAccess, CliAgentMapping, ModelList, noQuota, useMenuPlacement } from './MemberMenu';
import { SubagentPanel } from './SubagentPanel';

interface Props {
  state: ViewState;
  prefs: Prefs;
  onPrefs: (p: Prefs) => void;
  /** Stops these runs and nothing else (P01S25). None in a chat that can only be read here. */
  onStop?: (runs: ChatMessage[]) => void;
}

/** Gemini 的可選等級取自 CLI 回報的各個模型名稱。 */
const EFFORTS: Partial<Record<AgentId, Effort[]>> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max'],
};

/** The efforts to offer for an agent: its list, narrowed to what the pinned model takes when the CLI has said so. */
function effortChoices(agent: AgentView, model?: string): Effort[] | undefined {
  const all = EFFORTS[agent.id];
  const taken = model ? agent.efforts?.[model] : undefined;
  if (!all || !taken) return all;
  const fit = all.filter((e) => taken.includes(e));
  return fit.length ? fit : undefined;
}

/** The pinned effort, when the pinned model takes it. */
function pinnedEffort(agent: AgentView, prefs: Prefs): Effort | undefined {
  const effort = prefs.efforts?.[agent.id];
  return effort && effortChoices(agent, prefs.models?.[agent.id])?.includes(effort) ? effort : undefined;
}

/** Pins a model. An effort that the new model does not take is unpinned with it. */
function withModel(prefs: Prefs, agent: AgentView, model: string | undefined): Prefs {
  const effort = prefs.efforts?.[agent.id];
  const keeps = !effort || effortChoices(agent, model)?.includes(effort);
  return { ...prefs, models: { ...prefs.models, [agent.id]: model }, efforts: keeps ? prefs.efforts : { ...prefs.efforts, [agent.id]: undefined } };
}

export function Header({ state, prefs, onPrefs, onStop }: Props) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [looksOpen, setLooksOpen] = useState(false);
  const closeLooks = useCallback(() => setLooksOpen(false), []);
  // One capsule's panel at a time, its menu or its sub-agents (P01S30): opening another closes it.
  const [panel, setPanel] = useState<AgentId>();
  const [subPanel, setSubPanel] = useState<AgentId>();
  const { conversation } = state;
  const s = t();

  return (
    <header className="header">
      <div className="bar-inner">
      <div className="header-row">
        <button className="title-button" onClick={() => {
          if (!historyOpen) post({ type: 'syncHistory' });
          setHistoryOpen((v) => !v);
        }} title={s.header.history}>
          <ChatNumber number={state.number} />
          <span className="title-text">{chatName(conversation, s.newChat)}</span>
          <i className={cx('codicon', historyOpen ? 'codicon-chevron-up' : 'codicon-chevron-down')} />
        </button>
        <div className="spacer" />
        <TelegramButton view={state.telegram} />
        <button className="icon-button" title={s.newChat} onClick={() => post({ type: 'newChat' })}>
          <i className="codicon codicon-add" />
        </button>
        <button className="icon-button" title={s.header.settings} onClick={() => setLooksOpen(true)}>
          <i className="codicon codicon-settings-gear" />
        </button>
      </div>

      <div className="team-strip">
        {state.agents.map((a) => {
          const card = a.id === 'gemini' ? geminiCard(a.models, prefs) : undefined;
          const runs = conversation.messages.filter((m) => m.agent === a.id && m.status === 'streaming' && !m.stopping);
          return (
            <AgentPill
              key={a.id}
              agent={card ? { ...a, models: card.families } : a}
              pinned={card ? card.family : prefs.models?.[a.id]}
              effort={card ? card.effort : pinnedEffort(a, prefs)}
              levels={card ? card.levels : effortChoices(a, prefs.models?.[a.id])}
              context={conversation.sessions[a.id]?.context}
              onPin={(model) => onPrefs(card ? card.chooseFamily(model) : withModel(prefs, a, model))}
              onEffort={(effort) => onPrefs(card ? card.chooseEffort(effort) : { ...prefs, efforts: { ...prefs.efforts, [a.id]: effort } })}
              open={panel === a.id}
              onOpen={(open) => {
                setPanel((v) => (open ? a.id : v === a.id ? undefined : v));
                if (open) setSubPanel(undefined);
              }}
              subagents={latestSubagents(conversation.messages, a.id)}
              subagentsOpen={subPanel === a.id}
              onSubagents={(open) => {
                setSubPanel((v) => (open ? a.id : v === a.id ? undefined : v));
                if (open) setPanel(undefined);
              }}
              onLooks={() => setLooksOpen(true)}
              onStop={onStop && runs.length ? () => onStop(runs) : undefined}
            />
          );
        })}
      </div>

      {looksOpen && <LooksDialog agents={state.agents} prefs={prefs} onClose={closeLooks} />}

      {historyOpen && (
        <HistoryMenu
          state={state}
          status={h => h.unsaved ? s.save.failed : h.running ? s.host.tabStatus.running : relativeTime(h.updatedAt)}
          onClose={() => setHistoryOpen(false)}
        />
      )}
      </div>
    </header>
  );
}

/** How much of its context the agent's session in this chat has taken (P01S12). */
function ContextLine({ context }: { context?: ContextUsage }) {
  return (
    <div className="agent-menu-context">
      <span>{t().agents.context}</span>
      <span className="mono">{contextText(context)}</span>
    </div>
  );
}

function TelegramButton({ view }: { view: TelegramView }) {
  const s = t().telegram;
  const bot = view.bot ?? '';
  const title =
    view.state === 'on' ? s.viewOn(bot) : view.state === 'pairing' ? s.viewPairing(bot) : view.state === 'elsewhere' ? s.viewElsewhere(bot, view.window ?? '') : s.viewOff;
  return (
    <button className={cx('icon-button', 'telegram', view.state)} title={title} onClick={() => post({ type: 'command', command: 'telegram' })}>
      <i className="codicon codicon-device-mobile" />
    </button>
  );
}

interface PinProps {
  agent: AgentView;
  pinned?: string;
  effort?: Effort;
  levels?: Effort[];
  /** This chat's session of the agent, after its latest run. */
  context?: ContextUsage;
  onPin: (model: string | undefined) => void;
  onEffort: (effort: Effort | undefined) => void;
  /** Opens the team look dialog, the same one as the header's gear. */
  onLooks: () => void;
}

function AgentPill({ agent, pinned, effort, levels, context, open, onOpen, onPin, onEffort, onLooks, onStop, subagents, subagentsOpen, onSubagents }: PinProps & {
  open: boolean;
  onOpen: (open: boolean) => void;
  onStop?: () => void;
  /** The member's latest batch of sub-agents in this chat (P01S30), shown from a button of its own. */
  subagents?: Subagent[];
  subagentsOpen: boolean;
  onSubagents: (open: boolean) => void;
}) {
  const off = !agent.installed || !agent.enabled;
  const a = t().agents;
  // Left out of this chat: the capsule says so, its model and quota menu still work.
  const left = !off && agent.excluded;
  const status = !agent.installed ? a.notInstalled : !agent.enabled ? a.disabled : agent.busy ? a.working : left ? a.notInChat : a.ready;
  const until = exhaustedUntil(agent.limits);
  const background = agent.background ? t().message.backgroundRunning(agent.background) : '';
  const subRunning = subagents?.filter((x) => x.status === 'running').length ?? 0;
  const subLabel = subagents ? (subRunning ? t().subagents.running(subRunning) : t().subagents.last(subagents.length)) : '';
  const closeSubagents = useCallback(() => onSubagents(false), [onSubagents]);
  const tooltip = [
    `${agent.label}${agent.version ? ` ${agent.version}` : ''} — ${status}`,
    background,
    !agent.installed && agent.error ? agent.error : '',
    until ? `${a.outOfQuota} (${formatReset(until)}): ${agent.limits?.exhausted?.message}` : '',
    agent.installed ? limitsTooltip(agent.limits) : '',
    pinned ? a.pinned(pinned) : '',
    effort ? a.pinnedEffort(effort) : '',
    off ? '' : a.clickForMenu,
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <div className={cx('agent-card', `agent-${agent.id}`, off && 'off', left && 'excluded', agent.busy && 'busy', !!until && 'out', open && 'open')}>
      <div className="agent-card-row">
        <button
          type="button"
          className="agent-card-face"
          title={open ? undefined : tooltip}
          // The name may be folded away when narrow: the button still says whose it is.
          aria-label={`${agent.label} — ${status}`}
          aria-haspopup={off ? undefined : 'menu'}
          aria-expanded={off ? undefined : open}
          onClick={() => (off ? post({ type: 'command', command: agent.installed ? 'settings' : 'refresh' }) : onOpen(!open))}
        >
          <span className="avatar small">
            <AvatarFace agent={agent.id} />
          </span>
          <span className="agent-card-name">{agent.label}</span>
          {off || (left && !agent.busy) ? (
            <span className="agent-card-status">{status}</span>
          ) : (
            <QuotaRing limits={agent.limits} out={!!until} />
          )}
          {/* Its runs' background tasks still going in this chat (P01S14): the count stays on the capsule, the tooltip says what it is. */}
          {!off && agent.background ? (
            <span className="bg-count">
              <i className="codicon codicon-server-process" />
              {agent.background}
            </span>
          ) : null}
        </button>
        {subagents && (
          <button
            type="button"
            className={cx('agent-subagents', subRunning ? 'running' : 'done')}
            title={subagentsOpen ? undefined : subLabel}
            aria-label={subLabel}
            aria-haspopup="dialog"
            aria-expanded={subagentsOpen}
            onClick={() => onSubagents(!subagentsOpen)}
          >
            <i className="codicon codicon-type-hierarchy-sub" />
            {subRunning || subagents.length}
          </button>
        )}
      </div>
      {subagentsOpen && subagents && <SubagentPanel list={subagents} onClose={closeSubagents} />}
      {open && <AgentMenu agent={agent} pinned={pinned} effort={effort} levels={levels} context={context} until={until} onPin={onPin} onEffort={onEffort} onLooks={onLooks} onStop={onStop} onClose={() => onOpen(false)} />}
    </div>
  );
}

/** The agent card's menu: pin a model and an effort, re-read the quota, put an agent marked as out of quota back to work. */
function AgentMenu({ agent, pinned, effort, levels, context, until, onPin, onEffort, onLooks, onStop, onClose }: PinProps & { until?: number; onStop?: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useMenuPlacement(ref);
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

  const a = t().agents;
  // The menu stays open after a pick, so a model and an effort can be set in one go.
  const choose = (model: string | undefined) => onPin(model);
  return (
    <div className="picker-menu agent-menu" ref={ref} role="menu">
      <div className="picker-title">{a.modelMenu}</div>
      {/* Only the models scroll: the search box, the effort and the actions below stay in view however long the list is. */}
      <ModelList agent={agent} pinned={pinned} onPick={choose} className="agent-menu-models" onMouseMove={revealOption} />
      {!!levels?.length && (
        <>
          <div className="picker-separator" />
          <EffortSlider levels={levels} value={effort} onChange={onEffort} />
        </>
      )}
      {!noQuota(agent.limits) && (
        <>
          <div className="picker-separator" />
          <QuotaDetail limits={agent.limits} />
        </>
      )}
      <div className="picker-separator" />
      <ContextLine context={context} />
      <div className="picker-separator" />
      {agent.autoPick !== undefined && (
        <>
          <button
            className="picker-option"
            role="menuitemcheckbox"
            aria-checked={agent.autoPick}
            onClick={() => post({ type: 'setAutoPick', agent: agent.id, on: !agent.autoPick })}
          >
            <i className={cx('codicon', agent.autoPick ? 'codicon-check' : 'codicon-blank')} />
            <span>
              <span className="picker-option-label">{a.autoPick}</span>
              <span className="picker-option-desc">{a.autoPickHint}</span>
            </span>
          </button>
          <div className="picker-separator" />
        </>
      )}
      {agent.cliAgents && (
        <>
          <CliAgentMapping agent={agent} />
          <div className="picker-separator" />
        </>
      )}
      {agent.cliAccess && (
        <>
          <CliAccess agent={agent} access={agent.cliAccess} />
          <div className="picker-separator" />
        </>
      )}
      {until && (
        <button className="picker-option" role="menuitem" onClick={() => (post({ type: 'resetQuota', agent: agent.id }), onClose())}>
          <i className="codicon codicon-play" />
          <span>
            <span className="picker-option-label">{a.backToWork}</span>
            <span className="picker-option-desc">{a.backToWorkHint(formatReset(until))}</span>
          </span>
        </button>
      )}
      {!noQuota(agent.limits) && (
        <button className="picker-option" role="menuitem" onClick={() => (post({ type: 'command', command: 'limits' }), onClose())}>
          <i className="codicon codicon-refresh" />
          <span className="picker-option-label">{a.refreshLimits}</span>
        </button>
      )}
      <button className="picker-option" role="menuitem" onClick={() => (onLooks(), onClose())}>
        <i className="codicon codicon-symbol-color" />
        <span className="picker-option-label">{`${t().looks.title}…`}</span>
      </button>
      {/* Stopping a member ends its work: the menu's last item, set apart, never on the capsule where a click to look lands. */}
      {onStop && (
        <>
          <div className="picker-separator" />
          <button className="picker-option agent-menu-stop" role="menuitem" onClick={() => (onClose(), onStop())}>
            <i className="codicon codicon-debug-stop" />
            <span className="picker-option-label">{t().message.stopMember(agent.label)}</span>
          </button>
        </>
      )}
    </div>
  );
}

/**
 * The mouse reached an option that the list cuts off: scroll just enough to show all of it.
 * Only a real move counts (the browser also reports one with no movement after a scroll), so wheel scrolling is never pushed back.
 */
function revealOption(e: ReactMouseEvent<HTMLDivElement>) {
  if (!e.movementX && !e.movementY) return;
  const option = (e.target as HTMLElement).closest('.picker-option');
  if (!option) return;
  const list = e.currentTarget.getBoundingClientRect();
  const box = option.getBoundingClientRect();
  const by = box.bottom > list.bottom ? box.bottom - list.bottom : box.top < list.top ? box.top - list.top : 0;
  if (by) e.currentTarget.scrollBy({ top: by });
}

/** The share left of a quota window, 0–100; undefined without data (or for a window the plan doesn't have). */
function leftOf(w?: LimitWindow | null): number | undefined {
  const live = liveWindow(w);
  return live ? Math.round(100 - Math.min(100, Math.max(0, live.usedPercent))) : undefined;
}

/** The capsule's quota at a glance: of the 5h and weekly windows, the one with less left, battery-style like the meters. */
function QuotaRing({ limits, out }: { limits?: AgentLimits; out: boolean }) {
  const windows = [limits?.fiveHour, limits?.weekly];
  const lefts = windows.map(leftOf).filter((n): n is number => n !== undefined);
  const left = lefts.length ? Math.min(...lefts) : undefined;
  // A plan with neither window has no limit to show; otherwise no data yet.
  const unlimited = left === undefined && windows.every((w) => w === null);
  const level = out ? 'high' : left !== undefined ? limitLevel(100 - left) : undefined;
  return (
    <span className={cx('quota-ring', level)} style={{ '--left': `${left ?? (unlimited ? 100 : 0)}%` } as CSSProperties}>
      <span className="quota-ring-dial" />
      <span className="quota-ring-value">{left !== undefined ? `${left}%` : unlimited ? '∞' : '—'}</span>
    </span>
  );
}

/** Both quota windows with their reset times: what the capsule's ring sums up. */
function QuotaDetail({ limits }: { limits?: AgentLimits }) {
  const s = t().limits;
  const reset = (w?: LimitWindow | null) => (w && liveWindow(w) === w ? formatReset(w.resetsAt) : '');
  return (
    <div className="agent-menu-limits">
      <Meter label={s.meterFiveHours} w={limits?.fiveHour} />
      <span className="meter-reset">{reset(limits?.fiveHour)}</span>
      <Meter label={s.meterWeek} w={limits?.weekly} />
      <span className="meter-reset">{reset(limits?.weekly)}</span>
    </div>
  );
}

/** Remaining share of one quota window, battery-style. `null`: the plan has no such window. */
function Meter({ label, w }: { label: string; w?: LimitWindow | null }) {
  const left = leftOf(w);
  const level = left !== undefined ? limitLevel(100 - left) : undefined;
  const s = t().limits;
  return (
    <span className="meter">
      <span className="meter-label">{label}</span>
      <span className="meter-track">
        {w === null ? (
          <span className="meter-fill none" />
        ) : (
          left !== undefined && <span className={cx('meter-fill', level)} style={{ width: `${left}%` }} />
        )}
      </span>
      <span className={cx('meter-value', level)} title={w === null ? s.meterNone : left !== undefined ? s.meterLeft(left) : s.meterNoData}>
        {w === null ? '∞' : left !== undefined ? `${left}%` : '—'}
      </span>
    </span>
  );
}
