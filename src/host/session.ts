import type * as vscode from 'vscode';
import { newConversation, Orchestrator, type OrchestratorDeps } from '../core/orchestrator';
import { keptChat, type Conversation, type Prefs } from '../core/types';
import type { ToHost } from '../protocol';
import type { ConversationStore } from './store';

type RunRequest = Extract<ToHost, { type: 'send' | 'stop' | 'review' | 'fix' | 'rerun' | 'debate' | 'continueTeam' | 'unqueue' }>;
export type SharedDeps = Omit<OrchestratorDeps, 'onChange' | 'onRunStart' | 'onSettled' | 'hasQueued'>;

export class ChatSession {
  readonly orch: Orchestrator;
  readonly queue: Extract<RunRequest, { type: 'send' }>[] = [];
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
    private readonly savePrefs: (prefs: Prefs) => void,
  ) {
    this.orch = new Orchestrator({
      ...deps,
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

  async run(m: RunRequest): Promise<void> {
    switch (m.type) {
      case 'send':
        this.setPrefs(m.prefs);
        if (!m.text.trim()) return;
        if (this.orch.running) {
          this.queue.push(m);
          return this.changed();
        }
        return this.orch.send(m.text, m.prefs);
      case 'stop':
        this.queue.length = 0;
        return this.orch.stop();
      case 'unqueue':
        this.queue.splice(m.index, 1);
        return this.changed();
      case 'review': return this.orch.review(m.id, this.prefs);
      case 'fix': return this.orch.fix(m.id, this.prefs);
      case 'rerun': return this.orch.rerun(m.id, this.prefs, m.stronger);
      case 'debate': return this.orch.debate(m.round, this.prefs);
      case 'continueTeam': return this.orch.continueTeam(m.id, this.prefs);
    }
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
