import { isolateHistory, undo } from '@codemirror/commands';
import { Transaction, type Text, type TransactionSpec } from '@codemirror/state';
import type { ViewUpdate } from '@codemirror/view';
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { agentName, lookOf, mentionLabel, mentionTarget } from '../../core/appearance';
import { usable } from '../../core/members';
import { acceptDraft, appendDraft, chatMissingNote } from '../../core/restore';
import { pickedFor, roleAccess, ROLE_OF_MODE } from '../../core/roles';
import { AGENT_LABELS, COMMAND_QUERY, commandName, parseNativeCommand, shownAutonomy, type AgentId, type AgentSession, type AgentView, type Autonomy, type ComposerDraft, type DraftChip, type Mode, type NativeCommand, type PreferencePick, type Prefs, type Profile, type Role, type SendMode } from '../../core/types';
import { t } from '../../i18n';
import { IMAGE_FILE, isMedia } from '../../core/paths';
import type { ChatMenuRow, ChatStop, ToWebview } from '../../protocol';
import { chatKind, chatTags, endsTag, holdTag, keepTag, openTag, pickChat, settleTag, waitingTags } from '../chatChip';
import { broughtIn, chipBefore, chipsIn, sentText, withChips } from '../chips';
import { composing, createDraftField, type DraftEvents, type DraftField, type Hint } from '../draftView';
import { attached, fileBody, fileKind, insertFiles, restoreFiles, takeBack } from '../fileChip';
import { usePreview } from '../previews';
import { acceptsSuggestion, offeredSuggestion } from '../suggestion';
// Not core/restore's appendDraft: a bridge draft keeps the user's input exactly as typed (P01S11C03).
import { appendDraft as appendAsTyped, cx, draftRecipients, inChat, nextFollow, pickBlocked } from '../util';
import { loadUiState, post, saveUiState } from '../vscode';
import { ChatNumber } from './ChatNumber';
import { AvatarFace } from './Looks';
import { MembersPicker } from './MembersPicker';
import { Recipient } from './QueueList';
import { RolePicker } from './RolePicker';

export interface ComposerHandle {
  takeDraft(): void;
  fill(text: string, mode?: Mode): void;
  /** Puts `@name ` ahead of the draft, keeping the draft, and leaves the caret after it. */
  mention(name: string): void;
  /** Adds `text` after the draft as its own paragraph, and leaves the caret at the end for the user to finish it. */
  append(text: string): void;
  /** Adds a picture from a reply to the draft's attachments. */
  attach(image: string): void;
}

/** Each member's commands as the host last read them; `error` when its CLI couldn't list them. */
/** A member's commands for one access, under `commandKey`: an OpenCode list depends on the access (P01S16C02 D0). */
export type CommandLists = Partial<Record<string, { list?: NativeCommand[]; error?: string }>>;
export const commandKey = (agent: AgentId, autonomy: Autonomy): string => `${agent}|${autonomy}`;

interface Props {
  blocked?: boolean;
  prefs: Prefs;
  onPrefs: (p: Prefs, picked?: PreferencePick) => void;
  agents: AgentView[];
  running: boolean;
  pending: ReactNode;
  /** Brainstorms run with their own permissions (a setting), not the panel's. */
  discussionAutonomy?: Autonomy;
  /** One setting for every chat (P01S04 D14). */
  sendMode?: SendMode;
  /** Restored after a reload without its chat: the draft was written for a chat that is gone. */
  chatMissing?: boolean;
  incomingDraft?: ComposerDraft;
  /** The page's next-message suggestion (`pageSuggestion`), shown over an empty draft and accepted with Tab. */
  suggestion?: string;
  /** Text taken back from the chat (P01S04 D7 b), oldest first. */
  returned?: { id: string; text: string }[];
  commands: CommandLists;
  sessions: Partial<Record<AgentId, AgentSession>>;
  /** The open chat: a command runs only in the chat it was typed in. */
  chat: string;
  /** Whose chats # lists; none without a shared history. */
  project?: string;
  /** This chat's own. */
  number?: number;
  /** Stop (button or Esc): the view may ask first what to stop (P01S14C02). */
  onStop?: () => void;
  /** Everything was asked to stop and hasn't ended yet. */
  stopping?: boolean;
  /** Shown above the input, in the composer's bar. */
  above?: ReactNode;
}

/** Commands shown at once; typing narrows the rest down. */
const MENU_SIZE = 40;
/** Chats not open that # lists before anything is typed: those used last. */
const CLOSED_CHATS = 20;
/** How long the list of chats may take (ms) before the view says it is being read, and before it counts as unreadable. */
const LIST_SLOW = 150;
const LIST_LATE = 1200;

/** The rows of # for what was typed after it: a chat's number from its start, or any part of its name. */
function chatOptions(rows: ChatMenuRow[], query: string): ChatMenuRow[] {
  if (!query) {
    const closed = rows.filter((r) => r.state === 'closed').slice(0, CLOSED_CHATS);
    return [...rows.filter((r) => r.state !== 'closed'), ...closed];
  }
  const q = query.toLowerCase();
  const hits = rows.filter((r) => String(r.number).startsWith(q) || r.name.toLowerCase().includes(q));
  // Cut short, the list still has the very number typed.
  const exact = hits.findIndex((r) => String(r.number) === q);
  return exact < MENU_SIZE ? hits.slice(0, MENU_SIZE) : [...hits.slice(0, MENU_SIZE - 1), hits[exact]];
}

interface MentionOption {
  id: string;
  label: string;
  hint: string;
  disabled?: boolean;
  /** What @ inserts: the CEO's name for the agent, or its id. */
  mention: string;
  /** Other names the menu also matches. */
  aliases?: string[];
}

const MODES: { id: Mode; icon: string }[] = [
  { id: 'auto', icon: 'sparkle' },
  { id: 'team', icon: 'organization' },
  { id: 'brainstorm', icon: 'lightbulb' },
];
const PROFILES: Profile[] = ['eco', 'balanced', 'max'];
const AUTONOMY: Autonomy[] = ['readonly', 'auto', 'full'];

const URI_TYPES = ['application/vnd.code.uri-list', 'text/uri-list'];
/** Larger files are not sent: the bytes travel to the host as base64 in one message. The host reports the skipped file. */
const MAX_ATTACH_BYTES = 25 * 1024 * 1024;

