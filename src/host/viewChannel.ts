import { isDeepStrictEqual } from 'node:util';
import type { ChatMessage, Part, ViewState } from '../core/types';
import type { Fields, RowChange, StateFrame } from '../viewSync';

/** The host mutates objects in place. Keep our own copy and only replace fields that actually changed. */
function changes<T extends object>(prior: T, next: T, skip: keyof T): Fields<T> | undefined {
  const patch: Fields<T> = { set: {}, remove: [] };
  for (const k of Object.keys(prior) as (keyof T)[]) {
    if (k !== skip && prior[k] !== undefined && next[k] === undefined) {
      delete prior[k];
      patch.remove.push(k);
    }
  }
  for (const k of Object.keys(next) as (keyof T)[]) {
    if (k === skip || isDeepStrictEqual(prior[k], next[k])) continue;
    patch.set[k] = prior[k] = structuredClone(next[k]);
  }
  return patch.remove.length || Object.keys(patch.set).length ? patch : undefined;
}

function updateRow(prior: ChatMessage, row: ChatMessage, index: number): RowChange | undefined {
  const fields = changes(prior, row, 'parts');
  const parts: [number, Part | string][] = [];
  const oldSize = prior.parts.length;
  prior.parts.length = row.parts.length;
  row.parts.forEach((part, j) => {
    const old = prior.parts[j];
    if (isDeepStrictEqual(old, part)) return;
    if (old?.type === 'text' && part.type === 'text' && part.text.startsWith(old.text)) {
      parts.push([j, part.text.slice(old.text.length)]);
      old.text = part.text;
    } else {
      parts.push([j, part]);
      prior.parts[j] = structuredClone(part);
    }
  });
  if (fields || parts.length || oldSize !== row.parts.length) return { index, fields, parts, size: row.parts.length };
}

/** One stream per webview. A new document, different conversation or failed delivery invalidates the base. */
export class ViewChannel {
  private prior?: ViewState;
  private revision = 0;

  matches(revision: number): boolean {
    return !!this.prior && revision === this.revision;
  }

  reset(): void {
    this.prior = undefined;
  }

  /**
   * Whether a page out of view still needs this state: it holds nothing yet to catch up from, VS Code would reopen the
   * tab on the wrong chat or settings (core/restore.ts), or a message is on its way back to the input.
   */
  owes({ conversation, prefs, returned }: Pick<ViewState, 'conversation' | 'prefs' | 'returned'>): boolean {
    const prior = this.prior;
    if (!prior || prior.conversation.id !== conversation.id) return true;
    if (!prior.conversation.messages.length !== !conversation.messages.length) return true;
    return !!returned?.some((r) => !prior.returned?.some((had) => had.id === r.id)) || !isDeepStrictEqual(prior.prefs, prefs);
  }

  frame(next: ViewState): StateFrame | undefined {
    const prior = this.prior;
    const chat = next.conversation;
    if (!prior || prior.conversation.id !== chat.id) {
      this.prior = structuredClone(next);
      return { type: 'state', revision: ++this.revision, state: next };
    }
    const view = changes(prior, next, 'conversation');
    const meta = changes(prior.conversation, chat, 'messages');
    const before = prior.conversation.messages;
    const size = chat.messages.length;
    const rows: RowChange[] = [];
    chat.messages.forEach((row, index) => {
      const old = before[index];
      if (old?.id !== row.id) {
        rows.push({ index, row });
        before[index] = structuredClone(row);
      } else if (!isDeepStrictEqual(old, row)) {
        const change = updateRow(old, row, index);
        if (change) rows.push(change);
      }
    });
    if (!view && !meta && !rows.length && size === before.length) return;
    before.length = size;
    return { type: 'stateDelta', chat: chat.id, revision: ++this.revision, view, meta, rows, size };
  }
}
