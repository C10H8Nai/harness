import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent } from 'react';
import { parseNativeCommand, type AgentId, type AgentSession, type AgentView, type Autonomy, type Mode, type NativeCommand, type Prefs, type Profile } from '../../core/types';
import { t } from '../../i18n';
import { AGENT_SHORT, cx } from '../util';
import { loadUiState, post, saveUiState } from '../vscode';

export interface ComposerHandle {
  fill(text: string, mode?: Mode): void;
}

/** Each member's commands as the host last read them; `error` when its CLI couldn't list them. */
export type CommandLists = Partial<Record<AgentId, { list?: NativeCommand[]; error?: string }>>;

interface Props {
  prefs: Prefs;
  onPrefs: (p: Prefs) => void;
  agents: AgentView[];
  running: boolean;
  queue: string[];
  commands: CommandLists;
  sessions: Partial<Record<AgentId, AgentSession>>;
  /** The open chat: a command runs only in the chat it was typed in. */
  chat: string;
}

/** Commands shown at once; typing narrows the rest down. */
const MENU_SIZE = 40;

interface MentionOption {
  id: string;
  label: string;
  hint: string;
  disabled?: boolean;
}

const MODES: { id: Mode; icon: string }[] = [
  { id: 'auto', icon: 'sparkle' },
  { id: 'team', icon: 'organization' },
  { id: 'brainstorm', icon: 'lightbulb' },
];
const PROFILES: Profile[] = ['eco', 'balanced', 'max'];
const AUTONOMY: Autonomy[] = ['readonly', 'auto', 'full'];

