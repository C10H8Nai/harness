import type * as vscode from 'vscode';
import { newConversation, Orchestrator, type OrchestratorDeps } from '../core/orchestrator';
import { keptChat, type Conversation, type Prefs } from '../core/types';
import type { ToHost } from '../protocol';
import type { ConversationStore } from './store';

type RunRequest = Extract<ToHost, { type: 'send' | 'stop' | 'review' | 'fix' | 'rerun' | 'debate' | 'continueTeam' | 'unqueue' }>;
export type SharedDeps = Omit<OrchestratorDeps, 'onChange' | 'onRunStart' | 'onSettled' | 'hasQueued' | 'concurrentWriter'>;
/** A message waiting for the run in progress; `phone`: sent from Telegram. */
type Queued = Extract<RunRequest, { type: 'send' }> & { phone?: boolean };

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
  /** The phone started the run in progress (P01S01C03): it goes on when the tab is closed. */
  private fromPhone = false;

  constructor(
    public kind: 'sidebar' | 'panel',
    public prefs: Prefs,
    deps: SharedDeps,
    private readonly store: ConversationStore,
    private readonly changed: () => void,
    private readonly historyChanged: () => void,
    private readonly savePrefs: (prefs: Prefs) => void,
    writer: () => string | undefined = () => undefined,
  ) {
    this.orch = new Orchestrator({
      ...deps,
      concurrentWriter: writer,
      onChange: changed,
      onRunStart: () => void store.save(this.orch.conversation, this.kind === 'sidebar').then(historyChanged),
      onSettled: (conv) => this.settled(conv),
      hasQueued: () => this.queue.length > 0,
    });
  }

  setPrefs(prefs: Prefs): void {
    this.prefs = prefs;
    this.savePrefs(prefs);
    this.changed();
  }

  /** `phone`: the request came from Telegram, whose runs go on when the tab is closed (P01S01C03). */
  async run(m: RunRequest, phone = false): Promise<void> {
    switch (m.type) {
      case 'send':
        this.setPrefs(m.prefs);
        if (!m.text.trim()) return;
        if (this.orch.running) {
          this.queue.push(phone ? { ...m, phone } : m);
          return this.changed();
        }
        this.begin(phone);
        return this.orch.send(m.text, m.prefs);
      case 'stop':
        this.queue.length = 0;
        return this.orch.stop();
      case 'unqueue':
        this.queue.splice(m.index, 1);
        return this.changed();
      case 'review': this.begin(phone); return this.orch.review(m.id, this.prefs);
      case 'fix': this.begin(phone); return this.orch.fix(m.id, this.prefs);
      case 'rerun': this.begin(phone); return this.orch.rerun(m.id, this.prefs, m.stronger);
      case 'debate': this.begin(phone); return this.orch.debate(m.round, this.prefs);
      case 'continueTeam': this.begin(phone); return this.orch.continueTeam(m.id, this.prefs);
    }
  }

  private begin(phone: boolean): void {
    if (!this.orch.running) this.fromPhone = phone;
  }

  /**
   * The CEO closed this tab (P01S01C03 D10): the work started on the desktop stops and its queued messages go. A run
   * the phone started, and what the phone queued, go on, as Telegram expects.
   */
  close(): void {
    const phone = this.queue.filter((q) => q.phone);
    this.queue.splice(0, this.queue.length, ...phone);
    if (this.orch.running && !this.fromPhone) this.orch.halt();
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
    this.orch.load(conv);
    return this.kind === 'sidebar' ? this.store.setLast(keptChat(conv) ? conv.id : undefined) : Promise.resolve();
  }

  private settled(conv: Conversation): void {
    if (this.closing) return;
    if (this.pendingSave && this.pendingSave !== conv) void this.flush();
    clearTimeout(this.saveTimer);
    this.pendingSave = conv;
    this.saveTimer = setTimeout(() => void this.flush().then(this.historyChanged), 300);
    if (!this.orch.running && this.queue.length) {
      const next = this.queue.shift()!;
      this.begin(!!next.phone);
      void this.orch.send(next.text, next.prefs);
    }
    this.changed();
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
