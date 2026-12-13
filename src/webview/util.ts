import type { AgentId, AgentLimits, ChatMessage, ContextUsage, Followup, LimitWindow, Part, QueuedView } from '../core/types';
import { formatReset, formatTokens, t } from '../i18n';

export { formatDuration, formatTokens } from '../i18n';

/** Avatar initials. */
export const AGENT_SHORT: Record<AgentId, string> = { claude: 'Cl', codex: 'Cx', gemini: 'Gm' };

export function relativeTime(ts: number, now = Date.now()): string {
  const { time, dateLocale } = t();
  const diff = now - ts;
  if (diff < 60_000) return time.justNow;
  if (diff < 3_600_000) return time.minutesAgo(Math.floor(diff / 60_000));
  const d = new Date(ts);
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString(dateLocale, { hour: '2-digit', minute: '2-digit' });
  const yesterday = new Date(now - 86_400_000);
  if (d.toDateString() === yesterday.toDateString()) return time.yesterday;
  return d.toLocaleDateString(dateLocale, { day: 'numeric', month: 'short' });
}

/** When a message was written, for its corner: the time today, with the date before that; `full` for the tooltip. */
export function messageTime(ts: number, now = Date.now()): { short: string; full: string } {
  const { dateLocale } = t();
  const d = new Date(ts);
  const time = d.toLocaleTimeString(dateLocale, { hour: '2-digit', minute: '2-digit' });
  const today = d.toDateString() === new Date(now).toDateString();
  const short = today ? time : `${d.toLocaleDateString(dateLocale, { month: 'numeric', day: 'numeric' })} ${time}`;
  return { short, full: d.toLocaleString(dateLocale) };
}

/** A window whose reset time has passed is effectively empty again. */
export function liveWindow(w?: LimitWindow | null): LimitWindow | undefined {
  if (!w) return undefined;
  if (w.resetsAt && w.resetsAt * 1000 < Date.now()) return { usedPercent: 0 };
  return w;
}

export function limitLevel(pct: number): 'ok' | 'warn' | 'high' {
  return pct >= 85 ? 'high' : pct >= 70 ? 'warn' : 'ok';
}

export function limitsTooltip(l?: AgentLimits): string {
  const { limits } = t();
  if (!l) return limits.notYet;
  const part = (name: string, w?: LimitWindow | null) => {
    if (w === null) return limits.noWindow(name);
    const live = liveWindow(w);
    if (!live) return limits.noData(name);
    const reset = live === w && w.resetsAt ? ` (${formatReset(w.resetsAt)})` : '';
    return `${limits.left(name, Math.round(100 - live.usedPercent))}${reset}`;
  };
  return [part(limits.fiveHours, l.fiveHour), part(limits.week, l.weekly), limits.updated(relativeTime(l.updatedAt))].join('\n');
}

const TOOL_ICONS: [RegExp, string][] = [
  [/^(read|view)/i, 'file'],
  [/(edit|write|patch|notebook)/i, 'edit'],
  [/(bash|shell|command|exec)/i, 'terminal'],
  [/(grep|glob|search|find)/i, 'search'],
  [/web/i, 'globe'],
  [/(task|agent)/i, 'person'],
  [/(todo|plan)/i, 'checklist'],
];

export function toolIcon(name: string): string {
  if (/websearch|webfetch/i.test(name)) return 'globe';
  return TOOL_ICONS.find(([re]) => re.test(name))?.[1] ?? 'tools';
}

export const isFileTool = (name: string) => /^(read|edit|write|multiedit|notebookedit)$/i.test(name);

/** A member's context in this chat (P01S12): used / window, with the share when both are known; an estimate says so, an unknown is a dash. */
export function contextText(c?: ContextUsage): string {
  const a = t().agents;
  const used = c?.used === undefined ? '—' : c.estimated ? a.contextEstimate(formatTokens(c.used)) : formatTokens(c.used);
  const share = c?.used !== undefined && c.limit ? ` · ${Math.round((c.used / c.limit) * 100)}%` : '';
  return `${used} / ${c?.limit ? formatTokens(c.limit) : '—'}${share}`;
}

export function cx(...names: (string | false | undefined | null)[]): string {
  return names.filter(Boolean).join(' ');
}

/**
 * Where a card's menu starts, from the left edge of the box it is positioned in (`originLeft`, the card's own unless
 * given): under the card when it fits, else lined up with the card's right edge, and never past the view's left edge.
 * A narrow side bar wraps the cards, so the last card may sit at the left and a fixed side would push the menu out of
 * sight.
 */
export function menuLeft(card: { left: number; width: number }, menuWidth: number, viewWidth: number, margin = 4, originLeft = card.left): number {
  const left = card.left + menuWidth > viewWidth - margin ? card.width - menuWidth : 0;
  return card.left - originLeft + Math.max(left, margin - card.left);
}

/** A stretch of a run between the CEO messages it took in (P01S04C06), after `before`: those messages, by ID. */
export interface RunPiece {
  before: string[];
  order?: number;
  card?: string;
  parts: Part[];
}

