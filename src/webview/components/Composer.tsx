import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { usable } from '../../core/members';
import { acceptDraft, appendDraft, chatMissingNote } from '../../core/restore';
import type { AgentView, Autonomy, Mode, Prefs, Profile, QueuedView } from '../../core/types';
import { t } from '../../i18n';
import { AGENT_SHORT, appendDraft as appendBridgeDraft, cx } from '../util';
import { loadUiState, post, saveUiState } from '../vscode';
import { MembersPicker } from './MembersPicker';
import { QueueList } from './QueueList';

export interface ComposerHandle {
  takeDraft(): string;
  fill(text: string, mode?: Mode): void;
  /** Puts `@name ` ahead of the draft, keeping the draft, and leaves the caret after it. */
  mention(name: string): void;
  /** Adds `text` after the draft as its own paragraph, and leaves the caret at the end for the user to finish it. */
  append(text: string): void;
}

interface Props {
  prefs: Prefs;
  onPrefs: (p: Prefs) => void;
  agents: AgentView[];
  running: boolean;
  queue: QueuedView[];
  /** Restored after a reload without its chat: the draft was written for a chat that is gone. */
  chatMissing?: boolean;
  incomingDraft?: string;
  /** Text taken back from the chat (P01S04 D7 b), oldest first. */
  returned?: { id: string; text: string }[];
  /** Stop (button or Esc): the view may ask first what to stop (P01S14C02). */
  onStop?: () => void;
  /** Shown above the input, in the composer's bar. */
  above?: ReactNode;
}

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

