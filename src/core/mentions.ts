import MarkdownIt from 'markdown-it';
import { mentionMatch, userTagAt } from './appearance';
import { withoutSuggestions } from './suggestion';
import { AGENT_IDS, type AgentId } from './types';

/** Whom a message went to when it was sent (P01S25C02). It waits with the message: names changed and members joining since don't count. */
export interface Addressees {
  agents: AgentId[];
  all: boolean;
  /** Named as well, but not at work in the chat then: a notice says so. */
  absent: AgentId[];
}

/** Whom a message names. The panel shows it while the user types, and the host sends the message by it. */
export function parseMentions(text: string, phone = false): { agents: AgentId[]; all: boolean } {
  return scanMentions(phone ? text : mentionProse(text));
}

/**
 * A message without the names it starts by calling, for a tab, which has no room for them. Only what reaches someone
 * goes: `@scope/pkg` stays, and so does the task written right after a name (`@助手怎麼看`).
 */
export function withoutAddressees(text: string): string {
  let rest = text;
  for (;;) {
    const word = /^@([\p{L}\p{N}_-]+)/u.exec(rest);
    // A package, a path or an address.
    if (!word || /^(?:[\\/]|\.[A-Za-z0-9])/.test(rest.slice(word[0].length))) break;
    const hit = mentionMatch(word[1]);
    if (!hit || userTagAt(rest.slice(1)) >= hit.length) break;
    rest = rest.slice(1 + hit.length).replace(/^[\s,，、:：;；]+/, '');
  }
  return rest || text;
}

function scanMentions(text: string): { agents: AgentId[]; all: boolean } {
  const agents = new Set<AgentId>();
  let all = false;
  // Not after a Latin or Cyrillic letter or a digit (admin@example.local); CJK writes `請@助手` without a space.
  for (const m of text.matchAll(/(?<![\p{Lu}\p{Ll}\p{Lt}\p{N}])@([\p{L}\p{N}_-]+)/gu)) {
    // A domain goes on with a dot: `客服@team.example` is an address, not a call to the team.
    if (/^\.[A-Za-z0-9]/.test(text.slice(m.index + m[0].length))) continue;
    const hit = mentionMatch(m[1]);
    // The user's whole title reaching past an agent's name (`@Claude Code`, `@小林老師`) calls the user, not the agent.
    const own = userTagAt(text.slice(m.index + 1));
    if (own && (!hit || own >= hit.length)) continue;
    const target = hit?.target;
    if (target === 'all') all = true;
    else if (target) agents.add(target);
  }
  return { agents: AGENT_IDS.filter((id) => agents.has(id)), all };
}

/** Read the way the panel shows a reply (`webview/components/Markdown.tsx`): what shows as code is code here too. */
const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true });
type MarkdownToken = ReturnType<MarkdownIt['parse']>[number];

/**
 * Colleagues an agent addresses in its reply. Code blocks, inline code and quotes cite text rather than address
 * anyone: agents put a name in backticks to talk about a colleague without passing the turn.
 */
export function handoffMentions(text: string, phone = false): { agents: AgentId[]; all: boolean } {
  // A quote is any line starting with `>`, even one Markdown would join to the paragraph above.
  const unquoted = text
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n');
  // A suggestion marker left mid-reply isn't taken off it as the reply ends. Dropped from the prose, after the code is,
  // so a marker shown in code can't unpair the backticks around it.
  return scanMentions(withoutSuggestions(mentionProse(unquoted, phone)));
}

/** Only filter the routing copy. The original request, including code and paths, still goes to the agent. */
function mentionProse(text: string, phone = false): string {
  if (!text.includes('@')) return '';
  // Markdown unescapes \@, losing the separator in a Windows path.
  const source = phone ? text : text.replace(/\\@/g, '/@');
  return markdown
    .parse(source, {})
    .filter((token) => token.type === 'inline')
    .map((token) => proseOf(token.children ?? [], phone))
    .join('\n');
}

function proseOf(children: MarkdownToken[], phone: boolean): string {
  let link = false;
  return children.map((c) => {
    if (c.type === 'link_open') link = true;
    if (c.type === 'link_close') link = false;
    if (c.type !== 'text') return c.type.endsWith('break') ? '\n' : ' ';
    if (phone) return c.content;
    // Linkify may include the next CJK sentence in a URL. Other schemes (e.g. vscode:) remain plain text.
    const words = link
      ? c.content.replace(/^[^，。！？；、]*/u, ' ')
      : c.content.replace(/\b[a-z][\w+.-]*:\/\/[^\s，。！？；、]*/giu, ' ');
    // Both /@team and a standalone @team/package are data. A space before /compact still leaves a real mention.
    return words.replace(/(?<=[\\/])@|@(?=[\p{L}\p{N}_-]+(?:[\\/]|\.[a-z0-9]))/giu, ' ');
  }).join('');
}
