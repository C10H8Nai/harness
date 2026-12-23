import { useEffect, useLayoutEffect, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { isBuiltIn } from '../../core/roster';
import type { AgentLimits, AgentView, Autonomy, CliAccessView } from '../../core/types';
import { t } from '../../i18n';
import type { ToWebview } from '../../protocol';
import { cx, menuLeft } from '../util';
import { post } from '../vscode';

/** From this many models the menu has a search box; a member's CLI may list dozens. */
const SEARCH_FROM = 9;
const PERMISSIONS: Autonomy[] = ['readonly', 'auto', 'full'];

/** Keeps a card's menu (`ref`, a child of the card) inside the view, whichever way the cards wrap. */
export function useMenuPlacement(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const menu = ref.current;
    const card = menu?.parentElement;
    if (!menu || !card) return;
    const place = () => {
      const box = card.getBoundingClientRect();
      // `left` counts from the menu's positioned ancestor, which need not be the card (a layout may place every
      // card's menu within the whole row).
      const origin = (menu.offsetParent ?? card).getBoundingClientRect().left;
      menu.style.left = `${menuLeft(box, menu.offsetWidth, document.documentElement.clientWidth, 4, origin)}px`;
      menu.style.right = 'auto';
      // The middle capsule's rule centres its menu with a shift; the place worked out here replaces it.
      menu.style.transform = 'none';
    };
    place();
    // The menu widens once its lists arrive (a member's agents): a menu lined up with the card's right edge moves along.
    const watch = new ResizeObserver(place);
    watch.observe(menu);
    return () => watch.disconnect();
  }, [ref]);
}

/** Neither quota window exists for this agent's plan (a member's own CLI): there is nothing to meter or re-read. */
export function noQuota(limits?: AgentLimits): boolean {
  return limits?.fiveHour === null && limits?.weekly === null;
}

interface ModelListProps {
  agent: AgentView;
  pinned?: string;
  onPick: (model: string | undefined) => void;
  /** The class of the scrolling list, for menus that style it their own way. */
  className?: string;
  onMouseMove?: (e: ReactMouseEvent<HTMLDivElement>) => void;
}

/**
 * The model menu's choices: Auto, then the models, filtered by a search box when there are many. A member the user
 * added may also take a name its CLI didn't list (OpenCode runs any `provider/model`); a built-in agent's CLI refuses one.
 */
export function ModelList({ agent, pinned, onPick, className = 'model-list', onMouseMove }: ModelListProps) {
  const [query, setQuery] = useState('');
  const a = t().agents;
  const free = !isBuiltIn(agent.id);
  const models = pinned && !agent.models.includes(pinned) ? [pinned, ...agent.models] : agent.models;
  const q = query.trim();
  const shown = q ? models.filter((m) => m.toLowerCase().includes(q.toLowerCase())) : models;
  const typed = free && q && !models.includes(q) ? q : undefined;
  const option = (model: string, label = model) => (
    <button key={model} className="picker-option" role="menuitemradio" aria-checked={pinned === model} onClick={() => onPick(model)}>
      <i className={cx('codicon', pinned === model ? 'codicon-check' : 'codicon-blank')} />
      <span className="picker-option-label mono">{label}</span>
    </button>
  );
  return (
    <>
      {(free || models.length >= SEARCH_FROM) && (
        <input
          className="model-search"
          type="text"
          autoFocus
          spellCheck={false}
          placeholder={free ? a.modelSearchFree : a.modelSearch}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            const pick = shown[0] ?? typed;
            // Enter that confirms an IME candidate is still typing, not a pick.
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && pick) onPick(pick);
          }}
        />
      )}
      <div className={className} onMouseMove={onMouseMove}>
        {!q && (
          <button className="picker-option" role="menuitemradio" aria-checked={!pinned} onClick={() => onPick(undefined)}>
            <i className={cx('codicon', pinned ? 'codicon-blank' : 'codicon-check')} />
            <span>
              <span className="picker-option-label">{a.modelAuto}</span>
              <span className="picker-option-desc">{a.modelAutoHint}</span>
            </span>
          </button>
        )}
        {shown.map((m) => option(m))}
        {typed && option(typed, a.modelUse(typed))}
        {q && !shown.length && !typed && <div className="picker-empty">{a.modelNone}</div>}
      </div>
    </>
  );
}

const VERDICT_ICONS = { passed: 'pass', failed: 'error', unverified: 'question', skipped: 'circle-slash' };

