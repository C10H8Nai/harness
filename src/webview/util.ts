import { messageRows as orderedRows, messageStretches } from '../core/messageOrder';
import { usable } from '../core/members';
import { exhaustedUntil } from '../core/quota';
import { parseMentions } from '../core/mentions';
import { accessBlocked, pickedFor, roleAccess, roleBlocked } from '../core/roles';
import { manualMembers } from '../core/roster';
import type { AgentId, AgentLimits, AgentView, Autonomy, ChatMessage, ContextUsage, Followup, LimitWindow, Prefs, QueuedView, Subagent } from '../core/types';
import { formatReset, formatTokens, t } from '../i18n';

export { runPieces, type Piece, type RunPiece } from '../core/messageOrder';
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

/** A time on a card about another chat (P01S34 D7): `14:32` today, `12-28 18:05` before that, or the day alone. */
export function recordTime(ts: number, dayOnly = false): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const d = new Date(ts);
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (d.toDateString() === new Date().toDateString()) return time;
  const day = `${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  return dayOnly ? day : `${day} ${time}`;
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
  [/bash|shell|command|exec|^fastsh$/i, 'terminal'],
  [/(grep|glob|search|find)/i, 'search'],
  [/web/i, 'globe'],
  [/(task|agent)/i, 'person'],
  [/(todo|plan)/i, 'checklist'],
  [/image/i, 'file-media'],
];

/**
 * The member's latest batch of sub-agents in this chat (P01S30 D1): those of its newest reply that started any. A reply
 * after it that started none leaves it in place.
 */
export function latestSubagents(messages: ChatMessage[], agent: AgentId): Subagent[] | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.agent === agent && m.subagents?.length) return m.subagents;
  }
  return undefined;
}

/** How long a sub-agent has run or ran (P01S30): none when how it ended is unknown, as no end was seen to time it by. */
export function subagentTime(sub: Subagent, now: number): number | undefined {
  const end = sub.endedAt ?? (sub.status === 'running' ? now : undefined);
  return end === undefined ? undefined : Math.max(0, end - sub.startedAt);
}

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

/**
 * The input after a draft is added: the user's text stays exactly as typed (trailing spaces, indentation, blank lines
 * included), and the draft starts its own paragraph after it.
 */
export function appendDraft(text: string, draft: string): string {
  if (!text) return draft;
  const gap = text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return text + gap + draft;
}

// Each webview update replaces changed messages. Reuse the pieces of unchanged runs for memoized views.
const stretches = new WeakMap<ChatMessage, ReturnType<typeof messageStretches>>();

export function messageRows(messages: readonly ChatMessage[]) {
  return orderedRows(messages, m => {
    const saved = stretches.get(m);
    if (saved) return saved;
    const rows = messageStretches(m);
    stretches.set(m, rows);
    return rows;
  });
}

/** `sentTo`: who may be reading it already, so it can't be taken back (P01S25C03). */
type PendingGuide = { kind: 'guide'; id: string; text: string; copies: Followup[]; sentTo: AgentId[]; unconfirmed: boolean };
export type PendingRow = PendingGuide | (QueuedView & { kind: 'queue' | 'handoff' });

/** The host keeps only unread copies, even when the first reader already put the message in the chat. */
export function pendingRows(followups: Followup[] | undefined, queue: QueuedView[]): PendingRow[] {
  const guides = new Map<string, PendingGuide>();
  for (const f of followups ?? []) {
    if (f.back) continue;
    let row = guides.get(f.id);
    if (!row) {
      row = { kind: 'guide', id: f.id, text: f.text, copies: [], sentTo: [], unconfirmed: false };
      guides.set(f.id, row);
    }
    row.copies.push(f);
    if (f.sent && f.agent) row.sentTo.push(f.agent);
    row.unconfirmed ||= !!f.unconfirmed;
  }
  const rows: PendingRow[] = [...guides.values()];
  for (const item of queue) rows.push({ ...item, kind: item.handoff ? 'handoff' : 'queue' });
  return rows;
}

/**
 * Why the agent picked for a role can't take it now, from what the view knows about the chat's agents. `scope`: the
 * members a draft limits the role to; `access`: what the role works with.
 */
export function pickBlocked(agents: AgentView[], agent: AgentId, scope?: readonly AgentId[], access: readonly Autonomy[] = []): string | undefined {
  const a = agents.find((x) => x.id === agent);
  const available = agents.filter(usable).map((x) => x.id);
  const excluded = agents.filter((x) => x.excluded).map((x) => x.id);
  return roleBlocked(agent, available, excluded, a?.limits, scope, accessBlocked(access, (x) => a?.barred?.[x]));
}

/** Whom a draft goes to as it stands (P01S25C02). No groups: the router chooses. */
export interface DraftRecipients {
  groups: { how: 'to' | 'guide' | 'aside'; agents: AgentId[] }[];
  /** Those named last, who get it because it names nobody. Sent along, so that what was shown is what happens. */
  follow?: AgentId[];
  /** Others than the owner were named last, and the draft names nobody: they can be dropped, also when none can take this one. */
  held?: boolean;
  /** Team mode with one member named, or with only one there: the team doesn't start. */
  alone?: boolean;
  /**
   * Several members start: under a lead who plans, or in a discussion the moderator sums up. `groups` then tells who, when
   * named. `agent`: the one picked for the role; `among`: the members it must be one of, which for a moderator are those
   * the text names, here or not.
   */
  starts?: { role: 'lead' | 'moderator'; agent?: AgentId; among?: AgentId[] };
}

/**
 * Mirrors the host (`Orchestrator.send`, `recipients`). `follow`: the members the user named last in this tab; `guiding`:
 * someone is at work and the message is sent ahead; `command`: the member whose own CLI command the draft is, run by them
 * at once with the chat's permissions; `discussion`: what brainstorms work with. Undefined when nobody gets it, and the
 * host says why, or there is nothing to tell.
 */
export function draftRecipients(
  text: string, prefs: Prefs, agents: AgentView[], follow: readonly AgentId[] = [], guiding = false, command?: AgentId, discussion: Autonomy = 'readonly',
): DraftRecipients | undefined {
  const members = agents.filter(usable);
  const { agents: named, all } = parseMentions(text);
  // Those out of quota sit out, unless nobody would be left. Sent ahead, a message goes to each it calls.
  const healthy = (list: AgentView[]) => {
    const ok = guiding ? [] : list.filter((a) => !exhaustedUntil(a.limits));
    return ok.length ? ok : list;
  };
  const asked = command ? members.filter((a) => a.id === command) : all ? members : members.filter((a) => named.includes(a.id));
  if (!asked.length && named.length) return undefined;
  // Who can work with the access this will have (P01S32C02 D9): sent ahead, someone at work reads it with that work's and
  // anyone else answers read-only. In a team, one who can only read may still plan.
  const talk = prefs.mode === 'brainstorm' || all;
  const team = prefs.mode === 'team' && !all && asked.length !== 1 && members.length > 1;
  const access = talk ? discussion : prefs.autonomy;
  const can = (a: AgentView) => !!command || (guiding ? a.busy || !a.barred?.readonly : !a.barred?.[access] || (team && !a.barred?.readonly));
  // Quota after access: the only one who can work with it is asked, however little is left.
  const able = asked.filter(can);
  const called = (all ? healthy(able) : able).map((a) => a.id);
  if (!members.some(can) || (asked.length && !called.length && (guiding || !talk || all))) return undefined;
  if (prefs.mode !== 'auto') {
    // What is sent ahead, and a CLI command, go to members one by one whatever the mode; "@all" is a discussion in team mode too.
    const role = guiding || command ? undefined : prefs.mode === 'team' && !all ? 'lead' : 'moderator';
    const agent = role && pickedFor(prefs, role);
    const here = (guiding ? members.filter(can) : members).map((a) => a.id);
    // The one named answers whoever leads; otherwise a lead who can't take it holds the message, even with one member here.
    const lead = role === 'lead' && !called.length ? agent : undefined;
    const refused = lead && pickBlocked(agents, lead, undefined, roleAccess('lead', prefs.autonomy, discussion, here.length));
    if (!called.length && here.length && !refused && !(lead && here.length > 1)) {
      // Everyone here waits to be named and nobody is: nobody gets it, unless the lead has a team.
      const ready = members.filter(role === 'lead' && here.length > 1 ? (a) => !a.barred?.readonly : can).map((a) => a.id);
      const waiting = manualMembers(ready, prefs.agents, agents.filter((a) => a.installed && a.enabled).map((a) => a.id));
      if (waiting.length === ready.length) return undefined;
    }
    const one = asked.length ? asked : members;
    if (role === 'lead' && one.length === 1 && !refused) return { groups: [{ how: 'to', agents: one.map((a) => a.id) }], alone: true };
    // Someone has to plan, and someone to carry it out, of those with quota left unless the user named them.
    const crew = asked.length ? asked : healthy(members);
    if (role === 'lead' && !refused && !(crew.some((a) => !a.barred?.readonly) && crew.some((a) => !a.barred?.[access]))) return undefined;
    if (role) {
      // One name doesn't narrow a discussion down: the others join as well.
      const listed = all || asked.length > 1;
      const among = role === 'lead' ? called : all ? [] : named;
      return { groups: listed && called.length ? [{ how: 'to', agents: called }] : [], starts: { role, ...(agent && { agent }), ...(among.length > 1 && { among }) } };
    }
    follow = [];
  }
  const owner = prefs.mode === 'auto' ? pickedFor(prefs, 'owner') : undefined;
  // Who can't work with this access is left out for now, and is back once they can (P01S25C04 D18).
  const last = called.length ? [] : members.filter((a) => follow.includes(a.id) && can(a)).map((a) => a.id);
  const talking = last.length > 1 || last[0] !== owner ? last : [];
  const to = called.length ? called : talking.length || !owner ? talking : [owner];
  const held = !called.length && members.some((a) => a.id !== owner && follow.includes(a.id));
  const busy = (id: AgentId) => !!agents.find((a) => a.id === id)?.busy;
  const groups = guiding && !command
    ? [{ how: 'guide' as const, agents: to.filter(busy) }, { how: 'aside' as const, agents: to.filter((id) => !busy(id)) }]
    : [{ how: 'to' as const, agents: to }];
  return { groups: groups.filter((g) => g.agents.length), ...(talking.length && { follow: talking }), ...(held && { held }) };
}

/**
 * The members to talk to after this message (P01S25C02, C04): those it names, one or several. Calling everyone ends it:
 * that starts a discussion, which each message after it shouldn't.
 */
export function nextFollow(text: string, agents: AgentView[], follow: AgentId[] = []): AgentId[] {
  const { agents: named, all } = parseMentions(text);
  if (all) return [];
  const here = inChat(named, agents);
  return here.length ? here : follow;
}

/** Those of `ids` still in the chat; the same list when nobody has left. */
export function inChat(ids: AgentId[], agents: AgentView[]): AgentId[] {
  const here = ids.filter((id) => agents.some((a) => a.id === id && usable(a)));
  return here.length === ids.length ? ids : here;
}