function carriesFiles(data: DataTransfer): boolean {
  return Array.from(data.types).some((type) => type === 'Files' || type === 'resourceurls' || URI_TYPES.includes(type));
}

/** Local files and files of a remote window (WSL, SSH). The host keeps the ones on the machine the agents run on. */
const ON_DISK = /^(file|vscode-remote):/;

/** URIs of a drag from the editor's explorer or tabs. */
function fileUris(data: DataTransfer): string[] {
  const uris = new Set<string>();
  for (const type of URI_TYPES) {
    for (const line of data.getData(type).split(/\r?\n/)) if (ON_DISK.test(line)) uris.add(line.trim());
  }
  try {
    for (const u of JSON.parse(data.getData('resourceurls') || '[]')) if (typeof u === 'string' && ON_DISK.test(u)) uris.add(u);
  } catch {
    /* not JSON */
  }
  return [...uris];
}

async function toBase64(file: File): Promise<string> {
  if (file.size > MAX_ATTACH_BYTES) return '';
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * Hands dropped or pasted files to the host, which answers with paths for the draft. Files the editor knows by path go as
 * URIs; the rest (a pasted screenshot, a file from the desktop) go as bytes. Returns false when there is nothing to attach.
 */
function attach(data: DataTransfer, reserve: () => number): boolean {
  const uris = fileUris(data);
  const files = uris.length ? [] : Array.from(data.files);
  if (!uris.length && !files.length) return false;
  const id = reserve();
  // Always ends in exactly one `attach` message: the composer holds sending back until the host has answered it.
  void Promise.all(files.map(async (f) => ({ name: f.name, data: await toBase64(f).catch(() => '') }))).then((encoded) =>
    post({ type: 'attach', id, uris, files: encoded }),
  );
  return true;
}

/** Typed, pasted, deleted, undone: what the user did in the field, not what the page wrote there. */
const byUser = (update: ViewUpdate): boolean => did(update, 'input', 'delete', 'move', 'undo', 'redo');
const did = (update: ViewUpdate, ...kinds: string[]): boolean => update.transactions.some((tr) => kinds.some((kind) => tr.isUserEvent(kind)));
/** Where one character was typed, a new line included. Not for a paste, nor for what a menu wrote. */
function typedAt(update: ViewUpdate): number | undefined {
  if (!update.transactions.some((tr) => ['input', 'input.type'].includes(tr.annotation(Transaction.userEvent) ?? ''))) return undefined;
  let at: number | undefined;
  update.changes.iterChanges((_from, _to, start, end) => { at = end - start === 1 ? start : undefined; });
  return at;
}

export const Composer = forwardRef<ComposerHandle, Props>(function Composer({ blocked, prefs, onPrefs, agents, running, pending, discussionAutonomy, sendMode, chatMissing, incomingDraft, suggestion, returned, commands, sessions, chat, project, number, onStop, stopping, above }, ref) {
  const stop = onStop ?? (() => post({ type: 'stop' }));
  const [{ text, chips }, setDraft] = useState(() => {
    const { draft = '', chips = [], attachments = [] } = loadUiState<{ draft: string; chips: DraftChip[]; attachments: string[] }>();
    const restored = restoreFiles({ text: draft, chips, attachments });
    return { text: restored.text, chips: restored.chips };
  });
  /** Slash commands need the literal paths, even for pictures. */
  const words = sentText(text, chips);
  // The missing-chat note travels with the draft in the view's state (read before the first render, like the draft).
  const [keptNote, setKeptNote] = useState(() => loadUiState<{ chatMissingNote: boolean }>().chatMissingNote === true);
  const [mention, setMention] = useState<{ query: string; start: number } | null>(null);
  const [slash, setSlash] = useState<{ agent: AgentId; query: string; start: number } | null>(null);
  /** `#` and what follows it, up to the caret (P01S34 D5). */
  const [chatTag, setChatTag] = useState<{ query: string; start: number } | null>(null);
  /** The list of chats last asked for: no `rows` until the host answers, and `waited` ms gone by so far. */
  const [chatList, showChatList] = useState<{ request: string; rows?: ChatMenuRow[]; unreadable?: true; waited: number }>();
  const [stopNote, setStopNote] = useState<{ request: string; number: number; state: ChatStop | 'stopping' }>();
  useEffect(() => {
    if (!stopNote || !['stopped', 'idle', 'newer'].includes(stopNote.state)) return;
    const timer = setTimeout(() => setStopNote(undefined), 5000);
    return () => clearTimeout(timer);
  }, [stopNote]);
  /** The same, for what happens before the page is rendered again. */
  const listed = useRef<typeof chatList>();
  const setChatList = (next: typeof chatList) => showChatList((listed.current = next));
  const chatMenu = useRef<HTMLDivElement>(null);
  /** The chats this one can ask, by number, as last listed. Not those of chips that came with a draft. */
  const [chatNames] = useState(() => new Map<string, string>());
  const [known] = useState(() => new Set<string>());
  const [kinds] = useState(() => ({ chat: chatKind(chatNames), file: fileKind(known, t().composer.picture) }));
  /** The mouse chose the row. It has a say only once it really moves: a menu opening under it is no choice. */
  const pointed = useRef(false);
  const mouse = useRef({ at: '', moved: false });
  /** A chip that just made itself, as long as nothing else is done: Backspace then takes it back. */
  const fresh = useRef<{ doc: Text; caret: number }>();
  /** Why the typed command wasn't sent; cleared on the next edit. */
  const [cmdNote, setCmdNote] = useState('');
  const [active, setActive] = useState(0);
  const [dragging, setDragging] = useState(false);
  /** Drops, pastes and picked pictures the host has not answered yet: the message waits for their paths. */
  const [attaching, setAttaching] = useState(0);
  const serial = useRef(0);
  const pendingFiles = useRef<{ id: number; at: number; reply: boolean; paths?: string[] }[]>([]);
  const attachments = attached(chips);
  const note = chatMissingNote(keptNote, chatMissing, text);
  const [sendMenu, setSendMenu] = useState(false);
  // Saving the setting takes a moment. Enter right after a pick already uses it.
  const [picked, setPicked] = useState<SendMode>();
  useEffect(() => setPicked(undefined), [sendMode]);
  const ahead = (picked ?? sendMode) === 'steer';
  const sendWrap = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLDivElement>(null);
  /** The text field. It holds the draft; `text` is what the page knows of it. */
  const field = useRef<DraftField>();
  /** What the page does for the field's events, as of the last render. */
  const latest = useRef<DraftEvents>();
  const written = () => field.current?.view.state.doc.toString() ?? text;
  const caretAt = () => field.current?.view.state.selection.main.head ?? text.length;
  const focusInput = () => field.current?.view.focus();
  /** Writes into the draft and leaves the caret after it. */
  const put = (from: number, to: number, added: string, more?: TransactionSpec) => {
    const view = field.current?.view;
    if (!view) return;
    const insert = view.state.toText(added);
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, scrollIntoView: true, ...more });
  };
  // Reserve before encoding the file. The host and the browser can each finish out of order.
  const reserve = (reply = false) => {
    const id = ++serial.current;
    pendingFiles.current.push({ id, at: caretAt(), reply });
    setAttaching(pendingFiles.current.length);
    return id;
  };
  const flushFiles = () => {
    const view = field.current?.view;
    if (!view || composing(view)) return;
    const queue = pendingFiles.current;
    while (queue[0]?.paths) {
      const { at, paths, reply } = queue[0];
      queue.shift();
      const files = reply ? paths.filter((p) => !chipsIn(view.state).some((c) => c.kind === 'file' && c.key === p)) : paths;
      if (!files.length) continue;
      const same = queue.filter((w) => w.at === at);
      const length = view.state.doc.length;
      view.dispatch(insertFiles(view.state, at, files));
      // Edits stay after an outstanding paste, except for earlier pastes made at that very position.
      for (const w of same) w.at = at + view.state.doc.length - length;
    }
    setAttaching(queue.length);
  };
  const removeFile = (path: string) => {
    const view = field.current?.view;
    if (!view) return;
    const changes = chipsIn(view.state).filter((c) => c.kind === 'file' && c.key === path).map(({ from, to }) => ({ from, to }));
    view.dispatch({ changes, annotations: isolateHistory.of('full') });
    focusInput();
  };
  /** Text that comes back goes after what is there, each as a paragraph of its own. */
  const addBack = (message: string) => {
    const before = written();
    const kept = before.trimEnd().length;
    const here = chipsIn(field.current!.view.state);
    const back = takeBack(message, known, t().composer.picture, attached(here).map((c) => c.key));
    if (!back.text) return;
    const offset = kept ? kept + 2 : 0;
    const more = back.chips.map((c) => ({ ...c, from: c.from + offset, to: c.to + offset }));
    put(kept, before.length, appendDraft(before, back.text).slice(kept), { effects: withChips([...here, ...more]), annotations: broughtIn.of(true) });
  };
  // Taken-back texts already in the input: the host's list lags until it hears back.
  const taken = useRef(new Set<string>());

  const [handoffRequested, setHandoffRequested] = useState(false);

  /** Whom a message naming nobody goes to: those named last (P01S25C02, C04). Kept by this view alone, until it is closed or reloaded. */
  const [follow, setFollow] = useState<AgentId[]>([]);
  const owner = pickedFor(prefs, 'owner');
  useEffect(() => setFollow([]), [chat, prefs.mode, owner]);
  // Who leaves the chat is dropped for good; the others stay.
  useEffect(() => setFollow((list) => inChat(list, agents)), [agents]);

  useEffect(() => {
    const restore = ({ data }: MessageEvent) => {
      if (data?.type !== 'historyRejected' || typeof data.text !== 'string') return;
      addBack(data.text);
    };
    window.addEventListener('message', restore);
    return () => window.removeEventListener('message', restore);
  }, []);

  useEffect(() => {
    const receive = ({ data }: MessageEvent<ToWebview>) => {
      if (data?.type === 'chatStopped') {
        setStopNote(note => note && note.request === data.request ? { ...note, state: data.result } : note);
        return;
      }
      const asked = listed.current;
      if (data?.type !== 'chatMenu' || data.request !== asked?.request) return;
      if (!data.unreadable) chatNames.clear();
      for (const { number, name } of data.rows) chatNames.set(String(number), name);
      setChatList({ ...asked, rows: data.rows, unreadable: data.unreadable });
      settleTags();
    };
    const track = (e: MouseEvent) => {
      const at = `${e.screenX},${e.screenY}`;
      mouse.current = { at, moved: !!mouse.current.at && mouse.current.at !== at };
    };
    window.addEventListener('message', receive);
    window.addEventListener('mousemove', track, true);
    return () => {
      window.removeEventListener('message', receive);
      window.removeEventListener('mousemove', track, true);
    };
  }, []);
  useEffect(() => {
    setChatTag(null);
    setChatList(undefined);
    setStopNote(undefined);
    // Another chat: its own number was in the list of the last one.
    chatNames.clear();
    if (chips.length) askChats();
  }, [chat, project]);

  useImperativeHandle(ref, () => ({
    takeDraft() {
      setHandoffRequested(true);
    },
    fill(value, mode) {
      const next = restoreFiles({ text: value, attachments: attachments.map((c) => c.key) });
      put(0, written().length, next.text, { effects: withChips(next.chips) });
      if (mode && mode !== prefs.mode) onPrefs({ ...prefs, mode });
      requestAnimationFrame(focusInput);
    },
    mention(name) {
      const tag = `@${name} `;
      if (written().startsWith(tag)) field.current?.view.dispatch({ selection: { anchor: tag.length }, scrollIntoView: true });
      else put(0, 0, tag);
      requestAnimationFrame(focusInput);
    },
    append(added) {
      const before = written();
      put(before.length, before.length, appendAsTyped(before, added).slice(before.length));
      requestAnimationFrame(focusInput);
    },
    attach(image) {
      post({ type: 'attach', id: reserve(true), uris: [], files: [], image });
    },
  }));

  useEffect(() => {
    if (note !== keptNote) setKeptNote(note);
    const saved = attachments.length ? chips.map((c) => c.kind === 'file' ? { ...c, label: '' } : c) : chips;
    saveUiState({ draft: text, chips: saved, attachments: [], chatMissingNote: note });
  }, [text, chips, note, attachments.length]);

  useEffect(() => {
    if (!incomingDraft) return;
    const before = written();
    const next = restoreFiles(incomingDraft);
    if (!before) {
      if (next.chips.some((c) => c.kind === 'chat')) askChats();
      put(0, 0, acceptDraft(before, next.text), { effects: withChips(next.chips), annotations: Transaction.addToHistory.of(false) });
    } else {
      // The user may already have typed. Keep that draft, appending only missing attachments.
      const current = chipsIn(field.current!.view.state);
      const joined = restoreFiles({ text: before, chips: current, attachments: attached(next.chips).map((c) => c.key) });
      if (joined.text !== before) put(before.length, before.length, joined.text.slice(before.length), { effects: withChips(joined.chips) });
    }
    post({ type: 'draftReceived' });
  }, [incomingDraft]);

  useEffect(() => {
    if (!handoffRequested || attaching) return;
    post({ type: 'sidebarDraft', draft: { text, attachments: [], chips } });
    saveUiState({ draft: '', chips: [], attachments: [], chatMissingNote: false });
    field.current?.clear();
    setKeptNote(false);
    setHandoffRequested(false);
  }, [handoffRequested, attaching, text, chips]);

  useEffect(() => {
    const fresh = (returned ?? []).filter((r) => !taken.current.has(r.id));
    if (!fresh.length) return;
    for (const r of fresh) taken.current.add(r.id);
    for (const r of fresh) addBack(r.text);
    post({ type: 'returnedReceived', ids: fresh.map((r) => r.id) });
  }, [returned]);

  // From here on the view keeps the note itself: the host's mark goes.
  useEffect(() => {
    if (chatMissing) post({ type: 'dropChatMissing' });
  }, [chatMissing]);

  useEffect(() => {
    if (!sendMenu) return;
    const onDown = (e: MouseEvent) => !sendWrap.current?.contains(e.target as Node) && setSendMenu(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setSendMenu(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [sendMenu]);

  useEffect(() => {
    let stay = false;
    let timer: number | undefined;
    const focus = () => {
      if (document.activeElement === document.body) focusInput();
    };
    // Each step of VS Code's find box focuses the webview for a moment. Moving to the composer then would restart the
    // search from there, so wait until the focus has stayed.
    const onFocus = () => {
      if (!stay) timer = window.setTimeout(focus, 50);
    };
    // VS Code refocuses the webview before running Copy from its context menu: keep words selected before leaving.
    // Words selected on return only are the match the find box closed on.
    const onBlur = () => {
      window.clearTimeout(timer);
      stay = window.getSelection()?.isCollapsed === false;
    };
    // Comes before the focus it brings: a click in the transcript, or a selection begun there, stays there.
    const onMouseDown = () => { stay = true; };
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    window.addEventListener('mousedown', onMouseDown, true);
    focus();
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('mousedown', onMouseDown, true);
    };
  }, []);

  // Drops anywhere in the panel use the same caret and ordering as a paste.
  useEffect(() => {
    const onMessage = (e: MessageEvent<ToWebview>) => {
      const msg = e.data;
      if (msg?.type !== 'attached') return;
      const slot = pendingFiles.current.find((w) => w.id === msg.id);
      if (!slot) return;
      slot.paths = msg.paths;
      flushFiles();
      focusInput();
    };
    const onDragOver = (e: DragEvent) => {
      if (!e.dataTransfer || !carriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setDragging(true);
    };
    const onDragLeave = (e: DragEvent) => {
      if (!e.relatedTarget) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      setDragging(false);
      if (!e.dataTransfer || !attach(e.dataTransfer, reserve)) return;
      e.preventDefault();
    };
    window.addEventListener('message', onMessage);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  const s = t();
  const c = s.composer;
  // In brainstorm mode the access picker shows and sets the brainstorm setting, the one those runs use.
  const brainstorm = prefs.mode === 'brainstorm';
  const access = shownAutonomy(prefs, discussionAutonomy);
  // Attachments are part of the draft too: with any of them the CEO is already writing their own message.
  const offer = attachments.length || attaching > 0 ? undefined : offeredSuggestion(suggestion, text);
  const autoMode = owner
    ? { ...c.modes.auto, title: c.autoModeWithOwner(agents.find((a) => a.id === owner)?.label ?? AGENT_LABELS[owner]) }
    : c.modes.auto;
  // The role picked for the current mode can't work now (P01S08): the closed mode button says so.
  const pickAgain = (role: Role, scope?: AgentId[]) => {
    const agent = pickedFor(prefs, role);
    const why = agent && pickBlocked(agents, agent, scope, roleAccess(role, prefs.autonomy, discussionAutonomy ?? 'readonly', agents.filter(usable).length));
    return why ? s.notices.rolePickAgain(agents.find((a) => a.id === agent)?.label ?? AGENT_LABELS[agent], why, s.notices.roleNames[role]) : undefined;
  };
  const roleWarning = pickAgain(ROLE_OF_MODE[prefs.mode]);
  const body = attachments.length ? fileBody(text, chips, c.picture) : words.trim();
  const options: MentionOption[] = [
    ...agents.map((a) => ({
      id: a.id,
      label: a.label,
      hint: usable(a) ? (a.barred?.[access] ? s.notices.roleWhy.access(c.autonomy[access].label, '') : s.agents.taglines[a.id]) : !a.installed ? s.agents.notInstalled : !a.enabled ? s.agents.disabled : s.agents.notInChat,
      disabled: !usable(a),
      mention: mentionLabel(a.id, mention?.query),
      aliases: lookOf(a.id).aliases,
    })),
    { id: 'all', label: c.mentionAll, hint: c.mentionAllHint, mention: 'all' } as MentionOption,
  ].filter((o) => !mention || [o.id, o.label, ...(o.aliases ?? [])].some((n) => n.toLowerCase().startsWith(mention.query.toLowerCase())));

  const updateMention = (value: string, caret: number, last: number) => {
    // A chip's name isn't typed: what follows it starts like a line.
    const m = /(?:^|[\s\p{Lo}])@([\p{L}\p{N}_-]*)$/u.exec(value.slice(last, caret));
    if (m) {
      setMention({ query: m[1], start: caret - m[1].length - 1 });
      setActive(0);
    } else {
      setMention(null);
    }
    updateSlash(value, caret);
  };

  /** The list is asked for each time the menu opens, or a number was typed without it, and for a draft with chips: one cut from it is known when it is pasted. */
  const askChats = () => {
    if (!project) return;
    const request = crypto.randomUUID();
    post({ type: 'listChats', project, chat, request });
    setChatList({ request, waited: 0 });
    for (const waited of [LIST_SLOW, LIST_LATE]) {
      setTimeout(() => {
        const now = listed.current;
        if (now?.request === request && !now.rows) setChatList({ ...now, waited });
      }, waited);
    }
  };
  const updateChatTag = () => {
    const view = field.current?.view;
    const tag = project && view && openTag(view.state, caretAt());
    if (!tag) return setChatTag(null);
    if (!chatTag) askChats();
    setChatTag(tag);
    pointed.current = false;
    setActive(-1);
  };
  const chatRows = chatTag && chatList?.rows ? chatOptions(chatList.rows, chatTag.query) : [];
  // This chat's own number asks nobody, so it is no row's and waits for no list.
  const ownTag = !!number && chatTag?.query === String(number);
  // Prefer an exact number over a longer match with the same prefix.
  const typedChat = chatRows.findIndex((r) => String(r.number) === chatTag?.query);
  const chatAt = active >= 0 ? active : ownTag || !chatRows.length ? -1 : Math.max(0, typedChat);
  useEffect(() => {
    if (!pointed.current) chatMenu.current?.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
  }, [chatTag, chatRows.length, chatAt]);

  const canPick = chatRows.length > 0;
  const waiting = () => (field.current ? waitingTags(field.current.view.state).map((w) => w.start) : []);
  /** Why Enter must not send yet: what `#2` means isn't known, whether it is still being typed or finished. Esc keeps it as text. */
  const chatsUnknown = (): 'waiting' | 'unreadable' | undefined => {
    const now = listed.current;
    if (!now || !((chatTag && !ownTag && !canPick) || waiting().length)) return undefined;
    if (now.rows ? now.unreadable : now.waited >= LIST_LATE) return 'unreadable';
    return now.rows ? undefined : 'waiting';
  };
  // The rows to pick from come first.
  const unknown = canPick ? undefined : chatsUnknown();
  const chatNote = unknown === 'unreadable' ? c.chatsUnreadable : unknown && chatList!.waited >= LIST_SLOW ? c.chatsReading : '';

  const chatTagEnd = chatTag ? chatTag.start + 1 + chatTag.query.length : 0;
  const stopChat = (row: ChatMenuRow) => {
    if (!project || !chatTag) return;
    const at = Date.now();
    const request = crypto.randomUUID();
    put(chatTag.start, chatTagEnd, '');
    setChatTag(null);
    focusInput();
    setStopNote({ request, number: row.number, state: 'stopping' });
    post({ type: 'stopChat', project, chat, number: row.number, request, at });
  };
  const insertChat = (row: ChatMenuRow) => {
    const view = field.current?.view;
    if (!chatTag || !view || composing(view)) return;
    view.dispatch(pickChat(view.state, kinds.chat, row, chatTag.start, chatTagEnd));
    setChatTag(null);
  };

  /** Numbers ended by what was typed from `from` to `to` turn into chips, now or once the list is here. */
  const endTags = (from: number, to: number) => {
    const view = field.current?.view;
    if (!view || !project) return;
    for (let at = from; at < to; at++) {
      const tag = endsTag(view.state.sliceDoc(at, at + 1)) && openTag(view.state, at);
      if (!tag || !/^[1-9]\d*$/.test(tag.query) || tag.query === String(number)) continue;
      if (chatTag?.start !== tag.start) askChats();
      view.dispatch({ effects: holdTag.of(tag.start) });
      noteChats();
    }
    settleTags();
  };
  /** Which numbers wait is known to the field alone: has the page look again. */
  const noteChats = () => setChatList(listed.current && { ...listed.current });
  const settleTags = () => {
    const view = field.current?.view;
    const { rows, unreadable } = listed.current ?? {};
    if (!view || !rows || composing(view)) return;
    // From the last one: a chip moves only what comes after it.
    for (const start of [...view.state.field(chatTags).held].sort((a, b) => b - a)) {
      const count = chipsIn(view.state).length;
      view.dispatch(settleTag(view.state, kinds.chat, rows, start, unreadable));
      const caret = caretAt();
      const made = chipsIn(view.state);
      if (made.length > count && made.some((c) => c.to === caret - 1)) fresh.current = { doc: view.state.doc, caret };
    }
  };

  /** The member a message is addressed to, by any name it answers to, when its CLI lists commands. */
  const commandMember = (name: string): AgentView | undefined => {
    const id = mentionTarget(name);
    return agents.find((a) => a.commands && a.id === id);
  };
  const cmd = parseNativeCommand(words);
  const runner = cmd?.mention ? commandMember(cmd.mention) : undefined;
  // Read from the message as it will be sent: what is shown is what happens.
  const recipientsOf = (priority: boolean) => draftRecipients(body, prefs, agents, follow, running && priority, runner?.id, discussionAutonomy);
  const recipients = recipientsOf(ahead);
  const starts = recipients?.starts && { ...recipients.starts, mode: recipients.starts.role === 'lead' ? ('team' as const) : ('brainstorm' as const) };
  const startsWarning = starts && pickAgain(starts.role, starts.among);

  // `@member /query` at the start, up to the caret: the member's commands. The list is re-read each time it opens.
  const updateSlash = (value: string, caret: number) => {
    const m = COMMAND_QUERY.exec(value.slice(0, caret));
    const member = m && commandMember(m[1]);
    if (!m || !member) return setSlash(null);
    if (slash?.agent !== member.id) post({ type: 'listCommands', agent: member.id, autonomy: access });
    setSlash({ agent: member.id, query: m[2], start: caret - m[2].length - 1 });
    setActive(0);
  };
  // The access changed under an open menu: another access may list other commands (OpenCode's project ones).
  useEffect(() => {
    if (slash && !commands[commandKey(slash.agent, access)]) post({ type: 'listCommands', agent: slash.agent, autonomy: access });
  }, [access]);
  const slashList = slash ? commands[commandKey(slash.agent, access)] : undefined;
  const slashOptions = (() => {
    if (!slash || !slashList?.list) return [];
    const q = slash.query.toLowerCase();
    const hits = slashList.list.filter((o) => o.name.toLowerCase().includes(q));
    // Names that start with what was typed come first.
    return [...hits.filter((o) => o.name.toLowerCase().startsWith(q)), ...hits.filter((o) => !o.name.toLowerCase().startsWith(q))].slice(0, MENU_SIZE);
  })();
  const slashLabel = slash ? (agents.find((a) => a.id === slash.agent)?.label ?? slash.agent) : '';
  // A name the composer couldn't read back would go out as a prompt: offered, but not to pick.
  const blockedReason = (o: NativeCommand, label: string) =>
    o.kind === 'builtin' ? s.commands.builtin(label, o.name) : o.kind === 'reset' ? s.commands.reset(o.name)
      : !commandName(o.name) ? s.commands.unreadableName(label, o.name) : undefined;

  const insertCommand = (o: NativeCommand) => {
    if (!slash || blockedReason(o, slashLabel)) return;
    put(slash.start, caretAt(), `/${o.name} `);
    setSlash(null);
  };

  /** Why `@member /name` can't be sent now; undefined when it can. Nothing unlisted goes out as a prompt. */
  const commandProblem = (member: AgentView, name: string, args: string): string | undefined => {
    const cm = s.commands;
    const listed = commands[commandKey(member.id, access)];
    if (!listed || (!listed.list && !listed.error)) {
      post({ type: 'listCommands', agent: member.id, autonomy: access });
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
    put(mention.start, caretAt(), `@${opt.mention} `);
    setMention(null);
  };

  /** `priority`: "Send ahead" for this message (P01S04); the mode Enter uses is `ahead`. */
  const send = (priority = false) => {
    if (blocked) return;
    setSendMenu(false);
    if (attaching) return;
    // A slash command needs a member to run it; `@Gemini /x` and other members without a list stay text.
    if (cmd && !cmd.mention) {
      const example = agents.find((a) => usable(a) && a.commands);
      return setCmdNote(s.commands.pickMember(example && mentionLabel(example.id)));
    }
    if (cmd && runner) {
      const problem = commandProblem(runner, cmd.name, cmd.args);
      if (problem) return setCmdNote(problem);
      // Commands take literal paths as arguments, without the picture list.
      post({ type: 'nativeCommand', text: words.trim(), agent: runner.id, name: cmd.name, args: cmd.args, prefs, chat });
      field.current?.clear();
      setMention(null);
      setSlash(null);
      setChatTag(null);
      return;
    }
    if (!body) return;
    // Alt+Enter sends it the other way, which not everyone may be able to take.
    const to = recipientsOf(priority)?.follow;
    post({ type: 'send', at: Date.now(), text: body, prefs, ...(to && { to }), ...(priority && { priority: true }) });
    if (prefs.mode === 'auto') setFollow(nextFollow(body, agents, follow));
    field.current?.clear();
    setMention(null);
    setSlash(null);
    setChatTag(null);
  };
  const pick = (mode: SendMode) => {
    setPicked(mode);
    post({ type: 'sendMode', mode });
    setSendMenu(false);
    focusInput();
  };

  /** Not called while an input method is composing. True when the key is taken. */
  const onKey = (e: KeyboardEvent): boolean => {
    const view = field.current!.view;
    const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
    const { empty, head } = view.state.selection.main;
    if (e.key === 'Backspace' && plain && empty && fresh.current?.doc === view.state.doc && fresh.current.caret === head) return undo(view);
    if (slash && slashOptions.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : slashOptions.length - 1)) % slashOptions.length);
        return true;
      }
      const picked = slashOptions[Math.min(active, slashOptions.length - 1)];
      // Enter on a name typed out in full sends it; otherwise Enter and Tab complete the highlighted one.
      const typed = e.key === 'Enter' && picked.name === slash.query;
      if (((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') && !typed) {
        insertCommand(picked);
        return true;
      }
    }
    if (slash && e.key === 'Escape') {
      setSlash(null);
      return true;
    }
    // Give the open mention menu first use of Tab and Enter so completing a name keeps the draft.
    if (mention && options.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
        return true;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        insertMention(options[active]);
        return true;
      }
      if (e.key === 'Escape') {
        setMention(null);
        return true;
      }
    }
    if (chatRows.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const down = e.key === 'ArrowDown';
        const next = down ? chatAt + 1 : Math.max(chatAt, 0) + chatRows.length - 1;
        pointed.current = false;
        setActive(next % chatRows.length);
        return true;
      }
      // Enter takes what is highlighted, also after a number: "ask #2" must not go out half written. Esc keeps the text.
      if ((e.key === 'Tab' || (e.key === 'Enter' && !e.altKey)) && !e.shiftKey && chatRows[chatAt]) {
        insertChat(chatRows[chatAt]);
        return true;
      }
    }
    const unknown = chatsUnknown();
    if (e.key === 'Escape' && (chatRows.length || unknown)) {
      view.dispatch({ effects: [...(chatTag ? [chatTag.start] : []), ...(canPick ? [] : waiting())].map((at) => keepTag.of(at)) });
      setChatTag(null);
      noteChats();
      return true;
    }
    if (e.key === 'Tab' && !e.shiftKey && chatTag && (chatRows.length || unknown)) return true;
    // Not remembered either: once the list is here, the user looks at it and presses again.
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && unknown) return true;
    // Emptying a draft by holding the key down doesn't count: a press of its own does.
    if (e.key === 'Backspace' && !text && !e.repeat && follow.length) {
      setFollow([]);
      return true;
    }
    if (offer && acceptsSuggestion(e)) {
      // The caret ends up after it, so the CEO can edit before sending.
      put(0, 0, offer);
      return true;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      // Alt+Enter: the other mode, for this message only.
      send(e.altKey ? !ahead : ahead);
      return true;
    }
    if (e.key === 'Escape' && running && !stopping) stop();
    return false;
  };

  const hintText = offer ?? (prefs.mode === 'auto' ? c.autoPlaceholder(agents.filter(usable).map((a) => `@${mentionLabel(a.id)}`)) : c.placeholders[prefs.mode]);
  const hint: Hint = { text: hintText, drawn: !!offer };
  latest.current = {
    change(update) {
      const { state, view } = update;
      for (const w of pendingFiles.current) w.at = update.changes.mapPos(w.at, -1);
      const now = { text: state.doc.toString(), chips: chipsIn(state) };
      for (const c of now.chips) if (c.kind === 'file') known.add(c.key);
      if (!byUser(update)) {
        setDraft(now);
        // It moved the caret, and maybe the tag.
        setChatTag(null);
        return;
      }
      const caret = state.selection.main.head;
      // At once: the next key may come before React would have rendered this one.
      flushSync(() => {
        setDraft(now);
        setCmdNote('');
        setStopNote(note => note?.state === 'pending' || note?.state === 'unresponsive' ? undefined : note);
        updateMention(now.text, caret, chipBefore(now.chips, caret));
        // An undone chip is back to the text it came from: that is no one typing it.
        if (did(update, 'undo', 'redo')) setChatTag(null);
        // The menu stays as it is until the input method is done.
        else if (!composing(view)) updateChatTag();
      });
      const typed = typedAt(update);
      if (typed !== undefined && !composing(view)) endTags(typed, typed + 1);
    },
    // The menu is for the tag being typed: a caret moved away from it closes the menu.
    move(update) {
      fresh.current = undefined;
      if (chatTag && !composing(update.view) && update.state.selection.main.from !== chatTagEnd) setChatTag(null);
    },
    composed(from) {
      const view = field.current!.view;
      const to = caretAt();
      if (!composing(view)) flushSync(updateChatTag);
      endTags(from, to);
      flushFiles();
    },
    key: onKey,
    paste(event) {
      // A screenshot or a copied file. Text copied from an office app also carries a picture of itself: keep the text.
      const data = event.clipboardData;
      if (!data?.files.length || data.getData('text/plain') || !attach(data, reserve)) return false;
      return true;
    },
    takesDrop: carriesFiles,
    blur: () =>
      void setTimeout(() => {
        // Back in the input already: a menu open now was opened since.
        if (field.current?.view.hasFocus) return;
        setMention(null);
        setSlash(null);
        setChatTag(null);
      }, 100),
  };
  useLayoutEffect(() => {
    const made = createDraftField(area.current!, { text, chips }, hint, kinds, () => latest.current!, chatTags);
    field.current = made;
    // A saved chip that doesn't match the text is not one.
    for (const c of attached(chipsIn(made.view.state))) known.add(c.key);
    setDraft({ text: made.view.state.doc.toString(), chips: chipsIn(made.view.state) });
    return () => made.view.destroy();
  }, []);
  useLayoutEffect(() => field.current?.hint(hint), [hint.text, hint.drawn]);

  return (
    <div className="composer">
      <div className="bar-inner">
      {pending}
      {above}

      {note && (
        <div className="composer-note">
          <i className="codicon codicon-info" />
          <span>{c.chatMissing}</span>
        </div>
      )}

      {attachments.length > 0 && (
        <div className="attachments">
          {attachments.map(({ key, label }) => (
            <AttachmentChip key={key} path={key} label={label} onRemove={() => removeFile(key)} />
          ))}
        </div>
      )}

      {stopNote && (
        <div className="composer-note chat-stop-note" role="status">
          <i className="codicon codicon-info" />
          <span>{c.chatStop[stopNote.state](stopNote.number)}</span>
        </div>
      )}
      {cmdNote && (
        <div className="composer-note">
          <i className="codicon codicon-warning" />
          <span>{cmdNote}</span>
        </div>
      )}

      <div className={cx('input-wrap', prefs.mode !== 'auto' && prefs.mode, dragging && 'dragging')}>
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
                  <span className={cx('avatar', 'small', `agent-${o.id}`)}>
                    <AvatarFace agent={o.id as AgentId} />
                  </span>
                )}
                <span className="mention-label">@{o.mention}</span>
                <span className="mention-hint">{o.hint}</span>
              </button>
            ))}
          </div>
        )}
        {chatRows.length > 0 && !chatNote && (
          <div className="mention-menu command-menu chat-menu" role="listbox" aria-label={c.chatsLabel} ref={chatMenu} onMouseDown={(e) => e.preventDefault()}>
            {chatRows.map((r, i) => (
              <div key={r.number} className="chat-menu-row">
                <button
                  role="option"
                  aria-selected={i === chatAt}
                  className={cx('mention-option', i === chatAt && 'active', i > 0 && r.state === 'closed' && chatRows[i - 1].state !== 'closed' && 'apart')}
                  title={r.name}
                  onMouseDown={() => insertChat(r)}
                  onMouseMove={() => {
                    if (!mouse.current.moved) return;
                    pointed.current = true;
                    setActive(i);
                  }}
                >
                  <ChatNumber number={r.number} />
                  <span className="mention-label">{r.name}</span>
                  <span className="mention-hint">{c.chatStates[r.state]}</span>
                </button>
                {r.state === 'running' && (
                  <button type="button" className="chat-stop" title={c.chatStop.label(r.number)}
                    aria-label={c.chatStop.label(r.number)} onClick={() => stopChat(r)}>■</button>
                )}
              </div>
            ))}
          </div>
        )}
        {chatNote && (
          <div className="mention-menu chat-note" role="status" onMouseDown={(e) => e.preventDefault()}>
            {chatNote}
          </div>
        )}
        {recipients && (
          <div className="recipients">
            {starts && (
              <span className="starts" title={startsWarning ?? c.modes[starts.mode].title}>
                <span className={cx('starts-mode', starts.mode)}>
                  <i className={`codicon codicon-${MODES.find((m) => m.id === starts.mode)!.icon}`} />
                  {c.modes[starts.mode].label}
                </span>
                {c.roles[starts.role]} {starts.agent ? <Recipient id={starts.agent} /> : <b>{c.roleAuto}</b>}
                {startsWarning && <i className="codicon codicon-warning" />}
              </span>
            )}
            {recipients.alone ? (
              <span>{c.recipient.alone(agentName(recipients.groups[0].agents[0]))}</span>
            ) : !recipients.groups.length ? (
              !starts && <span>{c.recipient.router}</span>
            ) : (
              recipients.groups.map((g) => (
                <span key={g.how} data-how={g.how}>
                  {c.recipient[g.how]} {g.agents.map((id) => <Recipient key={id} id={id} />)}
                </span>
              ))
            )}
            {recipients.held && (
              <button className="icon-button subtle" title={c.recipient.back} onClick={() => { setFollow([]); focusInput(); }}>
                <i className="codicon codicon-close" />
              </button>
            )}
          </div>
        )}
        <div className={cx('input-field', offer && 'offering')}>
          {/* A placeholder can't be clamped to two lines, so the suggestion is drawn over the empty field. */}
          {offer && (
            <div className="suggestion-ghost" aria-hidden="true">
              {offer}
            </div>
          )}
          <div className="draft" ref={area} />
        </div>
        <div className="input-actions">
          {offer && (
            <kbd className="suggestion-key" title={c.suggestionHint}>
              Tab
            </kbd>
          )}
          {running && (
            <button className="icon-button stop" title={stopping ? t().message.stopping : c.stopAll} disabled={stopping} onClick={stop}>
              <i className={stopping ? 'codicon codicon-loading codicon-modifier-spin' : 'codicon codicon-debug-stop'} />
            </button>
          )}
          <div className={cx('send-split', sendMenu && 'open')} ref={sendWrap}>
            <button
              className={cx('send-button', ahead && 'ahead')}
              title={ahead ? c.sendAheadNow : running ? c.queue : c.send}
              disabled={blocked || !text.trim() || attaching > 0}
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
                    onClick={() => pick(k === 'priority' ? 'steer' : 'queue')}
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
        <Picker
          icon={(MODES.find((m) => m.id === prefs.mode) ?? MODES[0]).icon}
          value={prefs.mode}
          options={MODES.map(({ id }) => ({ id, ...(id === 'auto' ? autoMode : c.modes[id]) }))}
          onChange={(mode) => onPrefs({ ...prefs, mode }, 'mode')}
          label={c.mode}
          aside={(mode) => <RolePicker role={ROLE_OF_MODE[mode]} agents={agents} prefs={prefs} discussion={discussionAutonomy ?? 'readonly'} onPrefs={onPrefs} />}
          warn={roleWarning}
        />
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
          icon={access === 'readonly' ? 'lock' : access === 'full' ? 'warning' : 'edit'}
          value={access}
          options={AUTONOMY.map((id) => ({ id, ...c.autonomy[id] }))}
          onChange={(autonomy) => (brainstorm ? post({ type: 'discussionAutonomy', autonomy }) : onPrefs({ ...prefs, autonomy }))}
          label={brainstorm ? c.discussionAccess : c.access}
          danger={access === 'full'}
        />
        <MembersPicker agents={agents} prefs={prefs} onPrefs={onPrefs} />
      </div>
      </div>
    </div>
  );
});

