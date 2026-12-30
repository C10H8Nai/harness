import type { CSSProperties } from 'react';
import { chatColor } from '../../core/chatLabel';

/** A chat's number in its color, as its tab shows it (P01S34 D2). The stylesheet picks the half that suits the theme. */
export function ChatNumber({ number }: { number?: number }) {
  if (!number) return null;
  const { light, dark } = chatColor(number);
  return <span className="chat-number" style={{ '--chat-light': light, '--chat-dark': dark } as CSSProperties}>#{number}</span>;
}
