import MarkdownIt from 'markdown-it';
import { fileLink, imagePath, isFileRef, mediaPath } from '../core/paths';
import { stripPlanBlock } from '../core/plan';
import { hidePartialSuggestion } from '../core/suggestion';
import type { ChatMessage } from '../core/types';

export const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true });

/** Use the same inline tokens as the transcript. A link's label is not another file reference. */
function* references(text: string) {
  for (const block of markdown.parse(text, {})) {
    if (block.type !== 'inline') continue;
    let inLink = false;
    for (const token of block.children ?? []) {
      if (token.type === 'link_open') {
        inLink = true;
        yield fileLink(token.attrGet('href') ?? '');
      } else if (token.type === 'link_close') inLink = false;
      else if (token.type === 'image') yield fileLink(token.attrGet('src') ?? '');
      else if (!inLink && token.type === 'code_inline' && isFileRef(token.content)) yield token.content;
    }
  }
}

// Where in its reply a player was when it was first played: the part index, by message and path.
const pins = new Map<string, number>();
const pin = (message: string, path: string) => `${message}\n${path}`;

/** Moving a player to a later mention would start it over, so one that has played stays where it is. */
export function pinMedia(message: string, path: string, part: number): void {
  pins.set(pin(message, path), part);
}

/** Pictures and players by part. Part indices span all rows of a reply, including those separated by steers and question cards. */
export function replyImages(m: ChatMessage): Map<number, string[]> {
  const live = (m.status === 'streaming' || m.status === 'routing') && !m.turnEnded;
  const writing = live && !m.questions?.some(q => q.status === 'waiting' || q.status === 'sending')
    && !m.questionCuts?.some(cut => cut.at === m.parts.length) && !m.splits?.some(cut => cut.at === m.parts.length);
  const last = new Map<string, number>();
  for (const [i, part] of m.parts.entries()) {
    if (part.type !== 'text' || (writing && i === m.parts.length - 1) || !/[`\[]/.test(part.text)) continue;
    const text = m.kind === 'plan' || m.kind === 'report' ? stripPlanBlock(part.text) : part.text;
    for (const ref of references(live ? hidePartialSuggestion(text) : text)) {
      const path = imagePath(ref) ?? mediaPath(ref);
      if (!path) continue;
      last.delete(path);
      last.set(path, pins.get(pin(m.id, path)) ?? i);
    }
  }
  const result = new Map<number, string[]>();
  for (const [path, i] of last) {
    if (!result.has(i)) result.set(i, []);
    result.get(i)!.push(path);
  }
  return result;
}
