import type { JobDesk } from './jobDesk';
import { randomUUID } from 'node:crypto';
import type * as vscode from 'vscode';
import { chatMembers } from '../core/members';
import { withValidPrefs } from '../core/restore';
import { pickedFor, withoutRoles, type PrefsChange } from '../core/roles';
import { parseMentions, type Addressees } from '../core/mentions';
import { newConversation, Orchestrator, type OrchestratorDeps } from '../core/orchestrator';
import { keptChat, type AgentId, type Job, type ComposerDraft, type Conversation, type PreferencePick, type Prefs, type QueuedView } from '../core/types';
import type { ToHost, ToWebview } from '../protocol';
import type { ConversationStore } from './store';

type RunRequest = Extract<ToHost, { type: 'send' | 'stop' | 'review' | 'fix' | 'rerun' | 'debate' | 'continueTeam' | 'unqueue' | 'sendQueued' | 'retract' }>;
export type SharedDeps = Omit<OrchestratorDeps, 'onChange' | 'onRunStart' | 'onSettled' | 'onCheckpoint' | 'hasQueued'> & { desk?: JobDesk };
/** `addressees`: whom it goes to, settled when it was sent (P01S25C02), however long it waits. */
type SendRequest = Extract<RunRequest, { type: 'send' }> & { addressees?: Addressees; during?: Job };
/** A queued message, with an ID of its own for the view to act on. Those sent ahead never wait here (P01S04 D6). */
type Queued = SendRequest & { id: string; at: number; recipients?: QueuedView['recipients']; handoff?: (current: Prefs) => Promise<void> };

export class ChatSession {
  readonly orch: Orchestrator;
  readonly queue: Queued[] = [];
  readonly historyPages = { pinned: 1, recent: 1, archived: 1 };
  panel?: vscode.WebviewPanel;
  webview?: vscode.Webview;
  chatMissing = false;
  incomingDraft?: ComposerDraft;
  /** Settles once the latest message sent ahead is written into the turns that take it (P01S04C03). */
  private placed: Promise<void> = Promise.resolve();
  private pendingSave?: Conversation;
  private saveTimer?: NodeJS.Timeout;
  private closing = false;
  /** The phone started the run in progress (P01S01C03): it goes on when the tab is closed. */
  private fromPhone = false;
  // A new CLI, timer wake-up or team task is still part of the same request.
  private workAt = 0;

  constructor(
    public kind: 'sidebar' | 'panel' | 'background',
    public prefs: Prefs,
    readonly deps: SharedDeps,
    private readonly store: ConversationStore,
    private readonly changed: () => void,
    private readonly historyChanged: () => void,
    private readonly savePrefs: (prefs: Prefs, change?: PrefsChange) => void,
  ) {
    this.orch = new Orchestrator({
      ...deps,
      scheduled: store.shared && deps.desk ? {
        list: c => deps.desk!.scheduled(c),
        release: (owner, id, args) => deps.desk!.releaseScheduled(this, owner, id, args),
      } : undefined,
      jobs: store.shared && deps.desk ? (...args) => deps.desk!.send(this, ...args) : undefined,
      chats: store.shared ? {
        list: id => store.otherChats(id),
        read: (id, number) => store.readChat(id, number),
        number: id => store.numbers?.get(id),
      } : undefined,
      // Read at each dispatch: a pick changed mid-run applies to the work that starts after it.
      available: () => chatMembers(deps.available(), this.jobPrefs ?? this.prefs),
      excluded: () => {
        const all = deps.available();
        const members = chatMembers(all, this.jobPrefs ?? this.prefs);
        return all.filter((id) => !members.includes(id));
      },
      onChange: changed,
      onRunStart: () => this.persist(),
      onSettled: (conv) => this.settled(conv),
      // Mid-run saves (P01S13): a chat left for another tab's history is saved without becoming the last one opened.
      onJobQuestion: () => deps.desk?.notify(),
      onCheckpoint: (conv) => void store.save(conv, this.kind === 'sidebar' && conv === this.orch.conversation),
      currentPrefs: () => this.jobPrefs ?? this.prefs,
      hasQueued: () => this.queue.some((item) => !item.handoff),
      enqueueHandoff: (text, recipient, handoff) => {
        this.queue.push({ type: 'send', at: this.workAt, id: randomUUID(), text, prefs: this.prefs, recipients: [recipient], handoff });
        this.changed();
      },
      fromPhone: () => this.fromPhone,
      // The text waits in the chat until the view has it: saved now, a reload before that still finds it.
      onReturned: (conv) => {
        void store.save(conv, this.kind === 'sidebar' && conv === this.orch.conversation).then(historyChanged);
        this.changed();
      },
    });
  }