/**
 * A run cut where it took in the CEO's messages. An empty stretch (two messages taken in a row, or one taken before any
 * output) isn't shown: its messages move on to the next stretch. The last one always stays, as it carries the status.
 */
export function runPieces(m: Pick<ChatMessage, 'parts' | 'splits' | 'questionCuts'>): RunPiece[] {
  const pieces: RunPiece[] = [];
  const before: string[] = [];
  const steers = [...(m.splits ?? [])].sort((a, b) => a.at - b.at);
  let from = 0, steer = 0, order = 0;
  const emit = (at: number, card?: string) => {
    if (at > from || card) {
      pieces.push({ before: before.splice(0), parts: m.parts.slice(from, at), ...(card && { card }), ...(order && { order }) });
    }
    from = at;
  };
  // A steer and several questions can share one part boundary. Replay their original order.
  const take = (count: number) => {
    while (steer < count && steer < steers.length) {
      const cut = steers[steer++];
      emit(cut.at);
      before.push(cut.message);
    }
  };
  for (const cut of m.questionCuts ?? []) {
    take(cut.steers);
    emit(cut.at, cut.card);
    before.push(cut.after);
    order = cut.order;
  }
  const trailingSteer = steer < steers.length;
  take(steers.length);
  emit(m.parts.length);
  // An exchange can end on its card. Do not create an empty copy of the work just for the footer.
  if (!pieces.length || (before.length && trailingSteer)) pieces.push({ before, parts: [], ...(order && { order }) });
  return pieces;
}

/**
 * The input after a draft is added: the user's text stays exactly as typed (trailing spaces, indentation, blank lines
 * included), and the draft starts its own paragraph after it.
 */
export function appendDraft(text: string, draft: string): string {
  if (!text) return draft;
  const gap = text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return text + gap + draft;
}

/** One stretch of a run cut by the CEO messages it took in (P01S04C06). */
export interface Piece {
  parts: Part[];
  card?: string;
  /** Carries the head: badge, model, routing. */
  first: boolean;
  /** Carries the status and the footer. */
  last: boolean;
}

interface MessageRow {
  key: string;
  message: ChatMessage;
  index: number;
  piece?: Piece;
}

// Each webview update replaces changed messages. Reuse the pieces of unchanged runs for memoized views.
const stretches = new WeakMap<ChatMessage, { before: string[]; piece: Piece; order: number }[]>();

function messageStretches(m: ChatMessage) {
  const saved = stretches.get(m);
  if (saved) return saved;
  const rows = runPieces(m).map(({ before, parts, order = 0, card }, k, all) => ({
    before, order, piece: { parts, card, first: k === 0, last: k === all.length - 1 },
  }));
  stretches.set(m, rows);
  return rows;
}

/** Leave user messages in the transcript. Move only the output after a cut, never an intervening side reply. */
export function messageRows(messages: readonly ChatMessage[]): MessageRow[] {
  const positions = new Map<string, number>();
  const after = new Map<number, { row: MessageRow; order: number }[]>();
  const rows: MessageRow[] = [];
  messages.forEach((m, i) => positions.set(m.id, i));
  messages.forEach((message, index) => {
    if (message.role !== 'agent' || (!message.splits?.length && !message.questionCuts?.length)) {
      rows.push({ key: message.id, message, index });
    } else {
      // Multiple recipients share one bubble. Even if they read copies out of order, each run stays in order.
      let anchor = index;
      for (const [k, { before, piece, order }] of messageStretches(message).entries()) {
        for (const id of before) anchor = Math.max(anchor, positions.get(id) ?? index);
        const row = { key: k ? message.id + ':' + k : message.id, message, index, piece };
        if (anchor === index && !order) rows.push(row);
        else {
          const group = after.get(anchor) ?? [];
          group.push({ row, order });
          after.set(anchor, group);
        }
      }
    }
    const continuations = after.get(index);
    if (continuations) for (const { row } of continuations.sort((a, b) => a.order - b.order)) rows.push(row);
  });
  return rows;
}

type PendingGuide = { kind: 'guide'; id: string; text: string; copies: Followup[]; locked: boolean; unconfirmed: boolean };
export type PendingRow = PendingGuide | (QueuedView & { kind: 'queue' | 'handoff' });

/** The host keeps only unread copies, even when the first reader already put the message in the chat. */
export function pendingRows(followups: Followup[] | undefined, queue: QueuedView[]): PendingRow[] {
  const guides = new Map<string, PendingGuide>();
  for (const f of followups ?? []) {
    if (f.back) continue;
    let row = guides.get(f.id);
    if (!row) {
      row = { kind: 'guide', id: f.id, text: f.text, copies: [], locked: false, unconfirmed: false };
      guides.set(f.id, row);
    }
    row.copies.push(f);
    row.locked ||= !!f.steering;
    row.unconfirmed ||= !!f.unconfirmed;
  }
  const rows: PendingRow[] = [...guides.values()];
  for (const item of queue) rows.push({ ...item, kind: item.handoff ? 'handoff' : 'queue' });
  return rows;
}
