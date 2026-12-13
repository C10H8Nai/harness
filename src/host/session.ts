import { randomUUID } from 'node:crypto';
import type * as vscode from 'vscode';
import { chatMembers, withValidMembers } from '../core/members';
import { newConversation, Orchestrator, parseMentions, type OrchestratorDeps } from '../core/orchestrator';
import type { AgentId, Conversation, Prefs, QueuedView } from '../core/types';
import type { ToHost, ToWebview } from '../protocol';
import type { ConversationStore } from './store';

type RunRequest = Extract<ToHost, { type: 'send' | 'stop' | 'review' | 'fix' | 'rerun' | 'debate' | 'continueTeam' | 'unqueue' | 'sendQueued' | 'retract' }>;
export type SharedDeps = Omit<OrchestratorDeps, 'onChange' | 'onRunStart' | 'onSettled' | 'hasQueued'>;
type SendRequest = Extract<RunRequest, { type: 'send' }>;
/** A queued message, with an ID of its own for the view to act on. Those sent ahead never wait here (P01S04 D6). */
type Queued = SendRequest & { id: string; recipients?: QueuedView['recipients']; handoff?: (current: Prefs) => Promise<void>; phone?: boolean };

export class ChatSession {
  readonly orch: Orchestrator;
  readonly queue: Queued[] = [];
  panel?: vscode.WebviewPanel;
  webview?: vscode.Webview;
  chatMissing = false;
  incomingDraft?: string;
  /** Settles once the latest message sent ahead is written into the turns that take it (P01S04C03). */
  private placed: Promise<void> = Promise.resolve();
  private pendingSave?: Conversation;
  private saveTimer?: NodeJS.Timeout;
  private closing = false;
  private fromPhone = false;

  constructor(
    public kind: 'sidebar' | 'panel',
    public prefs: Prefs,
    deps: SharedDeps,
    private readonly store: ConversationStore,
    private readonly changed: () => void,
    private readonly historyChanged: () => void,
    private readonly savePrefs: (prefs: Prefs) => void,
  ) {
    this.orch = new Orchestrator({
      ...deps,
      // Read at each dispatch: a pick changed mid-run applies to the work that starts after it.
      available: () => chatMembers(deps.available(), this.prefs),
      excluded: () => {
        const all = deps.available();
        const members = chatMembers(all, this.prefs);
        return all.filter((id) => !members.includes(id));
      },
      onChange: changed,
      onRunStart: () => this.persist(),
      onSettled: (conv) => this.settled(conv),
      fromPhone: () => this.fromPhone,
      currentPrefs: () => this.prefs,
      hasQueued: () => this.queue.some((item) => !item.handoff),
      enqueueHandoff: (text, recipient, handoff) => {
        this.queue.push({ type: 'send', id: randomUUID(), text, prefs: this.prefs, recipients: [recipient], handoff });
        this.changed();
      },
      // The text waits in the chat until the view has it: saved now, a reload before that still finds it.
      onReturned: (conv) => {
        void store.save(conv, this.kind === 'sidebar' && conv === this.orch.conversation).then(historyChanged);
        this.changed();
      },
    });
  }

  setPrefs(value: Prefs): void {
    const prefs = withValidMembers(value);
    this.prefs = prefs;
    this.savePrefs(prefs);
    this.changed();
  }

  async run(m: RunRequest, phone = false): Promise<void> {
    if (!this.orch.running) this.fromPhone = phone;
    switch (m.type) {
      case 'send':
        this.setPrefs(m.prefs);
        if (!m.text.trim()) return;
        if (this.orch.running && m.priority) return this.sendAhead(m.text, m.prefs);
        if (this.orch.running) {
          const first = this.queue.findIndex((item) => item.handoff);
          // Resolve display labels once, not on every streaming update.
          const { agents, all } = parseMentions(m.text);
          const recipients = all ? 'all' : agents.length ? agents : undefined;
          this.queue.splice(first < 0 ? this.queue.length : first, 0, { ...m, id: randomUUID(), recipients, ...(phone && { phone }) });
          return this.changed();
        }
        return this.orch.send(m.text, m.prefs);
      case 'stop': {
        // Chosen for work that has changed since (P01S14C02): the view shows what runs now and asks again.
        if (m.runs && !this.orch.sameWork(m.chat, { runs: m.runs, tasks: m.tasks ?? [] })) return this.changed();
        if (m.turn) {
          // The rest of the work goes on, the queue too.
          const result = await this.orch.stopTurn();
          void this.webview?.postMessage({ type: 'turnStop', ...result } satisfies ToWebview);
          return;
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
        // Only the user can send their own text ahead.
        const item = this.queue.find((q) => q.id === m.id);
        if (!item || item.handoff) return;
        this.queue.splice(this.queue.indexOf(item), 1);
        if (!this.orch.running) return this.orch.send(item.text, item.prefs);
        return this.sendAhead(item.text, item.prefs);
      }
      case 'retract':
        // Read meanwhile, or back already: nothing to return.
        if (!this.orch.retract(m.id)) return;
        this.next();
        return this.changed();
      case 'review': return this.orch.review(m.id, this.prefs);
      case 'fix': return this.orch.fix(m.id, this.prefs);
      case 'rerun': return this.orch.rerun(m.id, this.prefs, m.stronger);
      case 'debate': return this.orch.debate(m.round, this.prefs);
      case 'continueTeam': return this.orch.continueTeam(m.id, this.prefs);
    }
  }

  load(conv = newConversation()): Promise<void> {
    void this.flush();
    this.queue.length = 0;
    this.orch.load(conv);
    return this.kind === 'sidebar' ? this.store.setLast(conv.messages.length ? conv.id : undefined) : Promise.resolve();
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
  private async sendAhead(text: string, prefs: Prefs): Promise<void> {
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
      const r = await this.orch.recipients(text, prefs);
      // Taken back, stopped, or another chat loaded while the router was choosing: the text is back in the input.
      const sent = this.orch.release(id);
      if (sent === undefined || !r) {
        this.next();
        return this.changed();
      }
      // Busy recipients keep a pending copy. Others answer aside, read-only, even when the work ended while the
      // router was choosing: what was sent ahead keeps its rules.
      const idle = r.to.filter((agent) => !this.orch.hang(id, text, agent, sent));
      found(r.to.filter((agent) => !idle.includes(agent)));
      this.persist();
      this.changed();
      if (idle.length) await this.orch.ask(text, prefs, idle, id);
    } finally {
      found([]);
    }
  }

  /** Starts the next queued message once the chat is free; a message sent ahead still waiting for the router goes first. */
  private next(): void {
    const next = this.queue[0];
    if (this.orch.running || this.orch.holding || !next) return;
    this.queue.shift();
    this.fromPhone = !!next.phone;
    if (next.handoff) void next.handoff(this.prefs);
    else void this.orch.send(next.text, next.prefs);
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
