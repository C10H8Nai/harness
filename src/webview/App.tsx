import { useHistoryFocus } from './historyFocus';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { pickReviewer, withMembers } from '../core/members';
import { exhaustedUntil, spentUntil } from '../core/quota';
import { agentName, setLooks } from '../core/appearance';
import { panelMemory } from '../core/restore';
import { registerMembers } from '../core/roster';
import { waitingForUser, sameStopWork, stopWork, type QuestionCard, type ChatMessage, type DraftChip, type Mode, type PreferencePick, type Prefs, type ViewState } from '../core/types';
import { setLocale, t } from '../i18n';
import type { ToWebview } from '../protocol';
import { ViewReceiver } from '../viewSync';
import { Composer, commandKey, type ComposerHandle, type CommandLists } from './components/Composer';
import { EmptyState } from './components/EmptyState';
import { QueueList } from './components/QueueList';
import { Header } from './components/Header';
import { LookStyles } from './components/Looks';
import { MessageActions, MessageView, RoundHeader } from './components/MessageView';
import type { ReviewChoice } from './components/ReviewPicker';
import { StopChoice, type StopChoosing } from './components/StopChoice';
import { TrustNotice } from './components/TrustNotice';
import { ChatLinks, useChatLinks } from './chatLinks';
import { enterChat } from './previews';
import { pageSuggestion } from './suggestion';
import { awayStop, jobPlaces } from './jobText';
import { usePressed } from './pressed';
import { messageRows, type Piece } from './util';
import { loadUiState, post, saveUiState } from './vscode';