/** What the check found the member's CLI can be trusted with, and the button that checks it again (P01S32C02 D11). */
export function CliAccess({ agent, access: found }: { agent: AgentView; access: CliAccessView }) {
  const s = t();
  const d = s.descriptors;
  const why = found.stale ?? found.stop;
  return (
    <div className="cli-access">
      <div className="picker-title">{d.title}</div>
      {why && <div className="picker-empty error">{why}</div>}
      {found.access && PERMISSIONS.map((p) => {
        const step = found.access![p];
        return (
          <div key={p} className={cx('cli-access-row', step.verdict)}>
            <i className={`codicon codicon-${VERDICT_ICONS[step.verdict]}`} />
            <span>
              <span className="picker-option-label">{s.composer.autonomy[p].label}</span>
              <span className="picker-option-desc">{[d.verdict[step.verdict], step.verdict !== 'passed' && step.why].filter(Boolean).join(' · ')}</span>
            </span>
          </div>
        );
      })}
      {found.resumes === false && <div className="picker-empty">{d.anew}</div>}
      <div className="picker-empty">{d.nextTurn}</div>
      <div className="picker-empty">{d.ownRules}</div>
      {found.calls && (
        <button className="picker-option" role="menuitem" disabled={found.checking} onClick={() => post({ type: 'recheck', agent: agent.id })}>
          <i className={cx('codicon', found.checking ? 'codicon-loading codicon-modifier-spin' : 'codicon-shield')} />
          <span>
            <span className="picker-option-label">{found.checking ? d.checking(agent.label) : d.again}</span>
            <span className="picker-option-desc">{d.cost(agent.label, found.calls)}</span>
          </span>
        </button>
      )}
    </div>
  );
}

/**
 * Which agent of the member's CLI each Harness permission runs as. The CLI is asked for its agents when the menu
 * opens; a choice is saved to the member's settings entry at once.
 */
export function CliAgentMapping({ agent }: { agent: AgentView }) {
  const [list, setList] = useState<{ agents?: { id: string; description?: string }[]; error?: string }>();
  // Picks sent but not yet back in the settings ('' is the CLI default): the menu shows them meanwhile.
  const [pending, setPending] = useState<Partial<Record<Autonomy, string>>>({});
  useEffect(() => {
    const on = (e: MessageEvent<ToWebview>) => {
      const m = e.data;
      if (m?.type !== 'memberAgents' || m.agent !== agent.id) return;
      // A failed save keeps the list it had; the error shows under it and the menu goes back to what is saved.
      setList((had) => (m.agents ? { agents: m.agents } : { agents: had?.agents, error: m.error }));
      if (m.error) setPending({});
    };
    window.addEventListener('message', on);
    post({ type: 'memberAgents', agent: agent.id });
    return () => window.removeEventListener('message', on);
  }, [agent.id]);

  const saved = agent.cliAgents ?? {};
  useEffect(() => {
    setPending((p) => Object.fromEntries(Object.entries(p).filter(([k, v]) => (saved[k as Autonomy] ?? '') !== v)));
  }, [saved.readonly, saved.auto, saved.full]);

  const s = t();
  // Only a list the CLI gave says an agent is gone; without one (still asking, or the query failed) none is marked.
  const ids = list?.agents?.map((x) => x.id);
  const choose = (permission: Autonomy, id: string) => {
    setPending((p) => ({ ...p, [permission]: id }));
    post({ type: 'setMemberAgent', agent: agent.id, permission, cliAgent: id || undefined });
  };
  return (
    <div className="cli-agents">
      <div className="picker-title">{s.agents.cliAgentsTitle}</div>
      {PERMISSIONS.map((p) => {
        const value = pending[p] ?? saved[p] ?? '';
        // One set by hand or since removed from the CLI still shows, so the menu never claims the default.
        const options = value && !ids?.includes(value) ? [...(ids ?? []), value] : (ids ?? []);
        return (
          <label key={p} className="cli-agent-row">
            <span className="cli-agent-permission">{s.composer.autonomy[p].label}</span>
            <select value={value} disabled={!list} onChange={(e) => choose(p, e.target.value)}>
              <option value="">{s.agents.cliDefault}</option>
              {options.map((id) => (
                <option key={id} value={id} title={list?.agents?.find((x) => x.id === id)?.description}>
                  {!ids || ids.includes(id) ? id : s.agents.cliAgentGone(id)}
                </option>
              ))}
            </select>
          </label>
        );
      })}
      {!list && <div className="picker-empty">{s.agents.cliAgentsLoading}</div>}
      {list?.error && <div className="picker-empty error">{list.error}</div>}
    </div>
  );
}
