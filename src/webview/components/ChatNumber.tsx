import { chatColor } from '../../core/chatLabel';

/** A chat's number on its color, as its tab shows it (P01S34 D2). Nothing for a chat without one. */
export function ChatNumber({ number }: { number?: number }) {
  return number ? <span className="chat-number" style={{ background: chatColor(number) }}>#{number}</span> : null;
}