export const Composer = forwardRef<ComposerHandle, Props>(function Composer({ prefs, onPrefs, agents, running, queue, commands, sessions, chat }, ref) {
  const [text, setText] = useState(() => (loadUiState<{ draft: string }>().draft as string) ?? '');
  const [mention, setMention] = useState<{ query: string; start: number } | null>(null);
  const [slash, setSlash] = useState<{ agent: AgentId; query: string; start: number } | null>(null);
  const [note, setNote] = useState('');
  const [active, setActive] = useState(0);
  const area = useRef<HTMLTextAreaElement>(null);

  useImperativeHandle(ref, () => ({
    fill(value, mode) {
      setText(value);
      if (mode && mode !== prefs.mode) onPrefs({ ...prefs, mode });
      requestAnimationFrame(() => {
        area.current?.focus();
        area.current?.setSelectionRange(value.length, value.length);
      });
    },
  }));

  useEffect(() => saveUiState({ draft: text }), [text]);

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  useEffect(() => {
    const focus = () => area.current?.focus();
    window.addEventListener('focus', focus);
    focus();
    return () => window.removeEventListener('focus', focus);
  }, []);

  const s = t();
  const c = s.composer;
  const options: MentionOption[] = [
    ...agents.map((a) => ({
      id: a.id,
      label: a.label,
      hint: a.installed && a.enabled ? s.agents.taglines[a.id] : a.installed ? s.agents.disabled : s.agents.notInstalled,
      disabled: !a.installed || !a.enabled,
    })),
    { id: 'all', label: c.mentionAll, hint: c.mentionAllHint },
  ].filter((o) => !mention || o.id.startsWith(mention.query.toLowerCase()) || o.label.toLowerCase().startsWith(mention.query.toLowerCase()));

  const updateMention = (value: string, caret: number) => {
    const m = /(?:^|\s)@([\p{L}\p{N}_-]*)$/u.exec(value.slice(0, caret));
    if (m) {
      setMention({ query: m[1], start: caret - m[1].length - 1 });
      setActive(0);
    } else {
      setMention(null);
    }
    updateSlash(value, caret);
  };

  /** The member a message is addressed to, by id or name, when its CLI lists commands. */
  const commandMember = (name: string): AgentView | undefined =>
    agents.find((a) => a.commands && (a.id === name.toLowerCase() || a.label.toLowerCase() === name.toLowerCase()));

  // `@member /query` at the start, up to the caret: the member's commands. The list is re-read each time it opens.
  const updateSlash = (value: string, caret: number) => {
    const m = /^@([\p{L}\p{N}_-]+)\s+\/([\w.:-]*)$/u.exec(value.slice(0, caret));
    const member = m && commandMember(m[1]);
    if (!m || !member) return setSlash(null);
    if (slash?.agent !== member.id) post({ type: 'listCommands', agent: member.id });
    setSlash({ agent: member.id, query: m[2], start: caret - m[2].length - 1 });
    setActive(0);
  };
  const slashList = slash ? commands[slash.agent] : undefined;
  const slashOptions = (() => {
    if (!slash || !slashList?.list) return [];
    const q = slash.query.toLowerCase();
    const hits = slashList.list.filter((o) => o.name.toLowerCase().includes(q));
    // Names that start with what was typed come first.
    return [...hits.filter((o) => o.name.toLowerCase().startsWith(q)), ...hits.filter((o) => !o.name.toLowerCase().startsWith(q))].slice(0, MENU_SIZE);
  })();
  const slashLabel = slash ? (agents.find((a) => a.id === slash.agent)?.label ?? slash.agent) : '';
  const blockedReason = (o: NativeCommand, label: string) =>
    o.kind === 'builtin' ? s.commands.builtin(label, o.name) : o.kind === 'reset' ? s.commands.reset(o.name) : undefined;

  const insertCommand = (o: NativeCommand) => {
    if (!slash || blockedReason(o, slashLabel)) return;
    const caret = area.current?.selectionStart ?? text.length;
    const next = `${text.slice(0, slash.start)}/${o.name} ${text.slice(caret)}`;
    setText(next);
    setSlash(null);
    const pos = slash.start + o.name.length + 2;
    requestAnimationFrame(() => area.current?.setSelectionRange(pos, pos));
  };

  /** Why `@member /name` can't be sent now; undefined when it can. Nothing unlisted goes out as a prompt. */
  const commandProblem = (member: AgentView, name: string, args: string): string | undefined => {
    const cm = s.commands;
    const listed = commands[member.id];
    if (!listed || (!listed.list && !listed.error)) {
      post({ type: 'listCommands', agent: member.id });
      return cm.loading(member.label);
    }
    if (listed.error) return cm.failed(member.label, listed.error);
    if (!name) return cm.pick(member.label);
    const command = listed.list!.find((o) => o.name === name);
    if (!command) return cm.unknown(member.label, name);
    const blocked = blockedReason(command, member.label);
    if (blocked) return blocked;
    if (command.kind === 'compact' && args && !command.argumentHint) return cm.noArgs(member.label, name);
    if (member.busy) return cm.busy(member.label);
    if (command.kind === 'compact' && !sessions[member.id]) return cm.noSession(member.label);
    return undefined;
  };

  const insertMention = (opt: MentionOption) => {
    if (!mention || opt.disabled) return;
    const caret = area.current?.selectionStart ?? text.length;
    const next = `${text.slice(0, mention.start)}@${opt.id} ${text.slice(caret)}`;
    setText(next);
    setMention(null);
    const pos = mention.start + opt.id.length + 2;
    requestAnimationFrame(() => area.current?.setSelectionRange(pos, pos));
  };

  const send = () => {
    if (!text.trim()) return;
    const cmd = parseNativeCommand(text);
    // A slash command needs a member to run it; `@Gemini /x` and other members without a list stay text.
    if (cmd && !cmd.mention) return setNote(s.commands.pickMember);
    const member = cmd?.mention ? commandMember(cmd.mention) : undefined;
    if (cmd && member) {
      const problem = commandProblem(member, cmd.name, cmd.args);
      if (problem) return setNote(problem);
      post({ type: 'nativeCommand', text: text.trim(), agent: member.id, name: cmd.name, args: cmd.args, prefs, chat });
    } else {
      post({ type: 'send', text: text.trim(), prefs });
    }
    setText('');
    setMention(null);
    setSlash(null);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slash && slashOptions.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : slashOptions.length - 1)) % slashOptions.length);
        return;
      }
      const picked = slashOptions[Math.min(active, slashOptions.length - 1)];
      // Enter on a name typed out in full sends it; otherwise Enter and Tab complete the highlighted one.
      const typed = e.key === 'Enter' && picked.name === slash.query;
      if (((e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) || e.key === 'Tab') && !typed) {
        e.preventDefault();
        insertCommand(picked);
        return;
      }
    }
    if (slash && e.key === 'Escape') {
      e.preventDefault();
      setSlash(null);
      return;
    }
    if (mention && options.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        insertMention(options[active]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMention(null);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    } else if (e.key === 'Escape' && running) {
      post({ type: 'stop' });
    }
  };

  return (
    <div className="composer">
      <div className="bar-inner">
      {queue.length > 0 && (
        <div className="queue">
          {queue.map((q, i) => (
            <div key={i} className="queue-item" title={q}>
              <i className="codicon codicon-clock" />
              <span>{q}</span>
              <button className="icon-button subtle" title={c.unqueue} onClick={() => post({ type: 'unqueue', index: i })}>
                <i className="codicon codicon-close" />
              </button>
            </div>
          ))}
        </div>
      )}

      {note && <div className="composer-note">{note}</div>}
      <div className={cx('input-wrap', prefs.mode !== 'auto' && prefs.mode)}>
        {slash && (
          <div className="mention-menu command-menu" role="listbox" aria-label={c.commandsLabel(slashLabel)}>
            {!slashList || (!slashList.list && !slashList.error) ? (
              <div className="mention-option disabled">{s.commands.loading(slashLabel)}</div>
            ) : slashList.error ? (
              <div className="mention-option disabled">{s.commands.unreadable(slashLabel, slashList.error)}</div>
            ) : !slashOptions.length ? (
              <div className="mention-option disabled">{s.commands.none}</div>
            ) : (
              slashOptions.map((o, i) => {
                const blocked = blockedReason(o, slashLabel);
                return (
                  <button
                    key={o.name}
                    role="option"
                    aria-selected={i === active}
                    className={cx('mention-option', i === active && 'active', blocked && 'disabled')}
                    title={blocked ?? o.description}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      insertCommand(o);
                    }}
                    onMouseEnter={() => setActive(i)}
                  >
                    <span className="mention-label">/{o.name}</span>
                    {o.argumentHint && <span className="command-args">{o.argumentHint}</span>}
                    <span className="mention-hint">{blocked ?? o.description}</span>
                  </button>
                );
              })
            )}
          </div>
        )}
        {mention && options.length > 0 && (
          <div className="mention-menu">
            {options.map((o, i) => (
              <button
                key={o.id}
                className={cx('mention-option', i === active && 'active', o.disabled && 'disabled')}
                onMouseDown={(e) => {
                  e.preventDefault();
                  insertMention(o);
                }}
                onMouseEnter={() => setActive(i)}
              >
                {o.id === 'all' ? (
                  <span className="avatar small all">
                    <i className="codicon codicon-organization" />
                  </span>
                ) : (
                  <span className={cx('avatar', 'small', `agent-${o.id}`)}>{AGENT_SHORT[o.id as keyof typeof AGENT_SHORT]}</span>
                )}
                <span className="mention-label">@{o.id}</span>
                <span className="mention-hint">{o.hint}</span>
              </button>
            ))}
          </div>
        )}
        <textarea
          ref={area}
          value={text}
          rows={1}
          placeholder={c.placeholders[prefs.mode]}
          onChange={(e) => {
            setText(e.target.value);
            setNote('');
            updateMention(e.target.value, e.target.selectionStart);
          }}
          onKeyDown={onKeyDown}
          onBlur={() =>
            setTimeout(() => {
              setMention(null);
              setSlash(null);
            }, 100)
          }
        />
        <div className="input-actions">
          {running && (
            <button className="icon-button stop" title={c.stopAll} onClick={() => post({ type: 'stop' })}>
              <i className="codicon codicon-debug-stop" />
            </button>
          )}
          <button
            className="send-button"
            title={running ? c.queue : c.send}
            disabled={!text.trim()}
            onClick={send}
          >
            <i className={cx('codicon', running ? 'codicon-history' : 'codicon-send')} />
          </button>
        </div>
      </div>

      <div className="toolbar">
        <div className="segmented" role="radiogroup" aria-label={c.mode}>
          {MODES.map((m) => (
            <button
              key={m.id}
              role="radio"
              aria-checked={prefs.mode === m.id}
              className={cx(prefs.mode === m.id && 'selected')}
              title={c.modes[m.id].title}
              onClick={() => onPrefs({ ...prefs, mode: m.id })}
            >
              <i className={`codicon codicon-${m.icon}`} />
              {c.modes[m.id].label}
            </button>
          ))}
        </div>
        {prefs.mode !== 'brainstorm' && (
          <button
            className={cx('picker-button', 'toggle', prefs.autopilot && 'on')}
            role="switch"
            aria-checked={prefs.autopilot}
            title={prefs.autopilot ? c.autopilotOn : c.autopilotOff}
            onClick={() => onPrefs({ ...prefs, autopilot: !prefs.autopilot })}
          >
            <i className={cx('codicon', prefs.autopilot ? 'codicon-sync' : 'codicon-debug-pause')} />
            {c.autopilot}
          </button>
        )}
        <Picker
          icon="dashboard"
          value={prefs.profile}
          options={PROFILES.map((id) => ({ id, ...c.profiles[id] }))}
          onChange={(profile) => onPrefs({ ...prefs, profile })}
          label={c.profile}
        />
        <Picker
          icon={prefs.autonomy === 'readonly' ? 'lock' : prefs.autonomy === 'full' ? 'warning' : 'edit'}
          value={prefs.autonomy}
          options={AUTONOMY.map((id) => ({ id, ...c.autonomy[id] }))}
          onChange={(autonomy) => onPrefs({ ...prefs, autonomy })}
          label={c.access}
          danger={prefs.autonomy === 'full'}
        />
      </div>
      </div>
    </div>
  );
});