  /** The user changed a setting of this chat: new tabs start from that choice. */
  setPrefs(value: Prefs, picked?: PreferencePick, localOnly = false): Promise<void> {
    // The roster may have shrunk since: a member who is gone is no change made here.
    this.usePrefs(value, localOnly ? undefined : { before: withValidPrefs(this.prefs), picked });
    const chat = this.orch.conversation;
    if (!this.deps.desk || !keptChat(chat) || !this.store.shared?.entry(chat.id)) return Promise.resolve();
    const prefs = this.prefs;
    // A settings-only edit must survive closing the tab without another send. Acquire the writer and
    // apply only the prefs to its latest copy, leaving the sidebar target and phone history alone.
    return this.store.command(chat.id, async () => {
      await this.store.use(chat, async latest => {
        latest.prefs = prefs;
        await this.store.save(latest, false, 'live');
      });
    });
  }

  /** A message arrives with its chat's settings. Sending it is no new choice for other tabs. */
  usePrefs(value: Prefs, change?: PrefsChange): void {
    this.prefs = withValidPrefs(value);
    if (this.deps.desk) this.orch.conversation.prefs = this.prefs;
    this.savePrefs(this.prefs, change);
    this.changed();
  }

  /** `phone`: the request came from Telegram, whose runs go on when the tab is closed (P01S01C03). */
  async run(m: RunRequest, phone = false, at = Date.now()): Promise<void> {
    switch (m.type) {
      case 'send': {
        this.usePrefs(m.prefs);
        if (!m.text.trim()) return;
        // Roles are picked on the desktop (P01S08): a message from the phone is routed as before, the chat keeps its roles.
        const sent: SendRequest = m.phone ? { ...m, prefs: withoutRoles(m.prefs) } : { ...m, addressees: this.orch.addressees(m.text, m.to) };
        const desk = phone || m.phone ? undefined : this.deps.desk;
        const paused = desk?.paused(this, sent.text);
        if (desk && paused) return desk.resume(this, paused, sent.text);
        const job = desk?.current(this);
        if (desk && job) {
          if (this.job === job.id && desk.join(this, job, sent.text)) return;
          if (!this.job && !this.orch.running && await desk.intervene(this, job, sent.text, sent.addressees?.agents[0], at)) return;
          if (job.to.chat === this.orch.conversation.id) sent.during = job;
        }
        if (sent.priority && this.orch.running && (!this.job || this.orch.integratingJob)) return this.sendAhead(sent, at);
        if (this.job || this.orch.running) {
          const first = this.queue.findIndex((item) => item.handoff);
          // Resolve display labels once, not on every streaming update.
          const { agents, all } = sent.addressees ?? parseMentions(sent.text, phone);
          const owner = sent.prefs.mode === 'auto' ? pickedFor(sent.prefs, 'owner') : undefined;
          const recipients = all ? 'all' : agents.length ? agents : owner ? [owner] : undefined;
          const id = randomUUID();
          this.queue.splice(first < 0 ? this.queue.length : first, 0, { ...sent, id, at, recipients, ...(phone && { phone }) });
          if (job && job.id === this.job) desk?.offer(this, job, id, sent.text);
          return this.changed();
        }
        this.begin(phone, at);
        return this.start(sent);
      }
      case 'stop': {
        // Chosen for work that has changed since (P01S14C02): the view shows what runs now and asks again.
        if (m.runs && !this.orch.sameWork(m.chat, { runs: m.runs, tasks: m.tasks ?? [] }, m.only)) return this.changed();
        if (m.turn) {
          // The rest of the work goes on, the queue too.
          const result = await this.orch.stopTurn(m.only);
          void this.webview?.postMessage({ type: 'turnStop', ...result } satisfies ToWebview);
          return;
        }
        if (m.only) {
          this.orch.stopRuns(m.only);
          // What was waiting for them went back to the input, or to the others: a reload right after keeps that.
          return this.persist();
        }
        this.queue.length = 0;
        return phone ? this.orch.stop() : this.orch.halt();
      }
      case 'unqueue': {
        // Taken back (P01S04 D9): its text goes to the input like a message sent ahead (D7 b). By ID, since the queue
        // may have moved on since the click.
        const item = this.queue.find((q) => q.id === m.id);
        if (!item) return;
        this.queue.splice(this.queue.indexOf(item), 1);
        if (!item.handoff) this.orch.giveBackQueued(item.id, item.text);
        return this.changed();
      }
      case 'sendQueued': {
        if (this.job && !this.orch.integratingJob) return this.changed();
        // Only the user can send their own text ahead.
        const item = this.queue.find((q) => q.id === m.id);
        if (!item || item.handoff) return;
        this.queue.splice(this.queue.indexOf(item), 1);
        if (!this.orch.running) {
          this.begin(!!item.phone, item.at);
          return this.start(item);
        }
        return this.sendAhead(item, item.at);
      }
      case 'retract':
        // Read meanwhile, or back already: nothing to return.
        if (!this.orch.retract(m.id)) return;
        this.next();
        return this.changed();
      case 'review': this.begin(phone, at); return this.orch.review(m.id, this.prefs, m.reviewer);
      case 'fix': this.begin(phone, at); return this.orch.fix(m.id, this.prefs);
      case 'rerun': this.begin(phone, at); return this.orch.rerun(m.id, this.prefsFor(m), m.stronger);
      case 'debate': this.begin(phone, at); return this.orch.debate(m.round, this.prefsFor(m));
      case 'continueTeam': this.begin(phone, at); return this.orch.continueTeam(m.id, this.prefsFor(m));
    }
  }

