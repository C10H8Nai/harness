import { useEffect, useState, type KeyboardEvent } from 'react';
import { agentName, initials, lookOf, nameProblem, NAME_MAX, type LookChange, type Looks } from '../../core/appearance';
import { AGENT_LABELS, type AgentId, type AgentView, type Prefs } from '../../core/types';
import { t } from '../../i18n';
import { AGENT_SHORT, cx } from '../util';
import { post } from '../vscode';

/** Colors the CEO can give an agent, after its own. */
const PALETTE = ['#c586c0', '#e5c07b', '#e06c75', '#56b6c2', '#8b8bff', '#9ccc65'];

/** An agent's face inside `.avatar`: the CEO's picture, or initials on the agent's color. */
export function AvatarFace({ agent }: { agent: AgentId }) {
  const { avatar } = lookOf(agent);
  return avatar ? <img className="avatar-img" src={avatar} alt="" draggable={false} /> : <>{initials(agent, AGENT_SHORT[agent])}</>;
}

/** The CEO's colors as CSS: every `.agent-<id>` element picks its color from `--agent`. */
export function LookStyles({ looks }: { looks?: Looks }) {
  const css = Object.entries(looks ?? {})
    .filter(([, look]) => look?.color)
    .map(([id, look]) => `.agent-${id}{--agent:${look!.color}}`)
    .join('');
  return css ? <style>{css}</style> : null;
}

/** Game-style character settings: one card per agent, changes apply at once. */
export function LooksDialog({ agents, prefs, onClose }: { agents: AgentView[]; prefs: Prefs; onClose: () => void }) {
  const s = t().looks;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="looks-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="looks" role="dialog" aria-label={s.title}>
        <div className="looks-head">
          <span className="looks-title">{s.title}</span>
          <button className="icon-button" title={s.close} onClick={onClose}>
            <i className="codicon codicon-close" />
          </button>
        </div>
        <p className="looks-hint">{s.hint}</p>
        <div className="looks-cards">
          {agents.map((a) => (
            <LookCard key={a.id} agent={a} pinned={prefs.models?.[a.id]} />
          ))}
        </div>
        <button className="looks-advanced" onClick={() => post({ type: 'command', command: 'settings' })}>
          {s.advanced} <i className="codicon codicon-link-external" />
        </button>
      </div>
    </div>
  );
}

function problemText(problem: ReturnType<typeof nameProblem>): string | undefined {
  const p = t().looks.problems;
  if (!problem) return undefined;
  if (problem.kind === 'chars') return p.chars;
  if (problem.kind === 'long') return p.long(NAME_MAX);
  if (problem.kind === 'reserved') return p.reserved;
  return p.taken(problem.by === 'all' ? '@all' : agentName(problem.by));
}

function LookCard({ agent, pinned }: { agent: AgentView; pinned?: string }) {
  const s = t().looks;
  const look = lookOf(agent.id);
  const [name, setName] = useState(look.name ?? '');
  // undefined: not adding a name right now
  const [alias, setAlias] = useState<string>();
  // The host's copy wins once it changes (a reset, or the other view).
  useEffect(() => setName(look.name ?? ''), [look.name]);

  const nameError = name.trim() ? problemText(nameProblem(agent.id, name.trim())) : undefined;
  const aliasError = alias?.trim() ? problemText(nameProblem(agent.id, alias.trim())) : undefined;
  // Only what changed: the host applies it to the latest look, so quick edits don't undo each other.
  const send = (change: LookChange) => post({ type: 'look', agent: agent.id, change });

  const saveName = () => {
    const next = name.trim();
    if (!nameError && next !== (look.name ?? '')) send({ name: next || null });
  };
  const addAlias = () => {
    const next = alias?.trim();
    if (next && !aliasError) send({ addAlias: next });
    setAlias(undefined);
  };
  const onEnter = (save: () => void) => (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      save();
    }
  };

  return (
    <div className={cx('look-card', `agent-${agent.id}`)}>
      <div className="look-avatar-wrap">
        <button className="avatar look-avatar" title={s.picture} onClick={() => post({ type: 'pickAvatar', agent: agent.id })}>
          <AvatarFace agent={agent.id} />
          <span className="look-avatar-hint">{s.picture}</span>
        </button>
        {look.avatar && (
          <button className="look-avatar-remove" title={s.removePicture} onClick={() => post({ type: 'resetLook', agent: agent.id, part: 'avatar' })}>
            <i className="codicon codicon-close" />
          </button>
        )}
      </div>

      <label className="look-label">{s.name}</label>
      <input
        className={cx('look-input', nameError && 'invalid')}
        value={name}
        placeholder={AGENT_LABELS[agent.id]}
        maxLength={NAME_MAX * 2}
        onChange={(e) => setName(e.target.value)}
        onBlur={saveName}
        onKeyDown={onEnter(saveName)}
      />
      {nameError && <div className="look-error">{nameError}</div>}

      <label className="look-label">{s.aliases}</label>
      <div className="look-chips">
        {(look.aliases ?? []).map((a) => (
          <span key={a} className="look-chip">
            {a}
            <button
              className="look-chip-remove"
              title={t().header.delete}
              onClick={() => send({ removeAlias: a })}
            >
              <i className="codicon codicon-close" />
            </button>
          </span>
        ))}
        {alias === undefined ? (
          <button className="look-chip add" title={s.addAlias} onClick={() => setAlias('')}>
            <i className="codicon codicon-add" />
          </button>
        ) : (
          <input
            className={cx('look-chip-input', aliasError && 'invalid')}
            autoFocus
            value={alias}
            placeholder={s.addAlias}
            maxLength={NAME_MAX * 2}
            onChange={(e) => setAlias(e.target.value)}
            onBlur={addAlias}
            onKeyDown={(e) => (e.key === 'Escape' ? (e.stopPropagation(), setAlias(undefined)) : onEnter(addAlias)(e))}
          />
        )}
      </div>
      {aliasError && <div className="look-error">{aliasError}</div>}

      <label className="look-label">{s.color}</label>
      <div className="look-swatches">
        {[undefined, ...PALETTE].map((c) => (
          <button
            key={c ?? 'default'}
            className={cx('look-swatch', (look.color ?? undefined) === c && 'selected')}
            style={{ background: c ?? `var(--c-${agent.id})` }}
            onClick={() => send({ color: c ?? null })}
          />
        ))}
      </div>

      <div className="look-foot">
        <span className="look-cli" title={[AGENT_LABELS[agent.id], agent.version].filter(Boolean).join(' ')}>
          {AGENT_LABELS[agent.id]} · {pinned ?? s.autoModel}
        </span>
        <button className="look-reset" onClick={() => post({ type: 'resetLook', agent: agent.id })}>
          {s.reset}
        </button>
      </div>
    </div>
  );
}
