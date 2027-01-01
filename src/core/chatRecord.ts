import { prompts } from './prompts';
import { visibleBody } from './historySearch';
import { isFileRef } from './paths';
import type { AgentId, ChatMessage, Conversation } from './types';

export interface ChatPeer {
  number: number;
  name: string;
  speakers: AgentId[];
  near?: AgentId[];
  nearOwner?: AgentId;
}
export interface ChatRecord {
  text: string;
  until?: number;
  from?: number;
  omitted: boolean;
}
export type ChatRead = { status: 'self' | 'unreachable' | 'unreadable' } | (ChatPeer & {
  status: 'ok';
  record: ChatRecord;
  state?: 'closed' | 'old';
  busy: AgentId[];
});

const LIMIT = 24_000;
const GAP = '…（已略去部分中間回覆）';
const CUT = '…（中間已略去）';
const time = (m: ChatMessage) => m.endedAt ?? m.createdAt;

/** A public utterance counts even when the run subsequently failed. A reader on another page never counts. */
export function chatSpeakers(chat: Pick<Conversation, 'messages'>): AgentId[] {
  const speakers = new Map<AgentId, number>();
  for (const m of chat.messages) {
    if (m.role !== 'agent' || !m.agent || m.status === 'streaming' || m.status === 'routing') continue;
    const card = m.questions?.some(c => !c.member?.chat && c.questions.some(q => !q.secret));
    if (!card && !hasText(m)) continue;
    // Prefer completed replies, even if a stopped run left some visible words more recently.
    const at = m.status === 'done' ? time(m) : -Infinity;
    if (at >= (speakers.get(m.agent) ?? -Infinity)) {
      speakers.delete(m.agent);
      speakers.set(m.agent, at);
    }
  }
  return [...speakers].reverse().sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

function hasText(m: ChatMessage): boolean {
  for (const [, part] of visibleBody(m)) if (part.trim()) return true;
  return false;
}

// Non-media attachments also form a trailing paragraph of bare paths in the composer.
// Keep inline references in the user's actual instructions.
function userText(text: string): string {
  const boundary = text.lastIndexOf('\n\n');
  const last = text.slice(boundary < 0 ? 0 : boundary + 2);
  if (!last.startsWith('`')) return text;
  const paths = last.split('\n').every(line => {
    const match = /^`([^`]+)`$/.exec(line);
    return match && (isFileRef(match[1]) || /^\.harness[\\/]attachments[\\/]/.test(match[1]));
  });
  return paths ? (boundary < 0 ? '' : text.slice(0, boundary)) : text;
}

// Adapters also report non-file tools like TodoWrite, whose details must not enter the record.
const FILE_TOOL = /^(?:Edit|MultiEdit|NotebookEdit|Write|write_file|write_to_file|(?:multi_)?replace_file_content|edit_file)$/i;

function content(m: ChatMessage): string {
  const parts: string[] = [];
  if (m.status === 'done') {
    for (const [, part] of visibleBody(m)) {
      const text = m.role === 'user' && !m.job ? userText(part) : part;
      if (text.trim()) parts.push(text);
    }
    if (m.role === 'agent') {
      const files = new Set<string>();
      for (const p of m.parts) {
        if (p.type !== 'tool' || p.status !== 'ok' || !FILE_TOOL.test(p.name) || !p.detail || p.detail.startsWith('{')) continue;
        // A single Codex file-change event can name several files.
        for (const path of p.detail.split(', ')) {
          files.add(path);
          if (files.size === 12) break;
        }
        if (files.size === 12) break;
      }
      if (files.size) parts.push('Files: ' + [...files].join(', '));
    }
  }
  // The card has its own delivery status. Never serialize a whole form, even when one answer is public.
  for (const c of m.questions ?? []) {
    if (c.member?.chat || c.status !== 'answered') continue;
    for (const q of c.questions) {
      if (q.secret) continue;
      const a = c.answers?.[q.id];
      if (!a) continue;
      const labels = q.options.filter(o => a.options.includes(o.id)).map(o => o.label);
      parts.push(q.prompt + '\n→ ' + [...labels, a.text].filter(Boolean).join(' '));
    }
  }
  return parts.join('\n');
}

interface Line { at: number; order: number; header: string; body: string }
interface Round { start: number; users: Line[]; replies: Line[] }
const length = (line: Line) => line.header.length + line.body.length + 1; // Includes the separator.
const cost = (lines: Line[]) => lines.reduce((n, l) => n + length(l), 0);

function line(m: ChatMessage, body: string, order: number): Line {
  const at = time(m);
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
  return { at, order, header: `[${stamp} ${m.job ? prompts().jobSource('#' + m.job.number + ' ' + m.job.name) : m.role === 'user' ? 'user' : m.agent}] `, body };
}

/** Truncate only the body. Never split a surrogate pair at either cut. */
function shorten(l: Line, budget: number): Line {
  if (length(l) <= budget) return l;
  const keep = budget - l.header.length - 1 - CUT.length;
  const head = l.body.slice(0, Math.ceil(keep / 2)).replace(/[\ud800-\udbff]$/, '');
  const tail = l.body.slice(l.body.length - Math.floor(keep / 2)).replace(/^[\udc00-\udfff]/, '');
  return { ...l, body: head + CUT + tail };
}

function fitLatest(round: Round, budget: number): Line[] {
  const last = round.replies.at(-1);
  const result: Line[] = [];
  const users = cost(round.users);
  if (last) {
    const reply = shorten(last, Math.max(Math.ceil(budget / 2), budget - users));
    result.push(reply);
    budget -= length(reply);
  }
  for (let i = round.users.length - 1; i >= 0; i--) {
    const user = round.users[i];
    if (budget < Math.min(length(user), user.header.length + CUT.length + 3)) break;
    const part = shorten(user, budget);
    result.push(part);
    budget -= length(part);
  }
  return result.reverse();
}

/** Record only material that reached the transcript, never queued follow-ups or the live orchestrator. */
export function chatRecord(chat: Pick<Conversation, 'messages'>): ChatRecord {
  const rounds: Round[] = [];
  for (const [order, m] of chat.messages.entries()) {
    if (m.role === 'system' || (m.role === 'agent' && !m.agent)) continue;
    if (!rounds.length || (m.role === 'user' && !m.steered?.length)) {
      rounds.push({ start: m.createdAt, users: [], replies: [] });
    }
    const r = rounds.at(-1)!;
    const body = content(m);
    if (body) (m.role === 'user' ? r.users : r.replies).push(line(m, body, order));
  }

  // Budget one trailing newline per entry and remove the final one when rendering.
  let left = LIMIT + 1;
  let first = rounds.length;
  let clipped = false;
  const kept: Line[] = [];
  const extras: Line[][] = [];
  const byTime = (a: Line, b: Line) => a.at - b.at || a.order - b.order;
  for (let i = rounds.length - 1; i >= 0; i--) {
    const r = rounds[i];
    r.replies.sort(byTime);
    const middle = r.replies.slice(0, -1);
    const skeleton = r.users.concat(r.replies.slice(-1));
    const needed = cost(skeleton) + (middle.length ? GAP.length + 1 : 0);
    if (needed > left && first < rounds.length) break;
    first = i;
    if (middle.length) extras.push(middle);
    if (needed > left) {
      kept.push(...fitLatest(r, left - (middle.length ? GAP.length + 1 : 0)));
      clipped = true;
      left = 0;
      break;
    }
    kept.push(...skeleton);
    left -= needed;
  }

  // Reserve a gap per affected round, refunding it as soon as its last missing reply fits.
  let stop = clipped;
  let omitted = clipped || first > 0;
  for (const middle of extras) {
    while (!stop && middle.length) {
      const candidate = middle.at(-1)!;
      const n = length(candidate) - (middle.length === 1 ? GAP.length + 1 : 0);
      if (n > left) { stop = true; break; }
      kept.push(middle.pop()!);
      left -= n;
    }
    if (middle.length) omitted = true;
  }
  const until = kept.reduce<number | undefined>((end, l) => Math.max(end ?? l.at, l.at), undefined);
  for (const missing of extras) {
    if (missing.length) kept.push({ ...missing[0], header: '', body: GAP });
  }
  const text = kept.sort(byTime).map(l => l.header + l.body).join('\n');
  return { text, until, omitted, ...(first > 0 && { from: rounds[first].start }) };
}
