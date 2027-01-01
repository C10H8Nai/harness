import { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { chatAliases } from '../core/chatLabel';
import type { ViewState } from '../core/types';
import type { ChatNames, ToWebview } from '../protocol';
import { post } from './vscode';

/** Links to the chats a member's reply names (P01S34 D5): `#2` alone is any number, and with the chat's name it is that chat. */
interface Links {
  names: ChatNames;
  /** The chat shown here: it never links to itself. */
  current?: number;
  /** Its ID, which a button of a card goes with: pressed as another chat came up, it must not act there. */
  chat?: string;
  /** Has the host look up the numbers it wasn't asked about yet. */
  look: (numbers: number[]) => void;
  open: (number: number) => void;
}

export const ChatLinks = createContext<Links | undefined>(undefined);

/** The numbers a text may name chats by. Code is included, which costs no more than a lookup. */
export const chatNumbersIn = (text: string): number[] => [...new Set(Array.from(text.matchAll(/#([1-9]\d{0,8}) /g), (m) => Number(m[1])))];

export function useChatLinks(state: ViewState | undefined): Links | undefined {
  const project = state?.historyProject;
  const chat = state?.conversation.id;
  const current = state?.number;
  const history = state?.history;
  // A new page starts over: its own number is another one, and an answer for the page before it is ignored.
  const page = useMemo(() => ({ request: crypto.randomUUID(), asked: new Set<number>(), next: [] as number[] }), [project, chat]);
  const [found, setFound] = useState<{ request: string; names: ChatNames }>();
  useEffect(() => {
    const receive = ({ data }: MessageEvent<ToWebview>) => {
      if (data?.type !== 'chatNames' || data.request !== page.request) return;
      setFound((old) => ({ request: page.request, names: { ...(old?.request === page.request && old.names), ...data.names } }));
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [page]);

  const look = useCallback((numbers: number[]) => {
    if (!project || !chat) return;
    const fresh = numbers.filter((n) => !page.asked.has(n));
    if (!fresh.length) return;
    for (const n of fresh) page.asked.add(n);
    // Every reply of a chat asks as it is opened: one message carries them all.
    if (!page.next.length) setTimeout(() => post({ type: 'lookupChats', project, chat, request: page.request, numbers: page.next.splice(0) }));
    page.next.push(...fresh);
  }, [page]);
  const open = useCallback((number: number) => {
    if (project && chat) post({ type: 'revealChat', project, chat, number });
  }, [project, chat]);

  const last = useRef<ChatNames>({});
  const names = useMemo(() => {
    const now: ChatNames = found?.request === page.request ? { ...found.names } : {};
    // The history list hears of a new name first. Only the chats asked about are worth the work.
    if (page.asked.size) {
      for (const row of history ?? []) {
        if (row.number && row.id !== chat && page.asked.has(row.number) && (!row.blocked || row.blocked === 'busy')) now[row.number] = chatAliases(row);
      }
    }
    // The list changes with every message saved: the same names must not render the replies again.
    if (JSON.stringify(now) !== JSON.stringify(last.current)) last.current = now;
    return last.current;
  }, [found, history, page]);

  return useMemo(() => (project ? { names, current, chat, look, open } : undefined), [project, names, current, chat, look, open]);
}
