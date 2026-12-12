import type { ChatMessage, Conversation, Part, ViewState } from './core/types';

export interface Fields<T> {
  set: Partial<T>;
  remove: (keyof T)[];
}

export type RowChange =
  | { index: number; row: ChatMessage }
  | {
      index: number;
      fields?: Fields<ChatMessage>;
      size: number;
      /** A string extends an existing text part. A full part replaces it or starts a new one. */
      parts: [number, Part | string][];
    };

export type StateFrame =
  | { type: 'state'; revision: number; state: ViewState }
  | {
      type: 'stateDelta';
      revision: number;
      chat: string;
      view?: Fields<ViewState>;
      meta?: Fields<Conversation>;
      size: number;
      rows: RowChange[];
    };

function updated<T extends object>(old: T, fields?: Fields<T>): T {
  if (!fields) return old;
  const next = { ...old, ...fields.set };
  for (const key of fields.remove) delete next[key];
  return next;
}

/** Apply frames synchronously, even when React batches multiple updates into a single render. */
export class ViewReceiver {
  private state?: ViewState;
  revision = 0;

  /** A missing base must be repaired with a snapshot, never by guessing which chat or text to append to. */
  receive(frame: StateFrame): ViewState | undefined {
    if (frame.type === 'state') {
      this.revision = frame.revision;
      return (this.state = frame.state);
    }
    const old = this.state;
    if (!old || this.revision + 1 !== frame.revision || old.conversation.id !== frame.chat) return;
    const before = old.conversation.messages;
    const messages = frame.rows.length || before.length !== frame.size ? before.slice(0, frame.size) : before;
    for (const change of frame.rows) {
      const i = change.index;
      if ('row' in change) {
        messages[i] = change.row;
        continue;
      }
      const row = before[i];
      if (!row) return;
      const parts = row.parts.slice(0, change.size);
      for (const [j, part] of change.parts) {
        const prior = parts[j];
        if (typeof part !== 'string') parts[j] = part;
        else if (prior?.type === 'text') parts[j] = { type: 'text', text: prior.text + part };
        else return;
      }
      messages[i] = { ...updated(row, change.fields), parts };
    }
    const conversation = { ...updated(old.conversation, frame.meta), messages };
    this.revision = frame.revision;
    return (this.state = { ...updated(old, frame.view), conversation });
  }
}
