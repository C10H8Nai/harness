import { AGENT_IDS, AGENT_LABELS, type AgentId } from './types';

/**
 * How someone looks in the chat: a display name, a color and a picture. For an agent the name is also an
 * @name, and more names can call it. Only the chat changes: the agent's id, sessions, models and quota stay.
 */
export interface AgentLook {
  name?: string;
  aliases?: string[];
  /** `#rrggbb` */
  color?: string;
  /** In the host: the picture's file name in Harness's storage. In the webview: a URI it can load. */
  avatar?: string;
}

/** An agent, or the user (the CEO) themselves. */
export type LookOwner = AgentId | 'user';
export type Looks = Partial<Record<LookOwner, AgentLook>>;

/** One change from the webview: only the fields present change, null clears one. The picture has its own messages. */
export interface LookChange {
  name?: string | null;
  color?: string | null;
  addAlias?: string;
  removeAlias?: string;
}

export const NAME_MAX = 20;
/** A name has to be one @word: letters and digits of any script, `_` and `-`. */
const NAME = /^[\p{L}\p{N}_-]+$/u;
/** The chat tags the user's messages `[CEO]`: an agent with that name would speak for them. */
const USER_TAG = 'CEO';

/** Built-in @names; the CEO's names for the agents come on top of them. */
const BUILT_IN_MENTIONS: Record<string, AgentId | 'all'> = {
  claude: 'claude',
  клод: 'claude',
  codex: 'codex',
  кодекс: 'codex',
  gemini: 'gemini',
  джемини: 'gemini',
  гемини: 'gemini',
  agy: 'gemini',
  antigravity: 'gemini',
  all: 'all',
  все: 'all',
  team: 'all',
  команда: 'all',
};

// Set by the host from its storage and by the webview from the view state; module-level like the UI locale.
let looks: Looks = {};

export function setLooks(next: Looks | undefined): void {
  looks = next ?? {};
}

export function lookOf(owner: LookOwner): AgentLook {
  return looks[owner] ?? {};
}

/** What someone is called before the CEO names them. */
export function defaultName(owner: LookOwner): string {
  return owner === 'user' ? USER_TAG : AGENT_LABELS[owner];
}

/** The name the chat shows: the CEO's name for the agent, or the CLI's. */
export function agentName(agent: AgentId): string {
  return looks[agent]?.name || AGENT_LABELS[agent];
}

export function mentionLabel(agent: AgentId, query?: string): string {
  const typedAlias = query && looks[agent]?.aliases?.find((alias) => alias.toLowerCase() === query.toLowerCase());
  return typedAlias || agentName(agent);
}

/** The user's own name, if they gave one. */
export function userName(): string | undefined {
  return looks.user?.name;
}

/** For prompts: `Shiori (Codex)` once renamed, so agents know who is behind a name. */
export function agentTitle(agent: AgentId): string {
  const name = agentName(agent);
  return name === AGENT_LABELS[agent] ? name : `${name} (${AGENT_LABELS[agent]})`;
}

/** Every @name, lower-cased: built-in ones, then the CEO's (which can't take a built-in name of another agent). */
function mentionNames(from: Looks = looks): Map<string, AgentId | 'all'> {
  const names = new Map(Object.entries(BUILT_IN_MENTIONS));
  for (const agent of AGENT_IDS) {
    const look = from[agent];
    for (const n of [look?.name, ...(look?.aliases ?? [])]) if (n && !names.has(n.toLowerCase())) names.set(n.toLowerCase(), agent);
  }
  return names;
}

/**
 * Who `@word` reaches. CJK text has no spaces, so a name may run straight into the words after it
 * (`@栞妳覺得呢`): then the longest name the word starts with counts, if a caseless letter follows it.
 * Latin and Cyrillic words don't match a name that is only their beginning (`@claudette`).
 */
export function mentionTarget(word: string): AgentId | 'all' | undefined {
  const w = word.toLowerCase();
  const names = mentionNames();
  const exact = names.get(w);
  if (exact) return exact;
  let best = '';
  for (const name of names.keys()) {
    if (name.length > best.length && w.startsWith(name) && /^\p{Lo}/u.test(w.slice(name.length))) best = name;
  }
  return best ? names.get(best) : undefined;
}

