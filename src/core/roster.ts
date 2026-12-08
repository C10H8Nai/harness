import { AGENT_IDS, AGENT_LABELS, BUILTIN_AGENT_IDS, type AgentId, type ExtraMember } from './types';

/**
 * The roster: the built-in agents, then the members the user adds. A member the user adds waits to be named unless it
 * may be picked automatically: the router never chooses it by itself, and a brainstorm nobody named it in goes on
 * without it. Naming it, assigning it a task or picking it for a role still reaches it.
 */

const BUILTIN_LABELS: Record<AgentId, string> = { ...AGENT_LABELS };
/** The user's members that the router and unnamed brainstorms may call by themselves. */
const autoPicked = new Set<AgentId>();
/** One @word of at most 20 characters: a member's name has to be one to call it. */
const NAME = /^[\p{L}\p{N}_-]{1,20}$/u;
/** Words that stand for the user: no member may answer to them. */
const USER_WORDS = ['ceo', 'user'];

/** Why a member the user added was left out of the roster. */
export interface MemberProblem {
  id: string;
  /**
   * `id`: not a usable id. `taken`: the id is a built-in agent's, an earlier member's, a word for the user, or an
   * @name already in use. `label`: the name is not one @word of at most 20 characters, or it is taken like that.
   */
  kind: 'id' | 'taken' | 'label';
  /** The entry's position in the list given to `registerMembers`. */
  index: number;
}

/** An id as the roster keeps it: lower case, as the lead's plans name agents. */
export function memberKey(id: string): string {
  return id.trim().toLowerCase();
}

/** One of the agents Harness ships with, not a member the user added. */
export function isBuiltIn(id: AgentId): boolean {
  return (BUILTIN_AGENT_IDS as readonly string[]).includes(id);
}

/**
 * The roster becomes the built-in three followed by `extra`, in that order, enabled or not. An id holds lower-case
 * letters, digits and `-` (it is lower-cased first). The id and the name are both @names, so each must be free: not a
 * word for the user, not an earlier member's, not one `taken` says calls someone already (the built-in @names, and
 * whatever names the host lets the user give). An entry that fails is left out with the reason.
 */
export function registerMembers(extra: readonly ExtraMember[], taken: (word: string, id: AgentId) => boolean = () => false): MemberProblem[] {
  const problems: MemberProblem[] = [];
  autoPicked.clear();
  AGENT_IDS.splice(0, AGENT_IDS.length, ...BUILTIN_AGENT_IDS);
  for (const key of Object.keys(AGENT_LABELS)) delete AGENT_LABELS[key];
  Object.assign(AGENT_LABELS, BUILTIN_LABELS);
  // Members join one by one, so each is checked against the built-in three and those accepted before it.
  for (const [index, m] of extra.entries()) {
    const id = memberKey(String(m.id ?? ''));
    const kind = memberProblem(m, taken);
    if (kind) problems.push({ id: kind === 'id' ? String(m.id ?? '') : id, kind, index });
    else {
      AGENT_IDS.push(id);
      AGENT_LABELS[id] = (typeof m.label === 'string' && m.label.trim()) || id;
      if (m.autoPick) autoPicked.add(id);
    }
  }
  return problems;
}

/**
 * Why `m` could not join the roster as it stands (the built-in three and the members already in), or nothing when it
 * could. The roster is left as it is, so the add-member wizard can check a name while the user types it.
 */
export function memberProblem(m: ExtraMember, taken: (word: string, id: AgentId) => boolean = () => false): MemberProblem['kind'] | undefined {
  const id = memberKey(String(m.id ?? ''));
  const label = (typeof m.label === 'string' && m.label.trim()) || id;
  if (!/^[a-z0-9][a-z0-9-]{0,19}$/.test(id)) return 'id';
  if (AGENT_IDS.includes(id) || wordInUse(id, id, taken)) return 'taken';
  if (label.toLowerCase() !== id && labelProblem(label, id, taken)) return 'label';
  return undefined;
}

/** Whether `label` can't be the name of member `id`: not one @word, or someone's already. */
export function labelProblem(label: string, id: AgentId, taken: (word: string, id: AgentId) => boolean = () => false): boolean {
  return !NAME.test(label) || wordInUse(label, id, taken);
}

function wordInUse(word: string, id: AgentId, taken: (word: string, id: AgentId) => boolean): boolean {
  return USER_WORDS.includes(word.toLowerCase()) || !!customMention(word) || taken(word, id);
}

/** The user's member that `word` (its id or its name, in any case) calls. */
export function customMention(word: string): AgentId | undefined {
  const w = word.toLowerCase();
  return AGENT_IDS.find((id) => !isBuiltIn(id) && (id === w || AGENT_LABELS[id].toLowerCase() === w));
}

/** The user's members in the roster now, as the view needs them. */
export function extraMembers(): ExtraMember[] {
  return AGENT_IDS.filter((id) => !isBuiltIn(id)).map((id) => ({ id, label: AGENT_LABELS[id], ...(autoPicked.has(id) && { autoPick: true }) }));
}

/** May the router or an unnamed brainstorm call `agent` without anyone naming it: the built-in three always may. */
export function autoPicks(agent: AgentId): boolean {
  return isBuiltIn(agent) || autoPicked.has(agent);
}

/**
 * Of `available`, the members nobody calls unless named. None when `picked`, the CEO's own choice (the agents a
 * message names, or the chat's own members), holds only such members: choosing them names them. Members left alone because the others are off,
 * out of quota or busy were not chosen, so they still wait to be named.
 */
export function manualMembers(available: readonly AgentId[], picked?: readonly AgentId[]): AgentId[] {
  if (picked?.length && picked.every((a) => !autoPicks(a))) return [];
  return available.filter((a) => !autoPicks(a));
}