// Keep the memoized responder stable unless a linked source card changes.
const incomingCards = new WeakMap<ChatMessage, (QuestionCard | undefined)[]>();
function linkedCards(m: ChatMessage, byId: ReadonlyMap<string, ChatMessage>) {
  if (!m.incoming?.length) return;
  const cards = m.incoming.map((ref) => byId.get(ref.source)?.questions?.find((card) => card.id === ref.id));
  const old = incomingCards.get(m);
  if (old && old.length === cards.length && cards.every((card, i) => card === old[i])) return old;
  incomingCards.set(m, cards);
  return cards;
}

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
  const chatLinks = useChatLinks(state);
  const composer = useRef<ComposerHandle>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastTop = useRef(0);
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
  const only = choosing?.only;
  const chosen = (state?.conversation.messages ?? []).filter((m) => !only || only.includes(m.id));
  const work = stopWork(chosen);
  const workKey = `${conversationId}|${work.runs.join()}|${work.tasks.join()}`;
  // The choice follows the work: changed, it is asked again for what runs now; no background task left, it goes.
  useEffect(
    () => setChoosing((c) => (!c ? c : !work.tasks.length ? null : sameStopWork(c, work) ? c : { only: c.only, runs: work.runs, tasks: work.tasks })),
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
        if (next) {
          enterChat(next.conversation.id);
          setState(next);
        }
        else sync();
      }
      if (e.data?.type === 'turnStop') {
        const r = e.data;
        setChoosing((c) => (!c || r.ok ? null : { ...c, sent: false, note: r.reason }));
      }
      if (e.data?.type === 'takeDraft') {
        if (composer.current) composer.current.takeDraft();
        else {
          const saved = loadUiState<{ draft: string; chips: DraftChip[]; attachments: string[] }>();
          saveUiState({ draft: '', chips: [], attachments: [], chatMissingNote: false });
          post({ type: 'sidebarDraft', draft: { text: saved.draft ?? '', attachments: saved.attachments ?? [], chips: saved.chips ?? [] } });
        }
      }
      if (e.data?.type === 'mention') setMention(e.data.name);
      if (e.data?.type === 'draft') setDraft(e.data.text);
      if (e.data?.type === 'commands') {
        const { agent, autonomy, commands: list, error } = e.data;
        setCommands((c) => ({ ...c, [commandKey(agent, autonomy)]: { list, error } }));
      }
    };
    const refreshHistory = () => post({ type: 'syncHistory' });
    window.addEventListener('focus', refreshHistory);
    window.addEventListener('message', onMessage);
    document.addEventListener('visibilitychange', sync);
    const onFocus = () => post({ type: 'focus' });
    window.addEventListener('focus', onFocus);
    post({ type: 'ready' });
    return () => {
      window.removeEventListener('focus', refreshHistory);
      window.removeEventListener('message', onMessage);
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  // Follow the stream while the user is at the bottom; leave them alone when they scroll up.
  const follow = () => {
    const el = scroller.current;
    if (!el || !stick.current) return;
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  };
  useLayoutEffect(follow, [state]);

  useEffect(() => {
    stick.current = true;
    setAtBottom(true);
  }, [conversationId]);

  useHistoryFocus(state?.historyFocus, conversationId, scroller, stick);

  // Which chat this view shows, for VS Code to hand back if it restores the panel after a reload.
  useEffect(() => {
    if (conversationId && prefs) saveUiState({ ...panelMemory(conversationId, hasMessages, prefs) });
  }, [conversationId, hasMessages, prefs]);

  // Content also grows without a state change (fonts, expanding tool lists): keep following it.
  useEffect(() => {
    const el = scroller.current;
    const inner = el?.firstElementChild;
    if (!el || !inner) return;
    const ro = new ResizeObserver(follow);
    ro.observe(inner);
    ro.observe(el); // Expanding the pending list also changes the available chat height.
    return () => ro.disconnect();
  }, [!!state]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    // A picture can grow the chat before the event for our own scroll arrives: only moving up means the user left.
    if (bottom) stick.current = true;
    else if (el.scrollTop < lastTop.current) stick.current = false;
    lastTop.current = el.scrollTop;
    setAtBottom(bottom);
  };

  const scrollDown = () => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    stick.current = true;
  };

  const updatePrefs = useCallback((p: Prefs, picked?: PreferencePick) => {
    setLocalPrefs(p);
    post({ type: 'prefs', prefs: p, picked });
  }, []);

  const pick = useCallback((text: string, mode: Mode) => composer.current?.fill(text, mode), []);

  const askStop = (runs: ChatMessage[], only?: string[]) => {
    const { tasks, runs: live } = stopWork(runs);
    // Background tasks would end with their run: which of them to stop is asked first.
    setChoosing(tasks.length ? { only, runs: live, tasks } : null);
    if (!tasks.length) post({ type: 'stop', only });
  };
  const stopRuns = useCallback((runs: ChatMessage[]) => askStop(runs, runs.map((m) => m.id)), []);

  const blocked = !!state?.historyBlock;
  // Another window works here on a job: its questions and its stop go there, and all else stays closed (P01S34C05).
  const away = blocked ? state?.away : undefined;
  const there = away && awayStop(state!.conversation.messages, state!.jobs);
  const [stopPressed, pressStop] = usePressed(JSON.stringify([conversationId, there?.runs, there?.stopping]));
  const busy = blocked || !!state?.running || !state?.trusted;
  const agents = useMemo(() => (state && prefs ? withMembers(state.agents, prefs) : []), [state?.agents, prefs]);
  // Quotas can expire during a stream, even if the agent data itself has not changed.
  const spent = spentUntil(agents.find((a) => a.id === prefs?.reviewer)?.limits);
  const actions = useMemo(() => {
    if (!prefs) return null;
    const review: ReviewChoice = { agents, reviewer: prefs.reviewer, pick: (id) => updatePrefs(pickReviewer(prefs, id), 'reviewer') };
    return { busy, review, attach: (image: string) => composer.current?.attach(image), ...(!blocked && { stop: stopRuns }) };
  }, [busy, blocked, agents, prefs, spent, updatePrefs]);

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
  // Index discussion participants once, preserving the message order and repeated names.
  const rounds = new Map<string, string[]>();
  for (const m of messages) {
    if (!m.round || !m.agent || m.kind === 'synthesis') continue;
    const labels = rounds.get(m.round) ?? [];
    labels.push(agentName(m.agent));
    rounds.set(m.round, labels);
  }
  const outOfQuota = new Set(state.agents.filter((a) => exhaustedUntil(a.limits)).map((a) => a.id));
  const handOver = (m: ChatMessage) => (m.status === 'error' || m.status === 'stopped') && !!m.agent && outOfQuota.has(m.agent);
  const byId = new Map(messages.map((m) => [m.id, m]));
  const places = jobPlaces(messages);
  const day = new Date().toDateString();
  const view = (m: ChatMessage, piece?: Piece) => (
    <ChatLinks.Provider value={chatLinks}>
      <MessageView
        message={m}
        blocked={blocked && !(away && m.jobRun) && !!m.questions?.length}
        away={m.jobRun && m.questions?.length ? away : undefined}
        incoming={linkedCards(m, byId)}
        jobs={m.jobs || m.job ? state.jobs : undefined}
        place={places.get(m.id)}
        handOver={handOver(m)}
        piece={piece}
        locale={state.locale}
        looks={state.looks}
        extraMembers={state.extraMembers}
        day={day}
      />
    </ChatLinks.Provider>
  );

  return (
    <div className="app" data-vscode-context={JSON.stringify({ chat: conversationId })}>
      <LookStyles looks={state.looks} />
      <Header state={{ ...state, agents }} prefs={prefs} onPrefs={updatePrefs} onStop={blocked ? undefined : stopRuns} />
      {(state.historyBlock || state.historyProblem) && (
        <div className="save-warning" role="status">{t().host.shared[state.historyBlock ?? 'broken']}</div>
      )}
      {state.numbersBroken && <div className="save-warning" role="status">{t().host.shared.numbers}</div>}
      {state.saveStatus && (
        <div className="save-warning" role="status" title={t().save.hint}>
          <span>{t().save[state.saveStatus]}</span>
          <button disabled={blocked || state.saveStatus === 'retrying'} onClick={() => post({ type: 'retrySave', id: state.conversation.id })}>
            {t().save.retry}
          </button>
        </div>
      )}
      <MessageActions.Provider value={actions}>
        <div className="messages" ref={scroller} onScroll={onScroll}>
          <div className="messages-inner">
            {messages.length === 0 ? (
              <EmptyState agents={agents} checking={state.checking} workspace={state.workspace} trusted={state.trusted} onPick={pick} />
            ) : (
              messageRows(messages).map(({ key, message: m, index: i, piece }) => {
                const startsRound =
                  piece?.first !== false && m.round && (m.kind === 'brainstorm' || m.kind === 'debate') && messages[i - 1]?.round !== m.round;
                return (
                  <div key={key} data-message={m.id} id={`msg-${key}`}>
                    {startsRound && <RoundHeader kind={m.kind!} agents={rounds.get(m.round!)?.join(', ') ?? ''} locale={state.locale} />}
                    {view(m, piece)}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </MessageActions.Provider>
      {!atBottom && messages.length > 0 && (
        <div className="scroll-anchor">
          <button className="scroll-down" onClick={scrollDown} title={t().scrollDown}>
            <i className="codicon codicon-arrow-down" />
          </button>
        </div>
      )}
      {state.queue.some((item) => !item.handoff && !item.job) && waitingForUser(state.conversation) && (
        <div className="question-queued" role="status">{t().question.queued}</div>
      )}
      {state.trusted ? (
        <Composer
          blocked={!!state.historyBlock}
          ref={composer}
          prefs={prefs}
          onPrefs={updatePrefs}
          agents={agents}
          running={state.running || !!away}
          pending={<QueueList key={conversationId} queue={state.queue} followups={state.historyBlock ? undefined : state.conversation.followups} />}
          discussionAutonomy={state.discussionAutonomy}
          sendMode={state.sendMode}
          chatMissing={state.chatMissing}
          incomingDraft={state.incomingDraft}
          suggestion={pageSuggestion(state)}
          returned={state.returned}
          commands={commands}
          sessions={state.conversation.sessions}
          chat={state.conversation.id}
          project={state.historyProject}
          number={state.number}
          onStop={() => {
            if (there) {
              // The whole job is stopped, with what runs in the background: nothing is left to choose.
              post({ type: 'stop', ...(there.runs.length && { only: there.runs }) });
              pressStop();
            } else if (choosing && !only) setChoosing(null);
            else askStop(messages);
          }}
          stopping={state.stopping || there?.stopping || (!!there && stopPressed)}
          above={choosing && <StopChoice work={work} who={only && chosen[0]?.agent && agentName(chosen[0].agent)} chat={state.conversation.id} choosing={choosing} onChoosing={setChoosing} />}
        />
      ) : (
        <TrustNotice workspace={state.workspace} />
      )}
    </div>
  );
}
