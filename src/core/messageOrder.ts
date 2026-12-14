import type { ChatMessage, Part } from './types';

/** A stretch of a run and the IDs of any messages it must follow. */
export interface RunPiece {
  before: string[];
  order?: number;
  card?: string;
  parts: Part[];
}

/**
 * A run cut at steers and questions. An empty stretch (two messages taken in a row, or one taken before any
 * output) isn't shown: its messages move on to the next stretch. The last one always stays, as it carries the status.
 */
export function runPieces(m: Pick<ChatMessage, 'parts' | 'splits' | 'questionCuts'>): RunPiece[] {
  const pieces: RunPiece[] = [];
  const before: string[] = [];
  const steers = [...(m.splits ?? [])].sort((a, b) => a.at - b.at);
  let from = 0, steer = 0, order = 0;
  const emit = (at: number, card?: string) => {
    if (at > from || card) {
      pieces.push({ before: before.splice(0), parts: m.parts.slice(from, at), ...(card && { card }), ...(order && { order }) });
    }
    from = at;
  };
  // A steer and several questions can share one part boundary. Replay their original order.
  const take = (count: number) => {
    while (steer < count && steer < steers.length) {
      const cut = steers[steer++];
      emit(cut.at);
      before.push(cut.message);
    }
  };
  for (const cut of m.questionCuts ?? []) {
    take(cut.steers);
    emit(cut.at, cut.card);
    before.push(cut.after);
    order = cut.order;
  }
  const trailingSteer = steer < steers.length;
  take(steers.length);
  emit(m.parts.length);
  // An exchange can end on its card. Do not create an empty copy of the work just for the footer.
  if (!pieces.length || (before.length && trailingSteer)) pieces.push({ before, parts: [], ...(order && { order }) });
  return pieces;
}

/** The visible content of one row in a split run. */
export interface Piece {
  parts: Part[];
  card?: string;
  /** Carries the head: badge, model, routing. */
  first: boolean;
  /** Carries the status and the footer. */
  last: boolean;
}

interface MessageRow {
  key: string;
  message: ChatMessage;
  index: number;
  piece?: Piece;
}

// Host messages change in place. Only callers with immutable snapshots can reuse stretches.
export function messageStretches(m: ChatMessage) {
  return runPieces(m).map(({ before, parts, order = 0, card }, k, all) => ({
    before, order, piece: { parts, card, first: k === 0, last: k === all.length - 1 },
  }));
}

/** Leave user messages in the transcript. Move only the output after a cut, never an intervening side reply. */
export function messageRows(messages: readonly ChatMessage[], stretchesFor = messageStretches): MessageRow[] {
  const positions = new Map<string, number>();
  const after = new Map<number, { row: MessageRow; order: number }[]>();
  const rows: MessageRow[] = [];
  messages.forEach((m, i) => positions.set(m.id, i));
  messages.forEach((message, index) => {
    if (message.role !== 'agent' || (!message.splits?.length && !message.questionCuts?.length)) {
      rows.push({ key: message.id, message, index });
    } else {
      // Multiple recipients share one bubble. Even if they read copies out of order, each run stays in order.
      let anchor = index;
      for (const [k, { before, piece, order }] of stretchesFor(message).entries()) {
        for (const id of before) anchor = Math.max(anchor, positions.get(id) ?? index);
        const row = { key: k ? message.id + ':' + k : message.id, message, index, piece };
        if (anchor === index && !order) rows.push(row);
        else {
          const group = after.get(anchor) ?? [];
          group.push({ row, order });
          after.set(anchor, group);
        }
      }
    }
    const continuations = after.get(index);
    if (continuations) for (const { row } of continuations.sort((a, b) => a.order - b.order)) rows.push(row);
  });
  return rows;
}
