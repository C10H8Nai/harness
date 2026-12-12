import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { pickReviewer, withMembers } from '../core/members';
import { exhaustedUntil } from '../core/quota';
import { agentName, setLooks } from '../core/appearance';
import { panelMemory } from '../core/restore';
import { registerMembers } from '../core/roster';
import { sameStopWork, stopWork, type AgentId, type ChatMessage, type Mode, type Prefs, type ViewState } from '../core/types';
import { setLocale, t } from '../i18n';
import type { ToWebview } from '../protocol';
import { ViewReceiver } from '../viewSync';
import { Composer, type ComposerHandle, type CommandLists } from './components/Composer';
import { EmptyState } from './components/EmptyState';
import { FollowupCard } from './components/FollowupCard';
import { Header } from './components/Header';
import { LookStyles } from './components/Looks';
import { MessageView, type Piece, RoundHeader } from './components/MessageView';
import type { ReviewChoice } from './components/ReviewPicker';
import { StopChoice, type StopChoosing } from './components/StopChoice';
import { TrustNotice } from './components/TrustNotice';
import { pageSuggestion } from './suggestion';
import { runPieces } from './util';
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
  const [commands, setCommands] = useState<CommandLists>({});
  const composer = useRef<ComposerHandle>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const conversationId = state?.conversation.id;
  const hasMessages = !!state?.conversation.messages.length;
  // A new member's @name or a bridge draft, held until the input is there: it may come before the first state.
  const [mention, setMention] = useState<string>();
  const [draft, setDraft] = useState<string>();
  useEffect(() => {
    if (!composer.current) return;
    // One at a time: each edit has to see the input the previous one left.
    if (mention) {
      composer.current.mention(mention);
      setMention(undefined);
    } else if (draft) {
      composer.current.append(draft);
      setDraft(undefined);
    }
  }, [mention, draft, state]);
  // Stop pressed while background tasks run (P01S14C02): what to stop, asked for the work running then.
  const [choosing, setChoosing] = useState<StopChoosing | null>(null);
  const work = stopWork(state?.conversation.messages ?? []);
  const workKey = `${conversationId}|${work.runs.join()}|${work.tasks.join()}`;
  // The choice follows the work: changed, it is asked again for what runs now; no background task left, it goes.
  useEffect(
    () => setChoosing((c) => (!c ? c : !work.tasks.length ? null : sameStopWork(c, work) ? c : { runs: work.runs, tasks: work.tasks })),
    [workKey],
  );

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
      if (e.data?.type === 'turnStop') {
        const r = e.data;
        setChoosing((c) => (!c || r.ok ? null : { ...c, sent: false, note: r.reason }));
      }
      if (e.data?.type === 'takeDraft') {
        if (composer.current) composer.current.takeDraft();
        else {
          const saved = loadUiState<{ draft: string; attachments: string[] }>();
          saveUiState({ draft: '', attachments: [], chatMissingNote: false });
          post({ type: 'sidebarDraft', draft: { text: saved.draft ?? '', attachments: saved.attachments ?? [] } });
        }
      }
      if (e.data?.type === 'mention') setMention(e.data.name);
      if (e.data?.type === 'draft') setDraft(e.data.text);
      if (e.data?.type === 'commands') {
        const { agent, commands: list, error } = e.data;
        setCommands((c) => ({ ...c, [agent as AgentId]: { list, error } }));
      }
    };
    window.addEventListener('message', onMessage);
    document.addEventListener('visibilitychange', sync);
    const onFocus = () => post({ type: 'focus' });
    window.addEventListener('focus', onFocus);
    post({ type: 'ready' });
    return () => {
      window.removeEventListener('message', onMessage);
      document.removeEventListener('visibilitychange', sync);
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
  // A message a run took in mid-turn shows inside that run, where it was read (P01S04C06); the earliest run has it.
  // Every run renders as its pieces, one before any cut, so the first cut keeps what is already shown (open tool lists).
  const byId = new Map(messages.map((m) => [m.id, m]));
  const takenIn = new Map<string, string>();
  for (const m of messages) for (const cut of m.splits ?? []) if (!takenIn.has(cut.message)) takenIn.set(cut.message, m.id);
  const view = (m: ChatMessage, piece?: Piece) => (
    <MessageView message={m} busy={state.running || !state.trusted} review={review} outOfQuota={outOfQuota} piece={piece} />
  );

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
              if (takenIn.has(m.id)) return null;
              const startsRound =
                m.round && (m.kind === 'brainstorm' || m.kind === 'debate') && messages[i - 1]?.round !== m.round;
              const roundAgents = startsRound
                ? messages.filter((x) => x.round === m.round && x.kind !== 'synthesis' && x.agent).map((x) => agentName(x.agent!))
                : [];
              return (
                <div key={m.id} id={`msg-${m.id}`}>
                  {startsRound && <RoundHeader kind={m.kind!} agents={roundAgents} />}
                  {m.role === 'agent'
                    ? runPieces(m).map((piece, k, all) => (
                        <Fragment key={k}>
                          {piece.before.map((id) => (takenIn.get(id) === m.id ? byId.get(id) : undefined)).map((u) => u && <Fragment key={u.id}>{view(u)}</Fragment>)}
                          {view(m, { parts: piece.parts, first: k === 0, last: k === all.length - 1 })}
                        </Fragment>
                      ))
                    : view(m)}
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
          commands={commands}
          sessions={state.conversation.sessions}
          chat={state.conversation.id}
          onStop={() => {
            if (choosing) setChoosing(null);
            else if (work.tasks.length) setChoosing({ runs: work.runs, tasks: work.tasks });
            else post({ type: 'stop' });
          }}
          above={choosing && <StopChoice work={work} chat={state.conversation.id} choosing={choosing} onChoosing={setChoosing} />}
        />
      ) : (
        <TrustNotice workspace={state.workspace} />
      )}
    </div>
  );
}