  /** The chat's prefs for a request; from the phone, without the roles picked on the desktop (P01S08). */
  private prefsFor(m: { phone?: boolean }): Prefs {
    return m.phone ? withoutRoles(this.prefs) : this.prefs;
  }

  job?: string;
  private jobPrefs?: Prefs;

  async withJob(id: string, at: number, background: Prefs | undefined, work: () => Promise<void>): Promise<void> {
    if (this.job || this.queue.length || this.orch.running || this.orch.holding || this.closing) return;
    this.job = id;
    this.begin(false, at);
    this.jobPrefs = background;
    if (!background) this.orch.conversation.prefs = this.prefs;
    try { await work(); }
    finally {
      this.jobPrefs = undefined;
      this.job = undefined;
      this.next();
      this.changed();
    }
  }

  private start(m: SendRequest): Promise<void> {
    return this.orch.send(m.text, m.prefs, undefined, m.addressees, undefined, m.during && this.deps.desk?.notice(m.during), this.workAt);
  }

  begin(phone: boolean, at: number): void {
    if (!this.orch.running) {
      this.fromPhone = phone;
      this.workAt = at;
    }
  }

  /** Old handoffs can still be queued behind a newer user message. */
  clearThrough(at: number): boolean {
    const keep = this.queue.filter(item => item.at > at);
    if (keep.length === this.queue.length) return false;
    this.queue.splice(0, this.queue.length, ...keep);
    this.changed();
    return true;
  }

  workThrough(at: number) {
    if (!this.job && !this.orch.running && !this.orch.holding) return 'idle';
    return this.workAt > at ? 'newer' : 'active';
  }

  /**
   * The CEO closed this tab (P01S01C03 D10): the work started on the desktop stops and its queued messages go. A run
   * the phone started, and what the phone queued, go on, as Telegram expects.
   */
  close(): void {
    const phone = this.queue.filter((q) => q.phone);
    this.queue.splice(0, this.queue.length, ...phone);
    // The desk checks whether an observer still has a tab before stopping a job.
    if (this.orch.running && !this.fromPhone && !this.job) this.orch.halt();
    this.changed();
  }

