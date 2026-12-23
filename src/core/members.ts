import { formatReset, t } from '../i18n';
import { spentUntil } from './quota';
import { AGENT_IDS, type AgentId, type AgentView, type Prefs } from './types';

/**
 * Each chat may work with some of the agents only (`Prefs.agents`). Without a pick it works with everyone, as before
 * members existed. The settings still decide which agents may work at all: a chat only narrows that down.
 */

/**
 * A chat's pick of agents as stored: known ids, each once. Empty only when every member picked was removed from the
 * settings (`withValidMembers` makes it so).
 */
export function validMembers(value: unknown): value is AgentId[] {
  return Array.isArray(value) && new Set(value).size === value.length
    && value.every((id) => AGENT_IDS.some((agent) => agent === id));
}

/**
 * Prefs with the chat's pick cut down to members still in the roster: one removed from the settings drops out. A
 * malformed pick goes away (the chat then works with everyone, as before members existed). A pick left empty stays
 * empty, now or on a later reload: that chat was kept to members who are gone, so it must not turn to everyone.
 */
export function withValidMembers<T extends Partial<Prefs>>(prefs: T): T {
  const picked = prefs.agents as unknown;
  if (picked === undefined) return prefs;
  const { agents: _, ...rest } = prefs;
  if (!Array.isArray(picked) || new Set(picked).size !== picked.length || !picked.every((id) => typeof id === 'string')) return rest as T;
  return { ...rest, agents: picked.filter((id) => AGENT_IDS.includes(id)) } as T;
}

/** Prefs a new chat starts from: a pick emptied by removed members stays with its own chat, so the new one works with everyone. */
export function withoutEmptyPick<T extends Partial<Prefs>>(prefs: T): T {
  if (prefs.agents?.length !== 0) return prefs;
  const { agents: _, ...rest } = prefs;
  return rest as T;
}

/** Of the agents usable everywhere, the ones this chat works with. */
export function chatMembers(available: AgentId[], prefs: Pick<Prefs, 'agents'>): AgentId[] {
  const picked = prefs.agents;
  return picked ? available.filter((id) => picked.includes(id)) : available;
}

/** May the chat put this agent to work: installed, enabled in the settings and taking part in the chat. */
export function usable(agent: AgentView): boolean {
  return agent.installed && agent.enabled && !agent.excluded;
}

/** The host's agents with the chat's pick applied: the view's own pick may be newer than the host's last state. */
export function withMembers(agents: AgentView[], prefs: Pick<Prefs, 'agents'>): AgentView[] {
  return agents.map((a) => {
    const { excluded: _, ...rest } = a;
    return prefs.agents && !prefs.agents.includes(a.id) ? { ...rest, excluded: true } : rest;
  });
}

/**
 * The prefs after the CEO ticks or unticks `id` in the chat's members; undefined when that isn't allowed: an agent
 * not installed or disabled in the settings can't be picked here, and the last usable member can't be dropped.
 */
export function toggleMember(agents: AgentView[], prefs: Prefs, id: AgentId): Prefs | undefined {
  const agent = agents.find((a) => a.id === id);
  if (!agent?.installed || !agent.enabled) return undefined;
  const shown = agents.map((a) => a.id);
  // A chat with everyone starts from who is listed: a member nobody sees here can't be unticked, and would stay picked.
  const picked: readonly AgentId[] = prefs.agents ?? shown;
  if (!picked.includes(id)) return pickMembers(prefs, [...picked, id], shown);
  const rest = picked.filter((x) => x !== id);
  return agents.some((a) => rest.includes(a.id) && a.installed && a.enabled) ? pickMembers(prefs, rest, shown) : undefined;
}

/** Prefs without a reviewer that isn't a known agent (the chat then reviews automatically); everything else stays. */
export function withValidReviewer<T extends Partial<Prefs>>(prefs: T): T {
  if (prefs.reviewer === undefined || AGENT_IDS.some((id) => id === prefs.reviewer)) return prefs;
  const { reviewer: _, ...rest } = prefs;
  return rest as T;
}

/** The chat's reviewer, or automatic review when undefined. */
export function pickReviewer(prefs: Prefs, reviewer?: AgentId): Prefs {
  const { reviewer: _, ...rest } = prefs;
  return reviewer ? { ...rest, reviewer } : rest;
}

/**
 * Why Review can't start in this chat with `reviewer` (automatic when undefined) on `author`'s work, or undefined when it can: shown
 * at the button, where the CEO is looking, rather than as a notice at the end of the chat.
 */
export function reviewBlocked(agents: AgentView[], reviewer?: AgentId, author?: AgentId): string | undefined {
  const s = t();
  const lacks = (a: AgentView) => s.notices.roleWhy.access(s.composer.autonomy.readonly.label, a.barred?.readonly ?? '');
  if (!reviewer) {
    const here = agents.filter(usable);
    if (here.length < 2) return s.notices.reviewNeedsSecond;
    // The author is never the one: somebody else has to be able to read (P01S32C02 D9).
    return here.some((a) => a.id !== author && !a.barred?.readonly) ? undefined
      : s.notices.nobodyAble(s.composer.autonomy.readonly.label, here.filter((a) => a.barred?.readonly).map((a) => `${a.label} (${a.barred!.readonly})`).join(', '));
  }
  const a = agents.find((x) => x.id === reviewer);
  if (!a) return undefined;
  if (!a.installed) return s.agents.notInstalled;
  if (!a.enabled) return s.agents.disabledInSettings;
  if (a.excluded) return s.agents.notInChat;
  if (a.barred?.readonly) return lacks(a);
  const spent = spentUntil(a.limits);
  return spent === undefined ? undefined : s.notices.reviewerOutOfQuota(a.label, formatReset(spent));
}

/**
 * The chat works with `ids`; picking everyone drops the list, so the prefs look as they did before members existed.
 * Everyone is everyone `shown` in the panel: a built-in member this computer never had can't be ticked.
 */
export function pickMembers(prefs: Prefs, ids: readonly AgentId[], shown: readonly AgentId[] = AGENT_IDS): Prefs {
  const { agents: _, ...rest } = prefs;
  const agents = AGENT_IDS.filter((id) => ids.includes(id));
  return shown.every((id) => agents.includes(id)) ? rest : { ...rest, agents };
}
