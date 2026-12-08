import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { pickReviewer, withMembers } from '../core/members';
import { exhaustedUntil } from '../core/quota';
import { agentName, setLooks } from '../core/appearance';
import { panelMemory } from '../core/restore';
import { registerMembers } from '../core/roster';
import { type Mode, type Prefs, type ViewState } from '../core/types';
import { setLocale, t } from '../i18n';
import type { ToWebview } from '../protocol';
import { Composer, type ComposerHandle } from './components/Composer';
import { EmptyState } from './components/EmptyState';
import { FollowupCard } from './components/FollowupCard';
import { Header } from './components/Header';
import { LookStyles } from './components/Looks';
import { MessageView, RoundHeader } from './components/MessageView';
import type { ReviewChoice } from './components/ReviewPicker';
import { TrustNotice } from './components/TrustNotice';
import { pageSuggestion } from './suggestion';
import { loadUiState, post, saveUiState } from './vscode';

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
  const hasMessages = !!state?.conversation.messages.length;
  // A new member's @name, held until the input is there: it may come before the first state.
  const [mention, setMention] = useState<string>();
  useEffect(() => {
    if (!mention || !composer.current) return;
    composer.current.mention(mention);
    setMention(undefined);
  }, [mention, state]);

  useEffect(() => {
    const onMessage = (e: MessageEvent<ToWebview>) => {
      if (e.data?.type === 'state') setState(e.data.state);
      if (e.data?.type === 'takeDraft') {
        if (composer.current) composer.current.takeDraft();
        else {
          const saved = loadUiState<{ draft: string; attachments: string[] }>();
          saveUiState({ draft: '', attachments: [], chatMissingNote: false });
          post({ type: 'sidebarDraft', draft: { text: saved.draft ?? '', attachments: saved.attachments ?? [] } });
        }
      }
      if (e.data?.type === 'mention') setMention(e.data.name);
    };
    window.addEventListener('message', onMessage);
    const onFocus = () => post({ type: 'focus' });
    window.addEventListener('focus', onFocus);
    post({ type: 'ready' });
    return () => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('focus', onFocus);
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

  // Which chat this view shows, for VS Code to hand back if it restores the panel after a reload.
  useEffect(() => {
    if (conversationId && prefs) saveUiState({ ...panelMemory(conversationId, hasMessages, prefs) });
  }, [conversationId, hasMessages, prefs]);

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

  if (!state || !prefs) {
    return (
      <div className="loading">
        <i className="codicon codicon-loading codicon-modifier-spin" />
      </div>
    );
  }

  // Module-level strings read the locale at render time, so set it before anything renders.
  setLocale(state.locale);
  setLooks(state.looks);
  // The host's roster: ids, labels and @names of the user's members, checked against the looks set above.
  registerMembers(state.extraMembers ?? []);
  const { messages } = state.conversation;
  // Those taken back only wait for the input to take their text.
  const followups = (state.conversation.followups ?? []).filter((f) => !f.back);
  // The chat's members as picked here, before the host's next state confirms them.
  const agents = withMembers(state.agents, prefs);
  const review: ReviewChoice = { agents, reviewer: prefs.reviewer, pick: (reviewer) => updatePrefs(pickReviewer(prefs, reviewer)) };
  const outOfQuota = new Set(state.agents.filter((a) => exhaustedUntil(a.limits)).map((a) => a.id));

  return (
    <div className="app">
      <LookStyles looks={state.looks} />
      <Header state={{ ...state, agents }} prefs={prefs} onPrefs={updatePrefs} />
      <div className="messages" ref={scroller} onScroll={onScroll}>
        <div className="messages-inner">
          {messages.length === 0 ? (
            <EmptyState agents={agents} workspace={state.workspace} trusted={state.trusted} onPick={pick} />
          ) : (
            messages.map((m, i) => {
              const startsRound =
                m.round && (m.kind === 'brainstorm' || m.kind === 'debate') && messages[i - 1]?.round !== m.round;
              const roundAgents = startsRound
                ? messages.filter((x) => x.round === m.round && x.kind !== 'synthesis' && x.agent).map((x) => agentName(x.agent!))
                : [];
              return (
                <div key={m.id} id={`msg-${m.id}`}>
                  {startsRound && <RoundHeader kind={m.kind!} agents={roundAgents} />}
                  <MessageView message={m} busy={state.running || !state.trusted} review={review} outOfQuota={outOfQuota} />
                  {followups
                    .filter((f) => f.work === m.id)
                    .map((f) => (
                      <FollowupCard key={`${f.id}:${f.agent}`} followup={f} locked={followups.some((g) => g.id === f.id && g.steering)} />
                    ))}
                </div>
              );
            })
          )}
          {followups
            .filter((f) => !f.agent)
            .map((f) => (
              <FollowupCard key={f.id} followup={f} />
            ))}
        </div>
      </div>
      {!atBottom && messages.length > 0 && (
        <button className="scroll-down" onClick={scrollDown} title={t().scrollDown}>
          <i className="codicon codicon-arrow-down" />
        </button>
      )}
      {state.trusted ? (
        <Composer
          ref={composer}
          prefs={prefs}
          onPrefs={updatePrefs}
          agents={agents}
          running={state.running}
          queue={state.queue}
          discussionAutonomy={state.discussionAutonomy}
          chatMissing={state.chatMissing}
          incomingDraft={state.incomingDraft}
          suggestion={pageSuggestion(state)}
          returned={state.returned}
        />
      ) : (
        <TrustNotice workspace={state.workspace} />
      )}
    </div>
  );
}
