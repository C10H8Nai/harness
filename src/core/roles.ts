import { pickReviewer } from './members';
import { formatReset, t } from '../i18n';
import { spentUntil } from './quota';
import { AGENT_IDS, type AgentId, type AgentLimits, type Autonomy, type Effort, type Mode, type PreferencePick, type Prefs, type Role } from './types';

/**
 * Roles the CEO may hand-pick per chat (P01S08). Each sits next to its mode in the mode menu. A picked agent keeps
 * the role while it can't work: the CEO is asked to pick again, and nobody else takes the work over (2A).
 */
export const ROLE_OF_MODE: Record<Mode, Role> = { auto: 'owner', team: 'lead', brainstorm: 'moderator' };

const known = (id: unknown): id is AgentId => AGENT_IDS.some((agent) => agent === id);

/** Prefs without roles that name unknown agents: each such role turns automatic, the others stay. */
export function withValidRoles<T extends Partial<Prefs>>(prefs: T): T {
  const roles = prefs.roles;
  if (roles === undefined) return prefs;
  const { roles: _, ...rest } = prefs;
  if (!roles || typeof roles !== 'object' || Array.isArray(roles)) return rest as T;
  const kept = Object.fromEntries(
    Object.entries(roles).filter(([role, id]) => Object.values(ROLE_OF_MODE).includes(role as Role) && known(id)),
  );
  return (Object.keys(kept).length ? { ...rest, roles: kept } : rest) as T;
}

/** Phone requests do not inherit the desktop's role picks. */
export function withoutRoles<T extends Partial<Prefs>>(prefs: T): T {
  if (prefs.roles === undefined) return prefs;
  const { roles: _, ...rest } = prefs;
  return rest as T;
}

/** `role` handed to `agent`, or made automatic when undefined; with no role picked, `roles` goes away. */
export function pickRole(prefs: Prefs, role: Role, agent?: AgentId): Prefs {
  const { [role]: _, ...others } = prefs.roles ?? {};
  const roles = agent ? { ...others, [role]: agent } : others;
  const { roles: __, ...rest } = prefs;
  return Object.keys(roles).length ? { ...rest, roles } : rest;
}

/** The agent hand-picked for `role`, or undefined when the role is automatic. */
export function pickedFor(prefs: Pick<Prefs, 'roles'>, role: Role): AgentId | undefined {
  const id = prefs.roles?.[role];
  return known(id) ? id : undefined;
}

/**
 * What `role` works with (P01S32C02 D9): a lead plans read-only and checks the result with the chat's own access, and the
 * only member of a chat (`members`) just answers.
 */
export function roleAccess(role: Role, autonomy: Autonomy, discussion: Autonomy, members: number): Autonomy[] {
  if (role === 'moderator') return [discussion];
  return role === 'lead' && members > 1 ? ['readonly', autonomy] : [autonomy];
}

/** Why the first of these can't be used, as the end of "X ...". `barred`: the member's own reason for one of them. */
export function accessBlocked(access: readonly Autonomy[], barred: (access: Autonomy) => string | undefined): string | undefined {
  for (const a of access) {
    const why = barred(a);
    if (why) return t().notices.roleWhy.access(t().composer.autonomy[a].label, why);
  }
  return undefined;
}

/**
 * Why `agent` can't take its hand-picked role now, or undefined when it can. `available`: the chat's usable members;
 * `excluded`: those left out of the chat; `scope`: the recipients a message sent ahead was limited to, if any;
 * `access`: what `accessBlocked` says.
 */
export function roleBlocked(
  agent: AgentId,
  available: readonly AgentId[],
  excluded: readonly AgentId[],
  limits?: AgentLimits,
  scope?: readonly AgentId[],
  access?: string,
): string | undefined {
  const why = t().notices.roleWhy;
  if (excluded.includes(agent)) return why.notMember;
  if (!available.includes(agent)) return why.unavailable;
  if (access) return access;
  // Spent quota first: a team leaves out members out of quota, and that is the reason worth telling.
  const spent = spentUntil(limits);
  if (spent !== undefined) return why.outOfQuota(formatReset(spent));
  return scope && !scope.includes(agent) ? why.notRecipient : undefined;
}

/** A fresh sidebar chat keeps the sidebar's settings. Its mode, roles and reviewer are the last ones picked anywhere. */
export function sidebarStart(defaults: Prefs, sidebar: Prefs): Prefs {
  const next = { ...withoutRoles(sidebar), mode: defaults.mode, ...(defaults.roles && { roles: defaults.roles }) };
  return pickReviewer(next, defaults.reviewer);
}

/** A choice made by hand in one chat: its settings until then, and the menu that was used. */
export interface PrefsChange {
  before: Prefs;
  picked?: PreferencePick;
}

/**
 * What the next new tab starts from (P01S08). Only what was changed counts: the rest of that chat can be older than a
 * choice made in another tab. Mode, roles and reviewer go by `picked`, as an example prompt switches the mode too.
 * `takes` tells whether a member's model has an effort: choices from two tabs may not fit together.
 */
export function chatDefaults(
  defaults: Prefs, current: Prefs, { before, picked }: PrefsChange,
  takes: (agent: AgentId, model: string, effort: Effort) => boolean = () => true,
): Prefs {
  const { agents: _, models: __, efforts: ___, ...rest } = defaults;
  const agents = current.agents?.join() === before.agents?.join() ? defaults.agents : current.agents;
  const models = changedPins(defaults.models, before.models, current.models);
  const chosen = { ...current.efforts };
  for (const id of AGENT_IDS) {
    // The menu unpins an effort the new model lacks. Nobody chose that, so an effort picked in another tab stays.
    if (current.models?.[id] !== before.models?.[id]) chosen[id] ??= before.efforts?.[id];
  }
  const efforts = changedPins(defaults.efforts, before.efforts, chosen);
  for (const id of AGENT_IDS) {
    const model = models[id], effort = efforts[id];
    if (model && effort && !takes(id, model, effort)) delete efforts[id];
  }
  const next: Prefs = {
    ...rest,
    ...(current.profile !== before.profile && { profile: current.profile }),
    ...(current.autonomy !== before.autonomy && { autonomy: current.autonomy }),
    ...(current.autopilot !== before.autopilot && { autopilot: current.autopilot }),
    ...(agents && { agents }),
    ...(Object.keys(models).length && { models }),
    ...(Object.keys(efforts).length && { efforts }),
  };
  switch (picked) {
    case 'mode': return { ...next, mode: current.mode };
    case 'reviewer': return pickReviewer(next, current.reviewer);
    case 'owner': case 'lead': case 'moderator': return pickRole(next, picked, current.roles?.[picked]);
    default: return next;
  }
}

type Pins<T> = Partial<Record<AgentId, T>>;

/** Each member's pin is a choice of its own; one taken off goes back to automatic. */
function changedPins<T>(defaults?: Pins<T>, before?: Pins<T>, current?: Pins<T>): Pins<T> {
  const pins: Pins<T> = { ...defaults };
  for (const id of AGENT_IDS) {
    if (current?.[id] === before?.[id]) continue;
    if (current?.[id] === undefined) delete pins[id];
    else pins[id] = current[id];
  }
  return pins;
}
