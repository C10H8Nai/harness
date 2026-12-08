import type { AgentId, AgentLimits, ContextUsage, LimitWindow } from '../core/types';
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
