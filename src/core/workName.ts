import { textWidth } from './chatLabel';
import type { ChatMessage, Conversation } from './types';

/*
 * The name members give a chat's work (P01S34 D3): when to ask for one, and which one to take. The words of the request
 * are in `prompts/`, the hidden line they answer with is read in `suggestion.ts`.
 */

/** No name yet; one from the first rounds that may still be corrected; one to change only for another big task. */
export type NamingAsk = 'first' | 'revise' | 'change';

const MAX_WIDTH = 8;
/** What a chat is about often shows only in its second or third message. */
const SETTLES_BY = 3;
/** Asking about a new task on every turn would cost more than a late name does. */
const ASK_EVERY = 5;

/** How many messages the user has sent; one taken into a turn in progress starts no round of its own. */
export function chatRound(conv: Pick<Conversation, 'messages'>): number {
  return conv.messages.filter((m) => m.role === 'user' && !m.job && !m.steered?.length).length;
}

/** What to ask a member who replies in this round, if anything. The user's own name for the chat is final. */
export function namingAsk(conv: Pick<Conversation, 'name' | 'work' | 'messages'>): NamingAsk | undefined {
  if (conv.name) return undefined;
  const { work } = conv;
  if (!work) return 'first';
  const round = chatRound(conv);
  if (round <= work.round) return undefined;
  if (round <= SETTLES_BY && !work.revised) return 'revise';
  return (round - work.round) % ASK_EVERY === 0 ? 'change' : undefined;
}

/**
 * Takes the name a reply ends with, if it was asked for one and the name can be used. The first to finish in a round
 * wins, and a reply from an earlier round can't replace a newer name. Returns whether the chat's name changed.
 */
export function takeWorkName(conv: Conversation, msg: Pick<ChatMessage, 'naming'>, written: string | undefined): boolean {
  const { work } = conv;
  if (!written || !msg.naming || conv.name || (work && msg.naming <= work.round)) return false;
  // The dots of the example copied as they are hold no letter or digit.
  if (written === work?.name || !/[\p{L}\p{N}]/u.test(written) || textWidth(written) > MAX_WIDTH) return false;
  conv.work = { name: written, round: msg.naming, ...(work && msg.naming <= SETTLES_BY && { revised: true as const }) };
  return true;
}