/** Compact toolbar picker; the menu opens upwards and explains each option. */
function Picker<T extends string>({
  icon,
  value,
  options,
  onChange,
  label,
  danger,
}: {
  icon: string;
  value: T;
  options: { id: T; label: string; title: string }[];
  onChange: (v: T) => void;
  label: string;
  danger?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const current = options.find((o) => o.id === value) ?? options[0];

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

  return (
    <div className={cx('picker', danger && 'danger', open && 'open')} ref={ref}>
      <button
        className="picker-button"
        title={`${label}: ${current.title}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <i className={`codicon codicon-${icon}`} />
        {current.label}
        <i className="codicon codicon-chevron-down chevron" />
      </button>
      {open && (
        <div className="picker-menu" role="listbox" aria-label={label}>
          <div className="picker-title">{label}</div>
          {options.map((o) => (
            <button
              key={o.id}
              role="option"
              aria-selected={o.id === value}
              className={cx('picker-option', o.id === value && 'selected')}
              onClick={() => {
                onChange(o.id);
                setOpen(false);
              }}
            >
              <i className={cx('codicon', o.id === value ? 'codicon-check' : 'codicon-blank')} />
              <span>
                <span className="picker-option-label">{o.label}</span>
                <span className="picker-option-desc">{o.title}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