/** A file attached to the draft: a small picture for an image, the name, and a button to take it off. A click opens the file. */
function AttachmentChip({ path, label, onRemove }: { path: string; label: string; onRemove: () => void }) {
  const image = IMAGE_FILE.test(path);
  const preview = usePreview(image ? path : undefined);
  return (
    <span className="attachment" title={path}>
      <button className="attachment-open" onClick={() => post({ type: 'openFile', path, exact: true })}>
        {preview ? (
          <img src={preview.src} alt="" />
        ) : (
          <i className={cx('codicon', image || isMedia(path) ? 'codicon-file-media' : 'codicon-file')} />
        )}
        <span className="attachment-name">{label}</span>
        {preview && <span className="attachment-size">{preview.width}×{preview.height}</span>}
      </button>
      <button className="icon-button subtle" title={t().composer.detach} onClick={onRemove}>
        <i className="codicon codicon-close" />
      </button>
    </span>
  );
}

/** Compact toolbar picker; the menu opens upwards and explains each option. */
function Picker<T extends string>({
  icon,
  value,
  options,
  onChange,
  label,
  danger,
  aside,
  warn,
}: {
  icon: string;
  value: T;
  options: { id: T; label: string; title: string }[];
  onChange: (v: T) => void;
  label: string;
  danger?: boolean;
  /** A control on the right of an option, its own button (P01S08: the role picked for that mode). */
  aside?: (id: T) => ReactNode;
  /** Shown on the closed button: something about the current option needs the CEO. */
  warn?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const current = options.find((o) => o.id === value) ?? options[0];

  // The toolbar wraps, so a button can end up near either edge: move its menu back inside the panel.
  useLayoutEffect(() => {
    if (!open || !menu.current) return;
    const { left, right } = menu.current.getBoundingClientRect();
    const shift = Math.max(8 - left, Math.min(0, window.innerWidth - 8 - right));
    menu.current.style.translate = `${shift}px`;
  }, [open]);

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
    <div className={cx('picker', danger && 'danger', warn && 'warn', open && 'open')} ref={ref}>
      <button
        className="picker-button"
        title={`${label}: ${current.title}${warn ? `\n${warn}` : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <i className={`codicon codicon-${icon}`} />
        {current.label}
        {warn && <i className="codicon codicon-warning" />}
        <i className="codicon codicon-chevron-down chevron" />
      </button>
      {open && (
        <div className="picker-menu" role="listbox" aria-label={label} onKeyDown={onMenuKey} ref={menu}>
          <div className="picker-title">{label}</div>
          {options.map((o) => {
            const option = (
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
            );
            const extra = aside?.(o.id);
            return extra ? (
              <div key={o.id} className="picker-row">
                {option}
                {extra}
              </div>
            ) : (
              option
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Arrow keys in a picker's menu: up and down move between the options, right and left between an option and the
 * control on its right (P01S08).
 */
function onMenuKey(e: ReactKeyboardEvent<HTMLDivElement>): void {
  const at = e.target as HTMLElement;
  const rows = [...e.currentTarget.children].filter((el): el is HTMLElement => el.matches('.picker-option, .picker-row'));
  const row = rows.find((r) => r === at || r.contains(at));
  if (!row) return;
  const optionOf = (r: HTMLElement) => (r.matches('.picker-option') ? r : r.querySelector<HTMLElement>('.picker-option'));
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const next = rows[(rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length];
    optionOf(next)?.focus();
  } else if (e.key === 'ArrowRight' && at.matches('.picker-option')) {
    [...row.querySelectorAll<HTMLElement>('button')].find((b) => b !== at)?.focus();
  } else if (e.key === 'ArrowLeft' && !at.matches('.picker-option')) {
    optionOf(row)?.focus();
  }
}