export type NameProblem =
  | { kind: 'chars' }
  | { kind: 'long' }
  /** An agent named CEO would speak for the user. */
  | { kind: 'reserved' }
  /** The user's own name. */
  | { kind: 'yours' }
  | { kind: 'taken'; by: AgentId | 'all' };

/** Why `name` can't be one of `owner`'s names next to everyone else's looks, or undefined if it can. */
export function nameProblem(owner: LookOwner, name: string, from: Looks = looks): NameProblem | undefined {
  if (!NAME.test(name)) return { kind: 'chars' };
  if ([...name].length > NAME_MAX) return { kind: 'long' };
  const lower = name.toLowerCase();
  if (owner !== 'user') {
    if (lower === USER_TAG.toLowerCase()) return { kind: 'reserved' };
    if (from.user?.name?.toLowerCase() === lower) return { kind: 'yours' };
  }
  const caller = mentionNames({ ...from, [owner]: undefined }).get(lower);
  if (caller && caller !== owner) return { kind: 'taken', by: caller };
  return undefined;
}

/** What the avatar shows without a picture: the default initials, or the start of the CEO's name. */
export function initials(owner: LookOwner, short: string): string {
  const name = looks[owner]?.name;
  if (!name || name === defaultName(owner)) return short;
  const chars = [...name];
  if (/^\p{Lo}/u.test(name)) return chars[0];
  return (chars[0].toUpperCase() + (chars[1] ?? '')).trim();
}

/** `look` after one change from the webview, cleaned against everyone else's looks; the picture stays. */
export function applyLookChange(owner: LookOwner, look: AgentLook, change: LookChange, from: Looks): AgentLook {
  const next: AgentLook = { ...look };
  if (change.name !== undefined) next.name = change.name ?? undefined;
  if (change.color !== undefined) next.color = change.color ?? undefined;
  if (typeof change.addAlias === 'string') next.aliases = [...(look.aliases ?? []), change.addAlias];
  if (typeof change.removeAlias === 'string') next.aliases = (next.aliases ?? []).filter((a) => a !== change.removeAlias);
  return { ...cleanLook(owner, next, from), ...(look.avatar ? { avatar: look.avatar } : {}) };
}

/** Everyone's names and @names, for telling a running conversation that they changed. */
export function rosterKey(from: Looks = looks): string {
  return JSON.stringify([from.user?.name ?? '', ...AGENT_IDS.map((a) => [from[a]?.name ?? defaultName(a), ...(from[a]?.aliases ?? [])])]);
}

/** "CEO = 萘伊; 栞 (Codex): @栞 @Shiori @codex; Claude: @claude; …" */
export function rosterLine(): string {
  const user = userName() ? [`${USER_TAG} = ${userName()}`] : [];
  const agents = AGENT_IDS.map((a) => {
    const name = agentName(a);
    const aliases = (looks[a]?.aliases ?? []).filter((alias) => alias.toLowerCase() !== name.toLowerCase() && alias.toLowerCase() !== a);
    const names = [name, ...aliases];
    if (name.toLowerCase() !== a) names.push(a);
    return `${agentTitle(a)}: ${names.map((n) => `@${n}`).join(' ')}`;
  });
  return [...user, ...agents].join('; ');
}

/** The valid part of a look the webview sent: usable names, a hex color, at most 8 aliases (agents only). The picture is the host's business. */
export function cleanLook(owner: LookOwner, look: AgentLook, from: Looks): Omit<AgentLook, 'avatar'> {
  const ok = (n: string) => !!n && !nameProblem(owner, n, from);
  const name = typeof look.name === 'string' ? look.name.trim() : '';
  const seen = new Set([name.toLowerCase()]);
  const aliases: string[] = [];
  for (const raw of owner !== 'user' && Array.isArray(look.aliases) ? look.aliases : []) {
    const a = typeof raw === 'string' ? raw.trim() : '';
    if (!ok(a) || seen.has(a.toLowerCase()) || aliases.length >= 8) continue;
    seen.add(a.toLowerCase());
    aliases.push(a);
  }
  const color = typeof look.color === 'string' && /^#[0-9a-f]{6}$/i.test(look.color) ? look.color.toLowerCase() : undefined;
  return {
    ...(ok(name) && (owner !== 'user' || name.toLowerCase() !== USER_TAG.toLowerCase()) ? { name } : {}),
    ...(aliases.length ? { aliases } : {}),
    ...(color ? { color } : {}),
  };
}
