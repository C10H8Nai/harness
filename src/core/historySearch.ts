import MarkdownIt from 'markdown-it';
import { messageRows } from './messageOrder';
import { splitAttachments } from './paths';
import { stripPlanBlock } from './plan';
import { hidePartialSuggestion } from './suggestion';
import type { ChatMessage, Conversation, ViewState } from './types';

export interface SearchHit {
  message?: string;
  part?: number;
  card?: string;
  before: string;
  match: string;
  after: string;
}

export type SearchRow = ViewState['history'][number] & { hits: SearchHit[] };
export type SearchFocus = { token: string; id: string; hit: SearchHit };

// Old files have no cards. Only the original question owns its public answer, never an incoming reference.
interface SavedCard {
  id: string;
  status: string;
  questions: {
    id: string; secret?: boolean; prompt: string; header?: string;
    options: { id: string; label: string; description?: string }[];
  }[];
  answers?: Record<string, { options: string[]; text?: string }>;
}

function* cardText(card: SavedCard) {
  for (const q of card.questions) {
    if (q.secret) continue;
    yield q.header;
    yield q.prompt;
    for (const option of q.options) {
      yield option.label;
      yield option.description;
    }
    if (card.status === 'answered') yield card.answers?.[q.id]?.text;
    // Selected option IDs are private. Their labels were already included above.
  }
}

// Use the same inline grammar as the transcript. Keep code blocks literal and never join separate blocks.
const markdown = new MarkdownIt({ html: false, breaks: true });
function* renderedBlocks(text: string) {
  for (const block of markdown.parse(text, {})) {
    if (block.type !== 'inline' || !block.children) continue;
    yield block.children.map(token => {
      if (token.type === 'softbreak' || token.type === 'hardbreak') return '\n';
      return token.type === 'text' || token.type === 'code_inline' ? token.content : '';
    }).join('');
  }
}

export function* visibleBody(m: ChatMessage): Generator<[number, string]> {
  const plan = m.kind === 'plan' || m.kind === 'report';
  for (const [index, part] of m.parts.entries()) {
    if (part.type !== 'text') continue;
    let text = m.role === 'user' ? splitAttachments(part.text).text : part.text;
    if (plan) text = stripPlanBlock(text);
    if (m.role === 'agent') {
      // A saved stream may still end in the private lines meant for Harness.
      text = hidePartialSuggestion(text);
    }
    yield [index, text];
    if (plan && text !== part.text) break;
  }
}

/** Count sources, not occurrences. Never concatenate adjacent fields or serialize a message into a snippet. */
export function searchConversation(chat: Conversation, query: string): SearchHit[] {
  const hits: SearchHit[] = [];
  if (!query.trim()) return hits;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  function find(text: string | undefined, message?: string, part?: number, card?: string) {
    if (!text) return false;
    const found = pattern.exec(text);
    if (!found) return false;
    const { index } = found;
    const end = index + found[0].length;
    hits.push({
      message, part, card,
      before: (index > 44 ? '…' : '') + text.slice(Math.max(0, index - 44), index),
      match: found[0],
      after: text.slice(end, end + 60) + (text.length > end + 60 ? '…' : ''),
    });
    return true;
  }
  // One hit for the heading: the name on screen, or the first message kept under it. A work name the user replaced isn't
  // on screen any more.
  if (!find(chat.name || chat.work?.name)) find(chat.title);
  for (const m of chat.messages) {
    if (m.role !== 'agent' && m.role !== 'system' && m.role !== 'user') continue;
    for (const [part, text] of visibleBody(m)) {
      // Search the visible phrase first for a readable snippet. Raw Markdown remains searchable too.
      if (m.role !== 'system' && /[`*_\[&\\]/.test(text)) {
        let found = false;
        for (const block of renderedBlocks(text)) {
          if (find(block, m.id, part)) { found = true; break; }
        }
        if (found) break;
      }
      if (find(text, m.id, part)) break;
    }
    for (const card of (m as ChatMessage & { questions?: SavedCard[] }).questions ?? []) {
      for (const field of cardText(card)) if (find(field, m.id, undefined, card.id)) break;
    }
  }
  return inTranscriptOrder(chat.messages, hits);
}

function inTranscriptOrder(messages: ChatMessage[], hits: SearchHit[]): SearchHit[] {
  if (hits.length < 2 || !messages.some(m => m.splits?.length || m.questionCuts?.length)) return hits;

  // Each message has at most one body hit (undefined key) and one per owned card.
  // Incoming references share a card ID with the original, never its owner.
  const ordered: SearchHit[] = [];
  const pending = new Map<string, Map<string | undefined, SearchHit>>();
  for (const hit of hits) {
    if (hit.message === undefined) ordered.push(hit);
    else {
      const group = pending.get(hit.message) ?? new Map<string | undefined, SearchHit>();
      group.set(hit.card, hit);
      pending.set(hit.message, group);
    }
  }
  for (const { message, piece } of messageRows(messages)) {
    const group = pending.get(message.id);
    if (!group) continue;
    if (!piece || piece.last) {
      // Legacy cards without a cut stay at the end, in their original order.
      ordered.push(...group.values());
      pending.delete(message.id);
      continue;
    }
    const body = group.get(undefined);
    if (body?.part !== undefined && piece.parts.includes(message.parts[body.part])) {
      ordered.push(body);
      group.delete(undefined);
    }
    const card = piece.card && group.get(piece.card);
    if (card) {
      ordered.push(card);
      group.delete(piece.card);
    }
  }
  return ordered;
}
