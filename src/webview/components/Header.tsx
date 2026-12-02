import { useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import { exhaustedUntil } from '../../core/quota';
import type { AgentId, AgentView, Effort, LimitWindow, Prefs, TelegramView, ViewState } from '../../core/types';
import { formatReset, t } from '../../i18n';
import { AGENT_SHORT, cx, limitLevel, limitsTooltip, liveWindow, relativeTime } from '../util';
import { post } from '../vscode';

interface Props {
  state: ViewState;
  prefs: Prefs;
  onPrefs: (p: Prefs) => void;
}

/** Efforts to pin from the agent card. Antigravity model slugs carry the effort ("gemini-4-argon-high"), so Gemini has no list. */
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

export function Header({ state, prefs, onPrefs }: Props) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const { conversation, history } = state;
  const hasMessages = conversation.messages.length > 0;
  const s = t();

  return (
    <header className="header">
      <div className="bar-inner">
      <div className="header-row">
        <button className="title-button" onClick={() => setHistoryOpen((v) => !v)} title={s.header.history}>
          <span className="title-text">{hasMessages ? conversation.title : s.newChat}</span>
          <i className={cx('codicon', historyOpen ? 'codicon-chevron-up' : 'codicon-chevron-down')} />
        </button>
        <div className="spacer" />
        <TelegramButton view={state.telegram} />
        <button className="icon-button" title={s.newChat} onClick={() => post({ type: 'newChat' })}>
          <i className="codicon codicon-add" />
        </button>
        <button className="icon-button" title={s.header.settings} onClick={() => post({ type: 'command', command: 'settings' })}>
          <i className="codicon codicon-settings-gear" />
        </button>
      </div>

      <div className="team-strip">
        {state.agents.map((a) => (
          <AgentPill
            key={a.id}
            agent={a}
            pinned={prefs.models?.[a.id]}
            effort={pinnedEffort(a, prefs)}
            onPin={(model) => onPrefs(withModel(prefs, a, model))}
            onEffort={(effort) => onPrefs({ ...prefs, efforts: { ...prefs.efforts, [a.id]: effort } })}
          />
        ))}
      </div>

      {historyOpen && (
        <HistoryMenu
          items={history}
          currentId={conversation.id}
          onClose={() => setHistoryOpen(false)}
        />
      )}
      </div>
    </header>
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
  onPin: (model: string | undefined) => void;
  onEffort: (effort: Effort | undefined) => void;
}

function AgentPill({ agent, pinned, effort, onPin, onEffort }: PinProps) {
  const [open, setOpen] = useState(false);
  const off = !agent.installed || !agent.enabled;
  const { agents: a, limits } = t();
  const status = !agent.installed ? a.notInstalled : !agent.enabled ? a.disabled : agent.busy ? a.working : a.ready;
  const until = exhaustedUntil(agent.limits);
  const tooltip = [
    `${agent.label}${agent.version ? ` ${agent.version}` : ''} — ${status}`,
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
    <div className={cx('agent-card', `agent-${agent.id}`, off && 'off', agent.busy && 'busy', !!until && 'out', open && 'open')}>
      <div
        className="agent-card-face"
        title={open ? undefined : tooltip}
        onClick={() => (off ? post({ type: 'command', command: agent.installed ? 'settings' : 'refresh' }) : setOpen((v) => !v))}
      >
        <div className="agent-card-top">
          <span className="avatar small">{AGENT_SHORT[agent.id]}</span>
          <span className="agent-card-name">{agent.label}</span>
          {(pinned || effort) && <span className="agent-card-pick">{[pinned, effort].filter(Boolean).join(' · ')}</span>}
          {(pinned || effort) && <i className="codicon codicon-pinned agent-card-pin" />}
        </div>
        {off ? (
          <div className="agent-card-status">{status}</div>
        ) : until ? (
          <div className="agent-card-status quota">
            <i className="codicon codicon-error" /> {a.outOfQuota}
          </div>
        ) : (
          <div className="meters">
            <Meter label={limits.meterFiveHours} w={agent.limits?.fiveHour} />
            <Meter label={limits.meterWeek} w={agent.limits?.weekly} />
          </div>
        )}
      </div>
      {open && <AgentMenu agent={agent} pinned={pinned} effort={effort} until={until} onPin={onPin} onEffort={onEffort} onClose={() => setOpen(false)} />}
    </div>
  );
}

/** The agent card's menu: pin a model and an effort, re-read the quota, put an agent marked as out of quota back to work. */
function AgentMenu({ agent, pinned, effort, until, onPin, onEffort, onClose }: PinProps & { until?: number; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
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
  const efforts = effortChoices(agent, pinned);
  const models = pinned && !agent.models.includes(pinned) ? [pinned, ...agent.models] : agent.models;
  return (
    <div className="picker-menu agent-menu" ref={ref} role="menu">
      <div className="picker-title">{a.modelMenu}</div>
      {/* Only the models scroll: the effort and the actions below stay in view however long the list is. */}
      <div className="agent-menu-models" onMouseMove={revealOption}>
        <button className="picker-option" role="menuitemradio" aria-checked={!pinned} onClick={() => choose(undefined)}>
          <i className={cx('codicon', pinned ? 'codicon-blank' : 'codicon-check')} />
          <span>
            <span className="picker-option-label">{a.modelAuto}</span>
            <span className="picker-option-desc">{a.modelAutoHint}</span>
          </span>
        </button>
        {models.map((m) => (
          <button key={m} className="picker-option" role="menuitemradio" aria-checked={pinned === m} onClick={() => choose(m)}>
            <i className={cx('codicon', pinned === m ? 'codicon-check' : 'codicon-blank')} />
            <span className="picker-option-label mono">{m}</span>
          </button>
        ))}
      </div>
      {efforts && (
        <>
          <div className="picker-separator" />
          <EffortSlider levels={efforts} value={effort} onChange={onEffort} />
        </>
      )}
      <div className="picker-separator" />
      {until && (
        <button className="picker-option" role="menuitem" onClick={() => (post({ type: 'resetQuota', agent: agent.id }), onClose())}>
          <i className="codicon codicon-play" />
          <span>
            <span className="picker-option-label">{a.backToWork}</span>
            <span className="picker-option-desc">{a.backToWorkHint(formatReset(until))}</span>
          </span>
        </button>
      )}
      <button className="picker-option" role="menuitem" onClick={() => (post({ type: 'command', command: 'limits' }), onClose())}>
        <i className="codicon codicon-refresh" />
        <span className="picker-option-label">{a.refreshLimits}</span>
      </button>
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

/** The effort as a slider, the way the CLIs' own interfaces show it. The first stop is Auto, then the levels in order. */
function EffortSlider({ levels, value, onChange }: { levels: Effort[]; value?: Effort; onChange: (effort: Effort | undefined) => void }) {
  const a = t().agents;
  const at = value ? levels.indexOf(value) + 1 : 0;
  // The thumb's centre runs from 8px to 8px before the end: the filled part of the track stops under it.
  const fill = { '--fill': `calc(8px + (100% - 16px) * ${at / levels.length})` } as CSSProperties;
  return (
    <>
      <div className="effort-head">
        <span>{a.effortMenu}</span>
        <span className={cx('effort-value', !at && 'auto')}>{at ? value : a.modelAuto}</span>
      </div>
      <div className="effort-slider" style={fill} title={at ? value : a.modelAutoHint}>
        <input
          type="range"
          min={0}
          max={levels.length}
          step={1}
          value={at}
          aria-label={a.effortMenu}
          aria-valuetext={at ? value : a.modelAuto}
          onChange={(e) => onChange(levels[Number(e.target.value) - 1])}
        />
        <div className="effort-dots">
          {Array.from({ length: levels.length + 1 }, (_, i) => (
            <span key={i} className={cx(i === at && 'at')} />
          ))}
        </div>
      </div>
    </>
  );
}

/** Remaining share of one quota window, battery-style. `null`: the plan has no such window. */
function Meter({ label, w }: { label: string; w?: LimitWindow | null }) {
  const live = liveWindow(w);
  const left = live ? Math.round(100 - Math.min(100, Math.max(0, live.usedPercent))) : undefined;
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

function HistoryMenu({ items, currentId, onClose }: { items: ViewState['history']; currentId: string; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !(e.target as HTMLElement).closest('.title-button')) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const s = t();
  return (
    <div className="history-menu" ref={ref}>
      <button
        className="history-item new"
        onClick={() => {
          post({ type: 'newChat' });
          onClose();
        }}
      >
        <i className="codicon codicon-add" /> {s.newChat}
      </button>
      {items.length === 0 && <div className="history-empty">{s.header.historyEmpty}</div>}
      {items.map((h) => (
        <div key={h.id} className={cx('history-item', h.id === currentId && 'current')}>
          <button
            className="history-open"
            onClick={() => {
              post({ type: 'openChat', id: h.id });
              onClose();
            }}
          >
            <span className="history-title">{h.title}</span>
            <span className="history-time">{relativeTime(h.updatedAt)}</span>
          </button>
          <button className="icon-button subtle" title={s.header.delete} onClick={() => post({ type: 'deleteChat', id: h.id })}>
            <i className="codicon codicon-trash" />
          </button>
        </div>
      ))}
    </div>
  );
}
