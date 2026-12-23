import { mentionLabel } from '../../core/appearance';
import { usable } from '../../core/members';
import type { AgentView, Mode } from '../../core/types';
import { t, type Strings } from '../../i18n';
import { cx } from '../util';
import { post } from '../vscode';
import { AvatarFace } from './Looks';

const SUGGESTIONS: { key: keyof Strings['empty']['suggestions']; mode: Mode; icon: string }[] = [
  { icon: 'lightbulb', mode: 'brainstorm', key: 'architecture' },
  { icon: 'beaker', mode: 'auto', key: 'tests' },
  { icon: 'checklist', mode: 'auto', key: 'roadmap' },
  { icon: 'megaphone', mode: 'brainstorm', key: 'marketing' },
];

export function EmptyState({
  agents,
  checking,
  workspace,
  trusted,
  onPick,
}: {
  agents: AgentView[];
  /** The CLIs are still being looked for the first time. */
  checking?: boolean;
  workspace?: string;
  trusted: boolean;
  onPick: (text: string, mode: Mode) => void;
}) {
  const ready = agents.filter(usable);
  const s = t();
  const suggestion = (key: keyof Strings['empty']['suggestions']) =>
    key === 'tests' ? s.empty.suggestions.tests(ready[0] && mentionLabel(ready[0].id)) : s.empty.suggestions[key];
  return (
    <div className="empty">
      <div className="empty-avatars">
        {agents.map((a) => (
          <span key={a.id} className={cx('avatar', 'large', `agent-${a.id}`, !usable(a) && 'off')}>
            <AvatarFace agent={a.id} />
          </span>
        ))}
      </div>
      <h2>{checking && !ready.length ? s.empty.checking : s.empty.title(ready.length > 0)}</h2>
      <p className="empty-lead">
        {s.empty.lead}
        {workspace && (
          <>
            {' '}
            {s.empty.project} <b>{workspace}</b>.
          </>
        )}
      </p>

      <div className="team-cards">
        {agents.map((a) => (
          <div key={a.id} className={cx('team-card', `agent-${a.id}`, !usable(a) && 'off', a.excluded && 'excluded')}>
            <span className={cx('avatar', 'small')}>
              <AvatarFace agent={a.id} />
            </span>
            <div>
              <div className="team-card-name">
                {a.label} {a.version && <span className="muted">{a.version}</span>}
              </div>
              <div className="team-card-hint">
                {checking && !a.installed ? s.empty.checking : a.installed ? (a.enabled ? (a.excluded ? s.agents.notInChat : s.agents.taglines[a.id]) : s.agents.disabledInSettings) : a.id === 'gemini' ? s.agents.installAgy : s.agents.cliNotFound}
              </div>
            </div>
          </div>
        ))}
      </div>

      {!checking && ready.length === 0 && (
        <div className="empty-actions">
          <button className="primary-button" onClick={() => post({ type: 'command', command: 'addMember' })}>
            <i className="codicon codicon-person-add" /> {s.header.addMember}
          </button>
          <button className="link-button" onClick={() => post({ type: 'command', command: 'refresh' })}>
            {s.empty.recheck}
          </button>
        </div>
      )}

      {trusted && (
        <>
          <div className="suggestions">
            {SUGGESTIONS.map((sg) => (
              <button key={sg.key} className="suggestion" onClick={() => onPick(suggestion(sg.key), sg.mode)}>
                <i className={`codicon codicon-${sg.icon}`} />
                <span>{suggestion(sg.key)}</span>
                {sg.mode === 'brainstorm' && <span className="suggestion-tag">{s.empty.brainstormTag}</span>}
              </button>
            ))}
          </div>

          <div className="tips">
            <span>
              <kbd>Enter</kbd> {s.empty.tips.send}
            </span>
            <span>
              <kbd>Shift</kbd>+<kbd>Enter</kbd> {s.empty.tips.newline}
            </span>
            <span>
              <kbd>@</kbd> {s.empty.tips.mention}
            </span>
            <span>
              <kbd>Esc</kbd> {s.empty.tips.stop}
            </span>
          </div>
        </>
      )}
    </div>
  );
}
