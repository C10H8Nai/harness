import { AGENT_IDS, AGENT_LABELS, type AgentId } from './types';

/**
 * How the CEO dresses an agent up in the chat: a display name (also an @name), more names to @ it by,
 * a color and a picture. Only the chat changes: the agent's id, sessions, models and quota stay as they are.
 */
export interface AgentLook {
  name?: string;
  aliases?: string[];
  /** `#rrggbb` */
  color?: string;
  /** In the host: the picture's file name in Harness's storage. In the webview: a URI it can load. */
  avatar?: string;
}

export type Looks = Partial<Record<AgentId, AgentLook>>;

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
/** The chat tags the CEO's messages `[CEO]`: an agent with that name would speak for them. */
const RESERVED = new Set(['ceo']);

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

export function lookOf(agent: AgentId): AgentLook {
  return looks[agent] ?? {};
}

/** The name the chat shows: the CEO's name for the agent, or the CLI's. */
export function agentName(agent: AgentId): string {
  return looks[agent]?.name || AGENT_LABELS[agent];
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

/** Why `name` can't be one of `agent`'s names next to the other agents' looks, or undefined if it can. */
export function nameProblem(
  agent: AgentId,
  name: string,
  from: Looks = looks,
): { kind: 'chars' } | { kind: 'long' } | { kind: 'reserved' } | { kind: 'taken'; by: AgentId | 'all' } | undefined {
  if (!NAME.test(name)) return { kind: 'chars' };
  if ([...name].length > NAME_MAX) return { kind: 'long' };
  if (RESERVED.has(name.toLowerCase())) return { kind: 'reserved' };
  const owner = mentionNames({ ...from, [agent]: undefined }).get(name.toLowerCase());
  if (owner && owner !== agent) return { kind: 'taken', by: owner };
  return undefined;
}

/** What the avatar shows without a picture: the default initials, or the start of the CEO's name. */
export function initials(agent: AgentId, short: string): string {
  const name = looks[agent]?.name;
  if (!name) return short;
  const chars = [...name];
  if (/^\p{Lo}/u.test(name)) return chars[0];
  return (chars[0].toUpperCase() + (chars[1] ?? '')).trim();
}

/** `look` after one change from the webview, cleaned against the other agents' looks; the picture stays. */
export function applyLookChange(agent: AgentId, look: AgentLook, change: LookChange, from: Looks): AgentLook {
  const next: AgentLook = { ...look };
  if (change.name !== undefined) next.name = change.name ?? undefined;
  if (change.color !== undefined) next.color = change.color ?? undefined;
  if (typeof change.addAlias === 'string') next.aliases = [...(look.aliases ?? []), change.addAlias];
  if (typeof change.removeAlias === 'string') next.aliases = (next.aliases ?? []).filter((a) => a !== change.removeAlias);
  return { ...cleanLook(agent, next, from), ...(look.avatar ? { avatar: look.avatar } : {}) };
}

/** The agents' names and @names, for telling a running conversation that they changed. */
export function rosterKey(from: Looks = looks): string {
  return JSON.stringify(AGENT_IDS.map((a) => [from[a]?.name ?? '', ...(from[a]?.aliases ?? [])]));
}

/** "栞 (Codex): @栞 @Shiori @codex; Claude: @claude; …" */
export function rosterLine(): string {
  return AGENT_IDS.map((a) => `${agentTitle(a)}: ${[looks[a]?.name, ...(looks[a]?.aliases ?? []), a].filter(Boolean).map((n) => `@${n}`).join(' ')}`).join('; ');
}

/** The valid part of a look the webview sent: names that work as @names, a hex color, at most 8 aliases. The picture is the host's business. */
export function cleanLook(agent: AgentId, look: AgentLook, from: Looks): Omit<AgentLook, 'avatar'> {
  const ok = (n: string) => !!n && !nameProblem(agent, n, from);
  const name = typeof look.name === 'string' ? look.name.trim() : '';
  const seen = new Set([name.toLowerCase()]);
  const aliases: string[] = [];
  for (const raw of Array.isArray(look.aliases) ? look.aliases : []) {
    const a = typeof raw === 'string' ? raw.trim() : '';
    if (!ok(a) || seen.has(a.toLowerCase()) || aliases.length >= 8) continue;
    seen.add(a.toLowerCase());
    aliases.push(a);
  }
  const color = typeof look.color === 'string' && /^#[0-9a-f]{6}$/i.test(look.color) ? look.color.toLowerCase() : undefined;
  return {
    ...(ok(name) && name !== AGENT_LABELS[agent] ? { name } : {}),
    ...(aliases.length ? { aliases } : {}),
    ...(color ? { color } : {}),
  };
}
