import { useEffect, useRef, useState } from 'react';
import { pickMembers, toggleMember, usable } from '../../core/members';
import type { AgentView, Prefs } from '../../core/types';
import { t } from '../../i18n';
import { cx } from '../util';
import { AvatarFace } from './Looks';

/**
 * The toolbar's members menu: which agents this chat works with. `agents` already carry the chat's pick
 * (`excluded`); agents not installed or disabled in the settings show why and can't be picked here.
 */
export function MembersPicker({ agents, prefs, onPrefs }: { agents: AgentView[]; prefs: Prefs; onPrefs: (p: Prefs) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const s = t();
  const m = s.composer.members;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const working = agents.filter((a) => a.installed && a.enabled);
  const members = agents.filter(usable);
  const label = m.button(members.length, working.length);

  return (
    <div className={cx('picker', 'members', open && 'open')} ref={ref}>
      <button
        className="picker-button members-button"
        title={`${m.title}: ${members.map((a) => a.label).join(', ')}`}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="member-dots">
          {agents.map((a) => (
            <span key={a.id} className={cx('member-dot', `agent-${a.id}`, !usable(a) && 'off')} />
          ))}
        </span>
        {label}
        <i className="codicon codicon-chevron-down chevron" />
      </button>
      {open && (
        <div className="picker-menu members-menu" role="menu" aria-label={m.title}>
          <div className="members-head">
            <span className="picker-title">{m.title}</span>
            <span className="members-hint">{m.keepOne}</span>
          </div>
          {agents.map((a) => {
            const next = toggleMember(agents, prefs, a.id);
            const checked = usable(a);
            const reason = !a.installed ? s.agents.notInstalled : !a.enabled ? s.agents.disabledInSettings : undefined;
            return (
              <button
                key={a.id}
                role="menuitemcheckbox"
                aria-checked={checked}
                className={cx('picker-option', 'member-option', !checked && 'unchecked')}
                disabled={!next}
                title={!next && checked ? m.last : undefined}
                onClick={() => next && onPrefs(next)}
              >
                <span className={cx('member-check', checked && 'on')}>{checked && <i className="codicon codicon-check" />}</span>
                <span className={cx('avatar', 'small', `agent-${a.id}`)}>
                  <AvatarFace agent={a.id} />
                </span>
                <span>
                  <span className="picker-option-label">{a.label}</span>
                  <span className="picker-option-desc">{reason ?? (a.excluded ? m.left : s.agents.taglines[a.id])}</span>
                </span>
              </button>
            );
          })}
          <div className="members-foot">
            <span>{m.only}</span>
            {prefs.agents && (
              <button className="link-button" onClick={() => onPrefs(pickMembers(prefs, agents.map((a) => a.id), agents.map((a) => a.id)))}>
                {m.all}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
