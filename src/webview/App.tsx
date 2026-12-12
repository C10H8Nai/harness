import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { exhaustedUntil } from '../core/quota';
import { AGENT_LABELS, type ChatMessage, type Mode, type Prefs, type ViewState } from '../core/types';
import { setLocale, t } from '../i18n';
import type { ToWebview } from '../protocol';
import { ViewReceiver } from '../viewSync';
import { Composer, type ComposerHandle } from './components/Composer';
import { EmptyState } from './components/EmptyState';
import { Header } from './components/Header';
import { MessageActions, MessageView, RoundHeader } from './components/MessageView';
import { TrustNotice } from './components/TrustNotice';
import { post } from './vscode';

export function App() {
  const [state, setState] = useState<ViewState>();
  const [localPrefs, setLocalPrefs] = useState<Prefs>();
  const prefs = localPrefs ?? state?.prefs;
  // The local copy only bridges the round trip: once the host's prefs change (here, in another view or from
  // Telegram), they win, or the next message would send stale prefs back.
  const hostPrefs = JSON.stringify(state?.prefs);
  useEffect(() => setLocalPrefs(undefined), [hostPrefs]);
  const [atBottom, setAtBottom] = useState(true);
  const composer = useRef<ComposerHandle>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const conversationId = state?.conversation.id;

  useEffect(() => {
    const receiver = new ViewReceiver();
    let waiting = false;
    const sync = () => {
      if (!document.hidden) post({ type: 'syncState', revision: waiting ? -1 : receiver.revision });
    };
    const onMessage = (e: MessageEvent<ToWebview>) => {
      if (e.data?.type === 'state' || e.data?.type === 'stateDelta') {
        if (waiting && e.data.type === 'stateDelta') return;
        const next = receiver.receive(e.data);
        waiting = !next;
        if (next) setState(next);
        else sync();
      }
    };
    window.addEventListener('message', onMessage);
    document.addEventListener('visibilitychange', sync);
    post({ type: 'ready' });
    return () => {
      window.removeEventListener('message', onMessage);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);

  // Follow the stream while the user is at the bottom; leave them alone when they scroll up.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [state]);

  useEffect(() => {
    stick.current = true;
    setAtBottom(true);
  }, [conversationId]);

  // Content also grows without a state change (fonts, expanding tool lists): keep following it.
  useEffect(() => {
    const el = scroller.current;
    const inner = el?.firstElementChild;
    if (!el || !inner) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [!!state]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    stick.current = bottom;
    setAtBottom(bottom);
  };

  const scrollDown = () => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    stick.current = true;
  };

  const updatePrefs = useCallback((p: Prefs) => {
    setLocalPrefs(p);
    post({ type: 'prefs', prefs: p });
  }, []);

  const pick = useCallback((text: string, mode: Mode) => composer.current?.fill(text, mode), []);

  const busy = !!state?.running || !state?.trusted;
  const canReview = (state?.agents.filter((a) => a.installed && a.enabled).length ?? 0) >= 2;
  const actions = useMemo(() => ({ busy, canReview }), [busy, canReview]);

  if (!state || !prefs) {
    return (
      <div className="loading">
        <i className="codicon codicon-loading codicon-modifier-spin" />
      </div>
    );
  }

  // Module-level strings read the locale at render time, so set it before anything renders.
  setLocale(state.locale);
  const { messages } = state.conversation;
  // Index discussion participants once, preserving the message order and repeated names.
  const rounds = new Map<string, string[]>();
  for (const m of messages) {
    if (!m.round || !m.agent || m.kind === 'synthesis') continue;
    const labels = rounds.get(m.round) ?? [];
    labels.push(AGENT_LABELS[m.agent]);
    rounds.set(m.round, labels);
  }
  const outOfQuota = new Set(state.agents.filter((a) => exhaustedUntil(a.limits)).map((a) => a.id));
  const handOver = (m: ChatMessage) => (m.status === 'error' || m.status === 'stopped') && !!m.agent && outOfQuota.has(m.agent);

  return (
    <div className="app">
      <Header state={state} prefs={prefs} onPrefs={updatePrefs} />
      <MessageActions.Provider value={actions}>
        <div className="messages" ref={scroller} onScroll={onScroll}>
          <div className="messages-inner">
            {messages.length === 0 ? (
              <EmptyState agents={state.agents} workspace={state.workspace} trusted={state.trusted} onPick={pick} />
            ) : (
              messages.map((m, i) => {
                const startsRound =
                  m.round && (m.kind === 'brainstorm' || m.kind === 'debate') && messages[i - 1]?.round !== m.round;
                return (
                  <div key={m.id} id={`msg-${m.id}`}>
                    {startsRound && <RoundHeader kind={m.kind!} agents={rounds.get(m.round!)?.join(', ') ?? ''} locale={state.locale} />}
                    <MessageView message={m} locale={state.locale} handOver={handOver(m)} />
                  </div>
                );
              })
            )}
          </div>
        </div>
      </MessageActions.Provider>
      {!atBottom && messages.length > 0 && (
        <button className="scroll-down" onClick={scrollDown} title={t().scrollDown}>
          <i className="codicon codicon-arrow-down" />
        </button>
      )}
      {state.trusted ? (
        <Composer ref={composer} prefs={prefs} onPrefs={updatePrefs} agents={state.agents} running={state.running} queue={state.queue} />
      ) : (
        <TrustNotice workspace={state.workspace} />
      )}
    </div>
  );
}
