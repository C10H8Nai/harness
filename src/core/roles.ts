import { pickReviewer } from './members';
import { formatReset, t } from '../i18n';
import { spentUntil } from './quota';
import { AGENT_IDS, type AgentId, type AgentLimits, type Mode, type PreferencePick, type Prefs, type Role } from './types';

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
 * Why `agent` can't take its hand-picked role now, or undefined when it can. `available`: the chat's usable members;
 * `excluded`: those left out of the chat; `scope`: the recipients a message sent ahead was limited to, if any.
 */
export function roleBlocked(
  agent: AgentId,
  available: readonly AgentId[],
  excluded: readonly AgentId[],
  limits?: AgentLimits,
  scope?: readonly AgentId[],
): string | undefined {
  const why = t().notices.roleWhy;
  if (excluded.includes(agent)) return why.notMember;
  if (!available.includes(agent)) return why.unavailable;
  // Spent quota first: a team leaves out members out of quota, and that is the reason worth telling.
  const spent = spentUntil(limits);
  if (spent !== undefined) return why.outOfQuota(formatReset(spent));
  return scope && !scope.includes(agent) ? why.notRecipient : undefined;
}

/** A send from another tab carries that tab's stale picks. Only a menu action changes the selected field. */
export function chatDefaults(previous: Prefs, current: Prefs, picked?: PreferencePick): Prefs {
  const next = {
    ...withoutRoles(current),
    mode: picked === 'mode' ? current.mode : previous.mode,
    ...(previous.roles && { roles: previous.roles }),
  };
  const base = pickReviewer(next, picked === 'reviewer' ? current.reviewer : previous.reviewer);
  switch (picked) {
    case 'owner': case 'lead': case 'moderator': return pickRole(base, picked, current.roles?.[picked]);
    default: return base;
  }
}