export const Composer = forwardRef<ComposerHandle, Props>(function Composer({ prefs, onPrefs, agents, running, queue, chatMissing, incomingDraft, returned, onStop, above }, ref) {
  const stop = onStop ?? (() => post({ type: 'stop' }));
  const [text, setText] = useState(() => (loadUiState<{ draft: string }>().draft as string) ?? '');
  // The missing-chat note travels with the draft in the view's state (read before the first render, like the draft).
  const [keptNote, setKeptNote] = useState(() => loadUiState<{ chatMissingNote: boolean }>().chatMissingNote === true);
  const note = chatMissingNote(keptNote, chatMissing, text);
  const [mention, setMention] = useState<{ query: string; start: number } | null>(null);
  const [active, setActive] = useState(0);
  const [sendMenu, setSendMenu] = useState(false);
  // The send mode stays as picked (P01S04 D4). Kept with this view: a reload brings it back, a new tab starts plain.
  const [ahead, setAhead] = useState(() => loadUiState<{ sendAhead: boolean }>().sendAhead === true);
  const sendWrap = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  // Taken-back texts already in the input: the host's list lags until it hears back.
  const taken = useRef(new Set<string>());

  useImperativeHandle(ref, () => ({
    takeDraft() {
      setText('');
      setKeptNote(false);
      return text;
    },
    fill(value, mode) {
      setText(value);
      if (mode && mode !== prefs.mode) onPrefs({ ...prefs, mode });
      requestAnimationFrame(() => {
        area.current?.focus();
        area.current?.setSelectionRange(value.length, value.length);
      });
    },
    mention(name) {
      const tag = `@${name} `;
      if (!text.startsWith(tag)) setText(tag + text);
      requestAnimationFrame(() => {
        area.current?.focus();
        area.current?.setSelectionRange(tag.length, tag.length);
      });
    },
    append(added) {
      const value = appendBridgeDraft(text, added);
      setText(value);
      requestAnimationFrame(() => {
        area.current?.focus();
        area.current?.setSelectionRange(value.length, value.length);
      });
    },
  }));

  useEffect(() => {
    if (note !== keptNote) setKeptNote(note);
    saveUiState({ draft: text, chatMissingNote: note });
  }, [text, note]);

  useEffect(() => {
    if (incomingDraft === undefined) return;
    setText((current) => acceptDraft(current, incomingDraft));
    post({ type: 'draftReceived' });
  }, [incomingDraft]);

  useEffect(() => {
    const fresh = (returned ?? []).filter((r) => !taken.current.has(r.id));
    if (!fresh.length) return;
    for (const r of fresh) taken.current.add(r.id);
    setText((current) => fresh.reduce((draft, r) => appendDraft(draft, r.text), current));
    post({ type: 'returnedReceived', ids: fresh.map((r) => r.id) });
  }, [returned]);

  // From here on the view keeps the note itself: the host's mark goes.
  useEffect(() => {
    if (chatMissing) post({ type: 'dropChatMissing' });
  }, [chatMissing]);

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  useEffect(() => {
    if (!sendMenu) return;
    const onDown = (e: MouseEvent) => !sendWrap.current?.contains(e.target as Node) && setSendMenu(false);
    const onKey = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && setSendMenu(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [sendMenu]);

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
      hint: usable(a) ? s.agents.taglines[a.id] : !a.installed ? s.agents.notInstalled : !a.enabled ? s.agents.disabled : s.agents.notInChat,
      disabled: !usable(a),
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

  /** `priority`: "Send ahead" for this message (P01S04); the mode Enter uses is `ahead`. */
  const send = (priority = false) => {
    setSendMenu(false);
    if (!text.trim()) return;
    post({ type: 'send', text: text.trim(), prefs, ...(priority && { priority: true }) });
    setText('');
    setMention(null);
  };
  /** Picks the send mode from the menu; a draft goes out with it right away. */
  const pick = (priority: boolean) => {
    setAhead(priority);
    saveUiState({ sendAhead: priority });
    send(priority);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Give the open mention menu first use of Tab and Enter so completing a name keeps the draft.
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
      // Alt+Enter: the other mode, for this message only.
      send(e.altKey ? !ahead : ahead);
    } else if (e.key === 'Escape' && running) {
      stop();
    }
  };

  return (
    <div className="composer">
      <div className="bar-inner">
      <QueueList
        queue={queue}
        onPromote={(id) => post({ type: 'sendQueued', id })}
        onRemove={(id) => post({ type: 'unqueue', id })}
      />
      {above}

      {note && (
        <div className="composer-note">
          <i className="codicon codicon-info" />
          <span>{c.chatMissing}</span>
        </div>
      )}

      <div className={cx('input-wrap', prefs.mode !== 'auto' && prefs.mode)}>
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
            updateMention(e.target.value, e.target.selectionStart);
          }}
          onKeyDown={onKeyDown}
          onBlur={() => setTimeout(() => setMention(null), 100)}
        />
        <div className="input-actions">
          {running && (
            <button className="icon-button stop" title={c.stopAll} onClick={stop}>
              <i className="codicon codicon-debug-stop" />
            </button>
          )}
          <div className={cx('send-split', sendMenu && 'open')} ref={sendWrap}>
            <button
              className={cx('send-button', ahead && 'ahead')}
              title={ahead ? c.sendAheadNow : running ? c.queue : c.send}
              disabled={!text.trim()}
              onClick={() => send(ahead)}
            >
              <i className={cx('codicon', ahead ? 'codicon-arrow-up' : running ? 'codicon-history' : 'codicon-send')} />
            </button>
            <button className="send-more" title={c.sendMenu} aria-haspopup="menu" aria-expanded={sendMenu} onClick={() => setSendMenu((v) => !v)}>
              <i className="codicon codicon-chevron-down" />
            </button>
            {sendMenu && (
              <div className="picker-menu send-menu" role="menu" aria-label={c.sendMenu}>
                {(['normal', 'priority'] as const).map((k) => (
                  <button
                    key={k}
                    role="menuitemradio"
                    aria-checked={(k === 'priority') === ahead}
                    className={cx('picker-option', (k === 'priority') === ahead && 'selected')}
                    onClick={() => pick(k === 'priority')}
                  >
                    <i className={cx('codicon', (k === 'priority') === ahead ? 'codicon-check' : 'codicon-blank')} />
                    <span>
                      <span className="picker-option-label">{c.sendModes[k].label}</span>
                      <span className="picker-option-desc">{c.sendModes[k].title}</span>
                    </span>
                    <kbd className="send-key">{(k === 'priority') === ahead ? 'Enter' : 'Alt+Enter'}</kbd>
                  </button>
                ))}
              </div>
            )}
          </div>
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
        <MembersPicker agents={agents} prefs={prefs} onPrefs={onPrefs} />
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