  /** Names the chat on screen (P01S01C04) and saves it, empty or not; the history lists it by that name. */
  async rename(name: string): Promise<void> {
    const conv = this.orch.conversation;
    conv.name = name;
    this.changed();
    await this.store.save(conv, this.kind === 'sidebar');
    this.historyChanged();
  }

  load(conv = newConversation()): Promise<void> {
    void this.flush();
    this.queue.length = 0;
    if (this.deps.desk) conv.prefs = this.prefs;
    this.orch.load(conv, !!this.store.blocked(conv));
    void this.store.opened(conv);
    return this.kind === 'sidebar' ? this.store.setLast(keptChat(conv) ? conv.id : undefined) : Promise.resolve();
  }

  private settled(conv: Conversation): void {
    if (this.closing) return;
    if (this.pendingSave && this.pendingSave !== conv) void this.flush();
    clearTimeout(this.saveTimer);
    this.pendingSave = conv;
    this.saveTimer = setTimeout(() => void this.flush().then(this.historyChanged), 300);
    this.next();
    this.changed();
  }

  /**
   * "Send ahead" while this chat is busy (P01S04): idle recipients answer at once, read-only, next to the running work;
   * a busy one gets a copy tied to its active run (D6). Several or everyone: each one
   * that way (D7 a). Nothing waits in the queue, and other chats are untouched.
   */
  private async sendAhead({ text, prefs, addressees }: SendRequest, at: number): Promise<void> {
    const id = randomUUID();
    // Written into turns in the order sent (P01S04C03): a correction sent while the router still places the message
    // before it must not reach the agent first. `busy`: its busy recipients once found, none if it doesn't get that far.
    let found!: (busy: AgentId[]) => void;
    const busy = new Promise<AgentId[]>((r) => (found = r));
    this.placed = Promise.all([busy, this.placed]).then(([agents]) => {
      // A busy one whose CLI takes messages mid-turn reads it after its current step instead.
      for (const agent of agents) void this.orch.steer(id, agent).then((how) => how !== 'unsupported' && this.persist());
    });
    try {
      this.orch.hold(id, text);
      this.persist();
      this.changed();
      const r = await this.orch.recipients(text, prefs, addressees);
      // Taken back, stopped, or another chat loaded while the router was choosing: the text is back in the input.
      const sent = this.orch.release(id);
      if (sent === undefined || !r) {
        this.next();
        return this.changed();
      }
      // Busy recipients keep a pending copy. Others answer aside, read-only, even when the work ended while the
      // router was choosing: what was sent ahead keeps its rules.
      const idle = r.to.filter((agent) => !this.orch.hang(id, text, agent, sent, r.together, r.gone, at));
      found(r.to.filter((agent) => !idle.includes(agent)));
      this.persist();
      this.changed();
      if (idle.length) await this.orch.ask(text, prefs, idle, id, r.together, r.gone);
    } finally {
      found([]);
    }
  }

  /** Starts the next queued message once the chat is free; a message sent ahead still waiting for the router goes first. */
  private next(): void {
    const next = this.queue[0];
    if (this.job || this.orch.running || this.orch.holding || !next) return;
    this.queue.shift();
    this.begin(!!next.phone, next.at);
    if (next.handoff) void next.handoff(this.prefs);
    else void this.start(next);
  }

  /** The view put these taken-back texts into its input (P01S04 D7 b). */
  received(ids: string[]): void {
    if (this.orch.received(ids)) this.persist();
  }

  /** Saves the chat now: a message that starts running, or one sent ahead, survives a reload right after. */
  private persist(): void {
    void this.store.save(this.orch.conversation, this.kind === 'sidebar').then(this.historyChanged);
  }

  flush(): Promise<void> {
    clearTimeout(this.saveTimer);
    const conv = this.pendingSave;
    this.pendingSave = undefined;
    return conv ? this.store.save(conv, this.kind === 'sidebar' && conv === this.orch.conversation) : Promise.resolve();
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    this.queue.length = 0;
    // What was sent ahead and not read stays with the chat: restored, it goes back to the input.
    this.orch.stop(true);
    await this.flush();
    await this.store.save(this.orch.conversation, this.kind === 'sidebar');
  }
}
