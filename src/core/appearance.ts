import { AGENT_IDS, AGENT_LABELS, BUILTIN_AGENT_IDS, type AgentId } from './types';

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
  /**
   * The user's title in the chat (user card only). Missing: never set, so the chat says CEO as it always did.
   * Empty: cleared on purpose, so the chat uses their name instead.
   */
  title?: string;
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
  /** The user's title: a string, even an empty one, sets it; null takes it back to the default. */
  title?: string | null;
}

export const NAME_MAX = 20;
/** A name has to be one @word: letters and digits of any script, `_` and `-`. */
const NAME = /^[\p{L}\p{N}_-]+$/u;
/** The chat tags the user's messages `[CEO]` until they pick a title: an agent with that name would speak for them. */
export const USER_TAG = 'CEO';
/** A title may hold spaces, but nothing that breaks the `[title]` tag or reads as an @mention. */
const TITLE_BAD = /[[\]@\r\n]/;
/**
 * What the prompts and Harness's own words call a user with neither a title nor a name, one word per locale.
 * An agent can't take these names while the chat uses them.
 */
export const USER_FALLBACKS = ['User', 'Пользователь', '使用者'];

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

/**
 * How the chat addresses the user. `default`: they never picked a title, so it is CEO as before. `named`: their
 * title, or their name once they cleared the title. `none`: they cleared the title and gave no name.
 */
export type Addressed = { kind: 'default' } | { kind: 'named'; text: string } | { kind: 'none' };

export function addressed(from: Looks = looks): Addressed {
  const title = from.user?.title;
  if (title === undefined) return { kind: 'default' };
  const text = title || from.user?.name;
  return text ? { kind: 'named', text } : { kind: 'none' };
}

/** The user's `[tag]` and the name Harness's own words use for them; `fallback` is the locale's word when there is neither. */
export function userTag(fallback: string, from: Looks = looks): string {
  const a = addressed(from);
  return a.kind === 'default' ? USER_TAG : a.kind === 'named' ? a.text : fallback;
}

/** For prompts: `GPT (Codex)` once renamed, so agents know who is behind a name. */
export function agentTitle(agent: AgentId): string {
  const name = agentName(agent);
  return name === AGENT_LABELS[agent] ? name : `${name} (${AGENT_LABELS[agent]})`;
}

/**
 * Every @name, lower-cased: built-in ones, then the ids and names of the user's members (core/roster), then the CEO's
 * (which can't take a name the earlier ones hold for another agent).
 */
function mentionNames(from: Looks = looks): Map<string, AgentId | 'all'> {
  const names = new Map(Object.entries(BUILT_IN_MENTIONS));
  for (const agent of AGENT_IDS) {
    if ((BUILTIN_AGENT_IDS as readonly string[]).includes(agent)) continue;
    for (const n of [agent, AGENT_LABELS[agent]]) if (!names.has(n.toLowerCase())) names.set(n.toLowerCase(), agent);
  }
  for (const agent of AGENT_IDS) {
    const look = from[agent];
    for (const n of [look?.name, ...(look?.aliases ?? [])]) if (n && !names.has(n.toLowerCase())) names.set(n.toLowerCase(), agent);
  }
  return names;
}

/**
 * Who `@word` reaches. CJK text has no spaces, so a name may run straight into the words after it
 * (`@助手怎麼看`): then the longest name the word starts with counts, if a caseless letter follows it.
 * Latin and Cyrillic words don't match a name that is only their beginning (`@claudette`).
 */
export function mentionTarget(word: string): AgentId | 'all' | undefined {
  return mentionMatch(word)?.target;
}

/** `mentionTarget`, with the length of the name it matched. */
export function mentionMatch(word: string): { target: AgentId | 'all'; length: number } | undefined {
  const w = word.toLowerCase();
  const names = mentionNames();
  const exact = names.get(w);
  if (exact) return { target: exact, length: w.length };
  let best = '';
  for (const name of names.keys()) {
    if (name.length > best.length && w.startsWith(name) && /^\p{Lo}/u.test(w.slice(name.length))) best = name;
  }
  return best ? { target: names.get(best)!, length: best.length } : undefined;
}

/**
 * How long the user's own tag is if `rest` (the text right after an @) starts with it, else 0. A title may hold
 * spaces or begin with an agent's name (`Claude Code`, `小林老師`): an @ that spells it out calls the user.
 */
export function userTagAt(rest: string, from: Looks = looks): number {
  const a = addressed(from);
  const tags = a.kind === 'default' ? [USER_TAG] : a.kind === 'named' ? [a.text] : USER_FALLBACKS;
  const lower = rest.toLowerCase();
  return Math.max(0, ...tags.filter((tag) => lower.startsWith(tag.toLowerCase())).map((tag) => tag.length));
}

