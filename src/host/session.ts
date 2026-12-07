import { randomUUID } from 'node:crypto';
import type * as vscode from 'vscode';
import { chatMembers, withValidMembers, withValidReviewer } from '../core/members';
import { withValidRoles, withoutRoles } from '../core/roles';
import { newConversation, Orchestrator, type OrchestratorDeps } from '../core/orchestrator';
import type { ComposerDraft, Conversation, Prefs } from '../core/types';
import type { ToHost } from '../protocol';
import type { ConversationStore } from './store';

type RunRequest = Extract<ToHost, { type: 'send' | 'stop' | 'review' | 'fix' | 'rerun' | 'debate' | 'continueTeam' | 'unqueue' | 'sendQueued' | 'retract' }>;
export type SharedDeps = Omit<OrchestratorDeps, 'onChange' | 'onRunStart' | 'onSettled' | 'hasQueued'>;
type SendRequest = Extract<RunRequest, { type: 'send' }>;
/** A queued message, with an ID of its own for the view to act on. Those sent ahead never wait here (P01S04 D6). */
type Queued = SendRequest & { id: string };

export class ChatSession {
  readonly orch: Orchestrator;
  readonly queue: Queued[] = [];
  panel?: vscode.WebviewPanel;
  webview?: vscode.Webview;
  chatMissing = false;
  incomingDraft?: ComposerDraft;
  private pendingSave?: Conversation;
  private saveTimer?: NodeJS.Timeout;
  private closing = false;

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
      hasQueued: () => this.queue.length > 0,
      // The text waits in the chat until the view has it: saved now, a reload before that still finds it.
      onReturned: (conv) => {
        void store.save(conv, this.kind === 'sidebar' && conv === this.orch.conversation).then(historyChanged);
        this.changed();
      },
    });
  }

  setPrefs(value: Prefs): void {
    const prefs = withValidRoles(withValidReviewer(withValidMembers(value)));
    this.prefs = prefs;
    this.savePrefs(prefs);
    this.changed();
  }

  async run(m: RunRequest): Promise<void> {
    switch (m.type) {
      case 'send': {
        this.setPrefs(m.prefs);
        if (!m.text.trim()) return;
        // Roles are picked on the desktop (P01S08): a message from the phone is routed as before, the chat keeps its roles.
        const sent = m.phone ? { ...m, prefs: withoutRoles(m.prefs) } : m;
        if (this.orch.running && sent.priority) return this.sendAhead(sent.text, sent.prefs);
        if (this.orch.running) {
          this.queue.push({ ...sent, id: randomUUID() });
          return this.changed();
        }
        return this.orch.send(sent.text, sent.prefs);
      }
      case 'stop':
        this.queue.length = 0;
        return this.orch.stop();
      case 'unqueue':
        this.queue.splice(m.index, 1);
        return this.changed();
      case 'sendQueued': {
        // Gone from the queue meanwhile: nothing to do.
        const item = this.queue.find((q) => q.id === m.id);
        if (!item) return;
        this.queue.splice(this.queue.indexOf(item), 1);
        if (!this.orch.running) return this.orch.send(item.text, item.prefs);
        return this.sendAhead(item.text, item.prefs);
      }
      case 'retract':
        // Read meanwhile, or back already: nothing to return.
        if (!this.orch.retract(m.id)) return;
        this.next();
        return this.changed();
      case 'review': return this.orch.review(m.id, this.prefs, m.reviewer);
      case 'fix': return this.orch.fix(m.id, this.prefs);
      case 'rerun': return this.orch.rerun(m.id, this.prefsFor(m), m.stronger);
      case 'debate': return this.orch.debate(m.round, this.prefsFor(m));
      case 'continueTeam': return this.orch.continueTeam(m.id, this.prefsFor(m));
    }
  }

  /** The chat's prefs for a request; from the phone, without the roles picked on the desktop (P01S08). */
  private prefsFor(m: { phone?: boolean }): Prefs {
    return m.phone ? withoutRoles(this.prefs) : this.prefs;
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
   * a busy one gets the message hanging under its run and reads it right after (D6). Several or everyone: each one
   * that way (D7 a). Nothing waits in the queue, and other chats are untouched.
   */
  private async sendAhead(text: string, prefs: Prefs): Promise<void> {
    const id = randomUUID();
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
    // Busy recipients get it under their work; the others answer aside, read-only, also when the work ended while the
    // router was choosing: what was sent ahead keeps its rules.
    const idle = r.to.filter((agent) => !this.orch.hang(id, text, agent, sent));
    this.persist();
    this.changed();
    if (idle.length) return this.orch.ask(text, prefs, idle, id);
  }

  /** Starts the next queued message once the chat is free; a message sent ahead still waiting for the router goes first. */
  private next(): void {
    const next = this.queue[0];
    if (this.orch.running || this.orch.holding || !next) return;
    this.queue.shift();
    void this.orch.send(next.text, next.prefs);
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
