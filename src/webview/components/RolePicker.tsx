import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { usable } from '../../core/members';
import { pickedFor, pickRole, roleAccess } from '../../core/roles';
import { AGENT_LABELS, type AgentId, type AgentView, type Autonomy, type Prefs, type Role } from '../../core/types';
import { t } from '../../i18n';
import { cx, pickBlocked } from '../util';

/**
 * The agent picked for a mode's role, on the right of that mode in the mode menu (P01S08): "Auto" or one of this
 * chat's members. Picking changes the role only; the mode, the draft and the open menu stay. A pick that can't work
 * now keeps its name with a warning, so the CEO sees which role to pick again.
 */
export function RolePicker({ role, agents, prefs, discussion, onPrefs }: {
  role: Role; agents: AgentView[]; prefs: Prefs; /** What brainstorms work with. */ discussion: Autonomy; onPrefs: (p: Prefs, picked: Role) => void;
}) {
  const c = t().composer;
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const picked = pickedFor(prefs, role);
  const name = picked ? (agents.find((a) => a.id === picked)?.label ?? AGENT_LABELS[picked]) : c.roleAuto;
  const access = roleAccess(role, prefs.autonomy, discussion, agents.filter(usable).length);
  const blocked = picked ? pickBlocked(agents, picked, undefined, access) : undefined;
  // The chat's usable members; a pick that can't work stays listed so the check mark still shows it.
  const choices = agents.filter((a) => usable(a) || a.id === picked);
  const title = `${c.roleTitles[role]}: ${name}${blocked ? ` (${blocked})` : ''}`;

  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    const onDown = (e: MouseEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const choose = (agent?: AgentId) => {
    onPrefs(pickRole(prefs, role, agent), role);
    setOpen(false);
    chip.current?.focus();
  };

  // Keys inside the list stay here: Escape closes the list only, not the mode menu around it.
  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      setOpen(false);
      chip.current?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const items = [...e.currentTarget.querySelectorAll<HTMLElement>('.role-option')];
      const at = items.indexOf(e.target as HTMLElement);
      items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.stopPropagation();
    }
  };

  return (
    <div className="role-picker" ref={wrap}>
      <button
        ref={chip}
        className={cx('role-chip', blocked && 'blocked', open && 'open')}
        title={title}
        aria-label={title}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="role-key">{c.roles[role]}</span>
        {/* One cell for the pick, so the names line up across the menu's rows. */}
        <span className="role-value">
          {/* "Auto" gets a hollow dot, so its name starts where a picked agent's does. */}
          <i className={cx('role-dot', picked ? `agent-${picked}` : 'auto')} />
          <span className="role-name">{name}</span>
          {blocked && <i className="codicon codicon-warning" />}
          <i className="codicon codicon-chevron-down chevron" />
        </span>
      </button>
      {open && (
        <div className="role-list" role="listbox" aria-label={c.roleTitles[role]} ref={list} onKeyDown={onListKey}>
          <button role="option" aria-selected={!picked} className={cx('role-option', !picked && 'selected')} onClick={() => choose(undefined)}>
            <i className={cx('codicon', picked ? 'codicon-blank' : 'codicon-check')} />
            <span>
              {c.roleAuto}
              <span className="role-hint">{c.roleAutoHint}</span>
            </span>
          </button>
          {choices.map((a) => (
            <button
              key={a.id}
              role="option"
              aria-selected={a.id === picked}
              className={cx('role-option', a.id === picked && 'selected')}
              onClick={() => choose(a.id)}
            >
              <i className={cx('codicon', a.id === picked ? 'codicon-check' : 'codicon-blank')} />
              <i className={cx('role-dot', `agent-${a.id}`)} />
              <span title={pickBlocked(agents, a.id, undefined, access)}>
                {a.label}
                {pickBlocked(agents, a.id, undefined, access) && <i className="codicon codicon-warning" />}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