export type NameProblem =
  | { kind: 'chars' }
  | { kind: 'long' }
  /** An agent named like the user's tag (CEO, or their title) would speak for them. */
  | { kind: 'reserved'; title: string }
  /** A title can't break the `[title]` tag or read as an @mention. */
  | { kind: 'titleChars' }
  /** The user's own name. */
  | { kind: 'yours' }
  | { kind: 'taken'; by: AgentId | 'all' };

/** Why `name` can't be one of `owner`'s names next to everyone else's looks, or undefined if it can. */
export function nameProblem(owner: LookOwner, name: string, from: Looks = looks): NameProblem | undefined {
  if (!NAME.test(name)) return { kind: 'chars' };
  if ([...name].length > NAME_MAX) return { kind: 'long' };
  const lower = name.toLowerCase();
  if (owner !== 'user') {
    // CEO and the fallback words stay reserved whatever the title is now: clearing or resetting it brings them back.
    const a = addressed(from);
    const tags = [...(a.kind === 'named' ? [a.text] : []), USER_TAG, ...USER_FALLBACKS];
    const title = tags.find((tag) => tag.toLowerCase() === lower);
    if (title) return { kind: 'reserved', title };
    if (from.user?.name?.toLowerCase() === lower) return { kind: 'yours' };
  }
  const caller = mentionNames({ ...from, [owner]: undefined }).get(lower);
  if (caller && caller !== owner) return { kind: 'taken', by: caller };
  return undefined;
}

/** Why `title` can't be the user's title next to the agents' names, or undefined if it can. Empty means the name stands in. */
export function titleProblem(title: string, from: Looks = looks): NameProblem | undefined {
  if (TITLE_BAD.test(title)) return { kind: 'titleChars' };
  if ([...title].length > NAME_MAX) return { kind: 'long' };
  return tagProblem({ ...from.user, title }, from);
}

/**
 * The agent that already answers to the tag the user card `user` gives the user, if any. Agents can't take the tags
 * now, but one may have been named `User` before: a title cleared onto an empty name would then call it.
 */
export function tagProblem(user: AgentLook | undefined, from: Looks = looks): NameProblem | undefined {
  const a = addressed({ user });
  const tags = a.kind === 'default' ? [USER_TAG] : a.kind === 'named' ? [a.text] : USER_FALLBACKS;
  const names = mentionNames(from);
  const caller = tags.map((tag) => names.get(tag.toLowerCase())).find(Boolean);
  return caller ? { kind: 'taken', by: caller } : undefined;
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
  if (change.title === null) next.title = undefined;
  // A title that can't be used leaves the current one as it is, rather than dropping it back to CEO.
  else if (typeof change.title === 'string' && !titleProblem(change.title.trim(), from)) next.title = change.title.trim();
  const result = { ...cleanLook(owner, next, from), ...(look.avatar ? { avatar: look.avatar } : {}) };
  // A change that would give the user a tag an agent answers to (clearing the name under an empty title) is dropped.
  return owner === 'user' && tagProblem(result, from) && !tagProblem(look, from) ? look : result;
}

/** Everyone's names and @names, for telling a running conversation that they changed. */
export function rosterKey(from: Looks = looks, tag?: string): string {
  // The title only joins the key once it is set, so conversations from before it hear nothing new. With it goes the
  // tag the chat uses, which for a user with neither a title nor a name depends on the language.
  const title = from.user?.title;
  return JSON.stringify([from.user?.name ?? '', ...(title === undefined ? [] : [{ title, tag }]), ...AGENT_IDS.map((a) => [from[a]?.name ?? defaultName(a), ...(from[a]?.aliases ?? [])])]);
}

/**
 * "CEO = A; GPT (Codex): @GPT @助手 @codex; Claude: @claude; …"; the user goes by `tag` (the chat's tag for them).
 * `agents`: the members a session can reach, so a rename notice names no one outside the chat (P01S27 D2).
 */
export function rosterLine(tag = userTag(USER_FALLBACKS[0]), agents: readonly AgentId[] = AGENT_IDS): string {
  const name = userName();
  const user = [name && name !== tag ? `${tag} = ${name}` : tag];
  const listed = AGENT_IDS.filter((a) => agents.includes(a)).map((a) => {
    const name = agentName(a);
    const aliases = (looks[a]?.aliases ?? []).filter((alias) => alias.toLowerCase() !== name.toLowerCase() && alias.toLowerCase() !== a);
    const names = [name, ...aliases];
    if (name.toLowerCase() !== a) names.push(a);
    return `${agentTitle(a)}: ${names.map((n) => `@${n}`).join(' ')}`;
  });
  return [...user, ...listed].join('; ');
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
  // An empty title is kept: it means the user cleared it on purpose.
  const title = owner === 'user' && typeof look.title === 'string' ? look.title.trim() : undefined;
  return {
    ...(ok(name) && (owner !== 'user' || typeof look.title === 'string' || name.toLowerCase() !== USER_TAG.toLowerCase()) ? { name } : {}),
    ...(aliases.length ? { aliases } : {}),
    ...(color ? { color } : {}),
    ...(title !== undefined && !titleProblem(title, from) ? { title } : {}),
  };
}
