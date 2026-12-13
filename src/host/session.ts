import { randomUUID } from 'node:crypto';
import type * as vscode from 'vscode';
import { chatMembers, withValidMembers } from '../core/members';
import { withValidRoles, withoutRoles } from '../core/roles';
import { newConversation, Orchestrator, type OrchestratorDeps } from '../core/orchestrator';
import type { AgentId, Conversation, PreferencePick, Prefs } from '../core/types';
import type { ToHost } from '../protocol';
import type { ConversationStore } from './store';

type RunRequest = Extract<ToHost, { type: 'send' | 'stop' | 'review' | 'fix' | 'rerun' | 'debate' | 'continueTeam' | 'unqueue' | 'sendQueued' }>;
export type SharedDeps = Omit<OrchestratorDeps, 'onChange' | 'onRunStart' | 'onSettled' | 'hasQueued'>;
type SendRequest = Extract<RunRequest, { type: 'send' }>;
/**
 * A queued message, with an ID of its own for the view to act on. One sent ahead (P01S04) keeps the recipients chosen
 * for it (none yet while the router chooses).
 */
type Queued = SendRequest & { id: string; to?: AgentId[] };

export class ChatSession {
  readonly orch: Orchestrator;
  readonly queue: Queued[] = [];
  panel?: vscode.WebviewPanel;
  webview?: vscode.Webview;
  chatMissing = false;
  incomingDraft?: string;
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
    private readonly savePrefs: (prefs: Prefs, picked?: PreferencePick) => void,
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
      onRunStart: () => void store.save(this.orch.conversation, this.kind === 'sidebar').then(historyChanged),
      onSettled: (conv) => this.settled(conv),
      hasQueued: () => this.queue.length > 0,
    });
  }

  setPrefs(value: Prefs, picked?: PreferencePick): void {
    const prefs = withValidRoles(withValidMembers(value));
    this.prefs = prefs;
    this.savePrefs(prefs, picked);
    this.changed();
  }

  async run(m: RunRequest): Promise<void> {
    switch (m.type) {
      case 'send': {
        this.setPrefs(m.prefs);
        if (!m.text.trim()) return;
        // Roles are picked on the desktop (P01S08): a message from the phone is routed as before, the chat keeps its roles.
        const sent = m.phone ? { ...m, prefs: withoutRoles(m.prefs) } : m;
        if (this.orch.running && sent.priority) return this.sendAhead(sent);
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
        // Gone from the queue meanwhile: nothing to do. A message already sent ahead is first in line anyway.
        const item = this.queue.find((q) => q.id === m.id);
        if (!item || item.priority) return;
        this.queue.splice(this.queue.indexOf(item), 1);
        if (!this.orch.running) return this.orch.send(item.text, item.prefs);
        return this.sendAhead({ type: 'send', text: item.text, prefs: item.prefs, priority: true });
      }
      case 'review': return this.orch.review(m.id, this.prefs);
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
   * "Send ahead" while this chat is busy (P01S04): a single idle recipient answers at once, read-only, next to the
   * running work; a busy one, or several, get the message first once the current turn ends. Other chats are untouched.
   */
  private async sendAhead(m: SendRequest): Promise<void> {
    const item: Queued = { ...m, id: randomUUID() };
    // After the messages sent ahead before it, before the ordinary ones.
    this.queue.splice(this.queue.filter((q) => q.priority).length, 0, item);
    this.changed();
    const r = await this.orch.recipients(m.text, m.prefs);
    // Removed from the queue, stopped, or another chat loaded while the router was choosing: what waits behind it may go.
    if (!this.queue.includes(item)) {
      this.next();
      return this.changed();
    }
    if (r?.one && this.orch.running && !this.orch.busyAgents().has(r.to[0])) {
      this.queue.splice(this.queue.indexOf(item), 1);
      this.changed();
      return this.orch.ask(m.text, m.prefs, r.to[0]);
    }
    if (r) item.to = r.to;
    else this.queue.splice(this.queue.indexOf(item), 1);
    this.next();
    this.changed();
  }

  /** Starts the next queued message once the chat is free; one sent ahead still waiting for the router holds the line. */
  private next(): void {
    const next = this.queue[0];
    if (this.orch.running || !next || (next.priority && !next.to)) return;
    this.queue.shift();
    void this.orch.send(next.text, next.prefs, next.to);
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
    this.orch.stop();
    await this.flush();
    await this.store.save(this.orch.conversation, this.kind === 'sidebar');
  }
}
