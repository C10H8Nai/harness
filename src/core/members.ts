import { AGENT_IDS, type AgentId, type AgentView, type Prefs } from './types';

/**
 * Each chat may work with some of the agents only (`Prefs.agents`). Without a pick it works with everyone, as before
 * members existed. The settings still decide which agents may work at all: a chat only narrows that down.
 */

/** A chat's pick of agents as stored: a non-empty list of known ids, each once. */
export function validMembers(value: unknown): value is AgentId[] {
  return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length
    && value.every((id) => AGENT_IDS.some((agent) => agent === id));
}

/** Prefs without a malformed pick of agents (the chat then works with everyone); everything else stays. */
export function withValidMembers<T extends Partial<Prefs>>(prefs: T): T {
  if (prefs.agents === undefined || validMembers(prefs.agents)) return prefs;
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
  const picked: readonly AgentId[] = prefs.agents ?? AGENT_IDS;
  if (!picked.includes(id)) return pickMembers(prefs, [...picked, id]);
  const rest = picked.filter((x) => x !== id);
  return agents.some((a) => rest.includes(a.id) && a.installed && a.enabled) ? pickMembers(prefs, rest) : undefined;
}

/** The chat works with `ids`; picking everyone drops the list, so the prefs look as they did before members existed. */
export function pickMembers(prefs: Prefs, ids: readonly AgentId[]): Prefs {
  const { agents: _, ...rest } = prefs;
  const agents = AGENT_IDS.filter((id) => ids.includes(id));
  return agents.length === AGENT_IDS.length ? rest : { ...rest, agents };
}
