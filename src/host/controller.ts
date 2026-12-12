import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import * as vscode from 'vscode';
import { ClaudeAdapter } from '../core/agents/claude';
import { CodexAdapter } from '../core/agents/codex';
import { GeminiAdapter } from '../core/agents/gemini';
import { ChatSession, type SharedDeps } from './session';
import type { BridgeTarget } from './telegram/bridge';
import { readPanelMemory } from '../core/restore';
import { truncate, type Logger } from '../core/proc';
import { Router, type RouterConfig } from '../core/router';
import {
  AGENT_IDS,
  AGENT_LABELS,
  chatName,
  keptChat,
  tabStatus,
  type AgentAdapter,
  type AgentId,
  type AgentLimits,
  type AgentStatus,
  type Exhaustion,
  type Prefs,
  type ViewState,
} from '../core/types';
import { locale, resolveLocale, setLocale, t } from '../i18n';
import type { ToHost, ToWebview } from '../protocol';
import { ConversationStore } from './store';
import { renderHtml } from './html';
import { TelegramService } from './telegram/service';

const DEFAULT_PREFS: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'auto', autopilot: true };
/** Messages that start CLI runs; ignored in Restricted Mode. */
const RUNS_AGENTS = new Set<ToHost['type']>(['send', 'review', 'fix', 'rerun', 'debate', 'continueTeam']);
/** Quotas go stale when the CLIs are also used outside Harness, so they are re-read now and then (no model calls). */
const LIMITS_POLL_MS = 5 * 60_000;
const LIMITS_MIN_GAP_MS = 60_000;
/** An editor tab's title while its chat has no name of the user's. */
const PANEL_TITLE = 'AI Team';
/** How much of the chat's name a tab shows before its status (P01S01C03). */
const TAB_NAME_CHARS = 24;
/** How many closed team tabs "Reopen Closed Tab" remembers. */
const MAX_CLOSED_TABS = 20;

export class Controller implements vscode.Disposable {
  private readonly adapters: Record<AgentId, AgentAdapter>;
  private readonly sharedDeps: SharedDeps;
  private readonly store: ConversationStore;
  private readonly sessions = new Set<ChatSession>();
  private readonly releasing = new Set<ChatSession>();
  private readonly readyViews = new WeakSet<vscode.Webview>();
  private readonly dirty = new Set<ChatSession>();
  private sidebar: ChatSession;
  private target: ChatSession;
  private sidebarTouched = false;
  private moving?: Promise<void>;
  /** Chats of the team tabs the CEO closed, the last one last (P01S01C03). */
  private readonly closedTabs: string[] = [];
  private requestDraft?: () => void;
  private takeDraft?: (draft: string) => void;
  private readonly statusItem: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private statuses: Partial<Record<AgentId, AgentStatus>> = {};
  /** What each CLI offers to pin, read once per detection. */
  private cliModels: Partial<Record<AgentId, string[]>> = {};
  private limits: Partial<Record<AgentId, AgentLimits>>;
  private limitsReadAt: Partial<Record<AgentId, number>> = {};
  private readonly pollTimer: NodeJS.Timeout;
  private defaultPrefs: Prefs;
  readonly telegram: TelegramService;
  private emitTimer?: NodeJS.Timeout;
  /** Loading the chat the window was last on; a restored panel waits for it before picking its own. */
  private lastLoaded?: Promise<void>;
  private closing?: Promise<void>;
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.LogOutputChannel,
  ) {
    const logger: Logger = { info: (m) => log.info(m), error: (m) => log.error(m) };
    const cfg = () => vscode.workspace.getConfiguration('harness');
    applyLocale();
    this.adapters = {
      claude: new ClaudeAdapter(() => cfg().get('agents.claude.path') || 'claude', logger, () => cfg().get('agents.claude.chrome', false)),
      codex: new CodexAdapter(() => cfg().get('agents.codex.path') || 'codex', logger),
      gemini: new GeminiAdapter(() => cfg().get('agents.gemini.path') || 'agy', logger),
    };

    const scratch = vscode.Uri.joinPath(context.globalStorageUri, 'scratch').fsPath;
    mkdirSync(scratch, { recursive: true });
    const router = new Router(() => this.routerConfig(), this.adapters, () => scratch);

    this.store = new ConversationStore(context);
    this.limits = context.globalState.get('harness.limits', {});
    this.defaultPrefs = { ...DEFAULT_PREFS, ...context.globalState.get<Partial<Prefs>>('harness.prefs', {}) };

    this.sharedDeps = {
      adapters: this.adapters,
      router,
      log: logger,
      cwd: () => this.cwd(),
      available: () => this.available(),
      limits: () => this.limits,
      onLimits: (agent, limits) => this.updateLimits(agent, limits),
      onExhausted: (agent, exhausted) => this.setExhausted(agent, exhausted),
      // Claude and Codex runs report quota themselves; agy runs don't.
      onRunEnd: (agent, startedAt) => {
        if ((this.limits[agent]?.updatedAt ?? 0) < startedAt) void this.refreshLimits([agent], true);
      },
      maxIterations: () => vscode.workspace.getConfiguration('harness').get<number>('team.maxIterations', 5),
      maxHandoffs: () => vscode.workspace.getConfiguration('harness').get<number>('team.maxHandoffs', 6),
    };
    const sidebarPrefs = context.workspaceState.get<Prefs>('harness.sidebarPrefs');
    this.sidebar = this.createSession('sidebar', sidebarPrefs);
    this.target = this.sidebar;
    if (!sidebarPrefs) void context.workspaceState.update('harness.sidebarPrefs', this.sidebar.prefs);

    this.telegram = new TelegramService(context, logger, {
      state: () => this.viewState(this.target),
      post: (m) => this.telegramTarget(this.target).post(m),
      locate: (kind, id) => {
        const session = kind === 'conversation' ? this.owner(id) : [...this.sessions].find((s) =>
          s.orch.conversation.messages.some((m) => kind === 'message' ? m.id === id : m.round === id));
        return session && this.telegramTarget(session);
      },
    }, () => this.scheduleEmit());

    this.pollTimer = setInterval(() => {
      if ([...this.sessions].some((s) => s.webview) || this.telegram.view().state === 'on') void this.refreshLimits();
    }, LIMITS_POLL_MS);
    this.pollTimer.unref?.();

    this.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusItem.command = 'harness.chat.focus';
    this.updateStatusItem();
    this.statusItem.show();

    this.disposables.push(
      this.statusItem,
      this.telegram,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('harness.language')) applyLocale();
        if (e.affectsConfiguration('harness.telegram')) this.telegram.restart();
        if (e.affectsConfiguration('harness.agents')) void this.refreshAgents();
        else if (e.affectsConfiguration('harness')) this.scheduleEmit();
      }),
      // Agent paths are restricted settings: workspace values only apply once the folder is trusted.
      vscode.workspace.onDidGrantWorkspaceTrust(() => void this.refreshAgents()),
    );
  }

  async init(): Promise<void> {
    await this.loadLast();
    await this.refreshAgents();
    void this.refreshLimits();
    void this.telegram.start();
  }

  async refreshAgents(): Promise<void> {
    const results = await Promise.all(AGENT_IDS.map((id) => this.adapters[id].detect()));
    for (const s of results) {
      this.statuses[s.id] = s;
      this.log.info(`${s.id}: ${s.installed ? `${s.version} (${s.path})` : `unavailable: ${s.error}`}`);
    }
    this.scheduleEmit();
    await Promise.all(
      results
        .filter((s) => s.installed)
        .map(async (s) => {
          this.cliModels[s.id] = await this.adapters[s.id].listModels?.().catch((e) => {
            this.log.error(`${s.id}: couldn't list models: ${String(e)}`);
            return undefined;
          });
        }),
    );
    this.scheduleEmit();
  }

  /** Loads the chat the window was last on, once; whoever comes first (init or a restored panel) starts it. */
  private loadLast(): Promise<void> {
    return (this.lastLoaded ??= (async () => {
      const lastId = this.store.lastId();
      const last = lastId ? await this.store.load(lastId) : undefined;
      if (last && this.store.lastId() === lastId && !this.sidebar.orch.conversation.messages.length && !this.sidebar.orch.running) {
        this.sidebar.orch.load(last);
      }
    })());
  }

  /** Models the CEO can pin: the CLI's list plus whatever the tier table names. */
  private modelChoices(id: AgentId): string[] {
    const table = this.routerConfig().models[id] ?? {};
    const configured = Object.values(table).map((c) => c?.model).filter((m): m is string => !!m);
    return [...new Set([...(this.cliModels[id] ?? []), ...configured])];
  }

  /** Re-reads quotas through the CLIs; `force` skips the per-agent minimum gap. */
  async refreshLimits(ids: AgentId[] = this.available(), force = false): Promise<void> {
    const now = Date.now();
    await Promise.all(
      ids.map(async (id) => {
        const adapter = this.adapters[id];
        if (!adapter.readLimits || (!force && now - (this.limitsReadAt[id] ?? 0) < LIMITS_MIN_GAP_MS)) return;
        this.limitsReadAt[id] = now;
        const limits = await adapter.readLimits().catch((e) => {
          this.log.error(`${id}: couldn't read limits: ${String(e)}`);
          return undefined;
        });
        if (limits) this.updateLimits(id, limits);
      }),
    );
  }

  // ---------- Webviews ----------

  private createSession(kind: 'sidebar' | 'panel', prefs = this.defaultPrefs): ChatSession {
    const session: ChatSession = new ChatSession(kind, prefs, this.sharedDeps, this.store,
      () => this.scheduleEmit(session), () => this.scheduleEmit(), (value) => {
        this.defaultPrefs = value;
        void this.context.globalState.update('harness.prefs', value);
        if (session.kind === 'sidebar') void this.context.workspaceState.update('harness.sidebarPrefs', value);
      });
    this.sessions.add(session);
    return session;
  }

  private focused(session: ChatSession): void {
    if (session === this.target) return;
    const previous = this.target;
    this.target = session;
    this.releaseIdle(previous);
    this.telegram.targetChanged();
  }

  private releaseIdle(session: ChatSession): void {
    const idle = () => session.kind !== 'sidebar' && !session.panel && session !== this.target && !session.orch.running && !session.queue.length;
    if (!idle() || !this.sessions.has(session) || this.releasing.has(session)) return;
    this.releasing.add(session);
    void session.flush().then(() => {
      if (idle() && this.sessions.delete(session)) this.scheduleEmit();
    }).catch((e) => this.log.error(`session save: ${String(e)}`)).finally(() => this.releasing.delete(session));
  }

  /** 側邊欄的 webview 會留在原位，對應的 session 則可能移進編輯器。 */
  attach(webview: vscode.Webview): vscode.Disposable {
    const detach = this.connect(webview, () => this.sidebar);
    return new vscode.Disposable(() => {
      detach.dispose();
      if (this.sidebar.webview === webview) this.sidebar.webview = undefined;
      this.takeDraft?.('');
    });
  }

  private connect(webview: vscode.Webview, owner: () => ChatSession): vscode.Disposable {
    owner().webview = webview;
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')] };
    const sub = webview.onDidReceiveMessage((m: ToHost) => {
      const session = owner();
      if (m.type !== 'ready' && session === this.sidebar) this.sidebarTouched = true;
      return this.handle(session, m).catch((e) => this.log.error(`handler: ${String(e)}`));
    });
    webview.html = renderHtml(webview, this.context.extensionUri, locale());
    return sub;
  }

  async openInEditor(): Promise<void> {
    if (this.moving) return this.moving;
    this.moving = this.moveSidebar();
    try { await this.moving; } finally { this.moving = undefined; }
  }

  private async moveSidebar(): Promise<void> {
    await this.loadLast();
    const session = this.sidebar;
    const webview = session.webview;
    if (webview) {
      const draft = await new Promise<string>((resolve, reject) => {
        this.takeDraft = resolve;
        this.requestDraft = () => {
          this.requestDraft = undefined;
          void webview.postMessage({ type: 'takeDraft' } satisfies ToWebview).then((sent) => {
            if (!sent) reject(new Error('Sidebar draft is unavailable'));
          }, reject);
        };
        if (this.readyViews.has(webview)) this.requestDraft();
      }).finally(() => { this.takeDraft = undefined; this.requestDraft = undefined; });
      session.incomingDraft = draft || undefined;
    }
    const replacement = this.createSession('sidebar', session.prefs);
    replacement.webview = session.webview;
    session.webview = undefined;
    session.kind = 'panel';
    this.sidebar = replacement;
    this.sidebarTouched = true;
    void this.store.setLast(undefined);
    this.showPanel(session, vscode.ViewColumn.Beside);
    this.scheduleEmit(replacement);
  }

  private showPanel(session: ChatSession, column = vscode.ViewColumn.Active): void {
    const panel = vscode.window.createWebviewPanel('harness.panel', PANEL_TITLE, column, { retainContextWhenHidden: true });
    this.bindPanel(session, panel);
    this.connectPanel(session, panel);
    this.focused(session);
  }

  private bindPanel(session: ChatSession, panel: vscode.WebviewPanel): void {
    session.kind = 'panel';
    session.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'icon.svg');
    panel.onDidChangeViewState(() => {
      if (panel.active) this.focused(session);
    });
    panel.onDidDispose(() => {
      session.panel = undefined;
      session.webview = undefined;
      // Only the CEO closing the tab disposes it: a reload, closing the window or moving the tab to a new window
      // doesn't (checked in VS Code 1.150). Shutting down is an interruption (S13), not a stop.
      if (!this.closing) this.closedTab(session);
      this.releaseIdle(session);
    });
  }

  private connectPanel(session: ChatSession, panel: vscode.WebviewPanel): void {
    const sub = this.connect(panel.webview, () => session);
    panel.onDidDispose(() => sub.dispose());
  }

  async restorePanel(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
    const memory = readPanelMemory(state);
    const session = this.createSession('panel', memory.prefs);
    this.bindPanel(session, panel);
    await this.loadLast();
    const id = memory.conversationId;
    const conv = id ? await this.store.load(id) : undefined;
    if (session.panel !== panel) return;
    if (id) {
      const existing = this.owner(id);
      if (existing === this.sidebar && !this.sidebarTouched && !existing.orch.running) {
        const startup = existing.orch.conversation;
        void existing.load();
        void session.load(startup);
      } else if (!existing) {
        if (conv) void session.load(conv);
        else session.chatMissing = !memory.newChat;
      }
    }
    this.connectPanel(session, panel);
    if (panel.active) this.focused(session);
  }

  /** The CEO closed a team tab (P01S01C03 D10): its work stops; a chat worth keeping can be reopened. */
  private closedTab(session: ChatSession): void {
    const id = session.orch.conversation.id;
    if (keptChat(session.orch.conversation)) {
      const i = this.closedTabs.indexOf(id);
      if (i >= 0) this.closedTabs.splice(i, 1);
      this.closedTabs.push(id);
      this.closedTabs.splice(0, this.closedTabs.length - MAX_CLOSED_TABS);
    }
    session.close();
  }

  /**
   * Opens the chat of the team tab closed last as it was saved, nothing rerun (P01S01C03): beside the team tab in
   * front as choosing it from that tab's history would, or in a new tab. Chats deleted since are skipped.
   */
  async reopenClosedTab(): Promise<void> {
    for (let id = this.closedTabs.pop(); id; id = this.closedTabs.pop()) {
      const conv = this.owner(id) ? undefined : await this.store.load(id);
      const owner = this.owner(id);
      if (!owner && !conv) continue;
      const here = this.activeTab();
      if (here) return this.openChat(here, id, false);
      if (owner) return this.reveal(owner);
      const next = this.createSession('panel');
      await next.load(conv);
      return this.showPanel(next);
    }
    void vscode.window.showInformationMessage(t().host.nothingToReopen);
  }

  /** The team tab the user is on: the editor commands below act on it. */
  private activeTab(): ChatSession | undefined {
    return [...this.sessions].find((s) => s.panel?.active);
  }

  /**
   * Names the chat of the team tab in front (P01S01C04). The chat is remembered when the box opens, so the name goes
   * to it even if the tab shows another chat or the focus moves meanwhile; cancelling or leaving only spaces keeps
   * the current name.
   */
  async renameTab(): Promise<void> {
    const session = this.activeTab();
    if (!session) return;
    const conv = session.orch.conversation;
    const s = t().host;
    const name = (await vscode.window.showInputBox({ title: s.renameTitle, prompt: s.renamePrompt, value: chatName(conv, t().newChat) }))?.trim();
    if (!name) return;
    const owner = this.owner(conv.id);
    if (owner) {
      await owner.rename(name);
      // At once, not with the next batched update: the tab and the header change as the box closes.
      return this.emit(owner);
    }
    // The tab moved on to another chat meanwhile (picked from the phone, say). That chat object is no longer changed
    // by anyone, so it is saved as it is with the name; the store skips a chat deleted in the meantime.
    conv.name = name;
    await this.store.save(conv, false);
    this.scheduleEmit();
  }

  /** Moves the team tab in front into a new floating window (VS Code's own command): same panel, same chat and run. */
  async moveTabToNewWindow(): Promise<void> {
    const panel = this.activeTab()?.panel;
    if (!panel) return;
    panel.reveal(panel.viewColumn, false);
    await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
  }

  private owner(id: string): ChatSession | undefined {
    return [...this.sessions].find((s) => s.orch.conversation.id === id);
  }

  newChat(session = this.target): void {
    if (session.kind === 'sidebar') return this.newSidebarChat();
    this.showPanel(this.createSession('panel'), session.panel?.viewColumn);
  }

  newSidebarChat(): void {
    this.sidebarTouched = true;
    const next = this.createSession('sidebar', this.sidebar.prefs);
    this.displaySidebar(next);
    void this.store.setLast(undefined);
  }

  /** Move the view, not the live work. A hidden chat still owns its queue, settings and CLI sessions. */
  private displaySidebar(next: ChatSession): void {
    const previous = this.sidebar;
    previous.kind = 'background';
    next.kind = 'sidebar';
    next.webview = previous.webview;
    previous.webview = undefined;
    this.sidebar = next;
    this.sidebarTouched = true;
    void this.context.workspaceState.update('harness.sidebarPrefs', next.prefs);
    if (this.target === previous) this.focused(next);
    else this.releaseIdle(previous);
    this.scheduleEmit();
  }

  private async openChat(session: ChatSession, id: string, inPlace: boolean): Promise<void> {
    if (session.orch.conversation.id === id) return;
    const conv = !this.owner(id) ? await this.store.load(id) : undefined;
    // A second selection can replace the sidebar while the history file is being read.
    if (!inPlace && session.kind === 'background') return;
    const owner = this.owner(id);
    if (!inPlace && session === this.sidebar && owner?.kind === 'background') {
      this.displaySidebar(owner);
      return this.store.setLast(id);
    }
    if (owner) {
      if (owner !== session) await this.reveal(owner, session.panel?.viewColumn);
      return;
    }
    if (!conv) return void vscode.window.showWarningMessage(t().host.chatNotFound);
    if (!inPlace && session === this.sidebar) {
      const next = this.createSession('sidebar', session.prefs);
      this.displaySidebar(next);
      return next.load(conv);
    }
    if (!inPlace && session.kind === 'panel' && (session.orch.running || keptChat(session.orch.conversation))) {
      const next = this.createSession('panel');
      await next.load(conv);
      this.showPanel(next, session.panel?.viewColumn);
    } else await session.load(conv);
  }

  /** Brings a chat open somewhere to the front: its tab, the side bar, or a new tab for a closed tab's run. */
  private async reveal(owner: ChatSession, column?: vscode.ViewColumn): Promise<void> {
    if (owner.panel) owner.panel.reveal(owner.panel.viewColumn);
    else if (owner === this.sidebar) await vscode.commands.executeCommand('harness.chat.focus');
    else this.showPanel(owner, column);
    this.focused(owner);
  }

  private telegramTarget(session: ChatSession): BridgeTarget {
    const id = session.orch.conversation.id;
    return {
      state: () => this.viewState(session),
      post: async (m) => {
        if (!this.sessions.has(session) || session.orch.conversation.id !== id) return;
        if (session === this.sidebar) this.sidebarTouched = true;
        const result = this.handle(session, m, true);
        if (RUNS_AGENTS.has(m.type)) void result.catch((e) => this.log.error(`telegram: ${String(e)}`));
        else await result;
      },
    };
  }

  private async handle(session: ChatSession, m: ToHost, phone = false): Promise<void> {
    if (!vscode.workspace.isTrusted && RUNS_AGENTS.has(m.type)) return this.emit(session);
    switch (m.type) {
      case 'ready':
        if (session.webview) this.readyViews.add(session.webview);
        if (session === this.sidebar) this.requestDraft?.();
        void this.refreshLimits();
        return this.emit(session);
      case 'focus': return this.focused(session);
      case 'sidebarDraft':
        if (session === this.sidebar) this.takeDraft?.(m.draft);
        return;
      case 'draftReceived':
        session.incomingDraft = undefined;
        return;
      case 'dropChatMissing':
        session.chatMissing = false;
        return this.scheduleEmit(session);
      case 'send': case 'stop': case 'review': case 'fix': case 'rerun': case 'debate': case 'continueTeam': case 'unqueue':
        return session.run(m, phone);
      case 'prefs': return session.setPrefs(m.prefs);
      case 'newChat':
        if (phone) return session.load();
        return this.newChat(session);
      case 'openChat': return this.openChat(session, m.id, phone);
      case 'deleteChat': {
        await this.store.remove(m.id);
        await this.owner(m.id)?.load();
        return this.scheduleEmit();
      }
      case 'resetQuota':
        this.clearExhausted(m.agent);
        return this.refreshLimits([m.agent], true);
      case 'openFile':
        return this.openFile(m.path);
      case 'openLink':
        if (/^https?:\/\//.test(m.url)) await vscode.env.openExternal(vscode.Uri.parse(m.url));
        return;
      case 'copy':
        return vscode.env.clipboard.writeText(m.text);
      case 'command':
        if (m.command === 'settings') await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:DimitriyKuschel.harness');
        if (m.command === 'refresh') await this.refreshAgents();
        if (m.command === 'limits' || m.command === 'refresh') await this.refreshLimits(this.available(), true);
        if (m.command === 'log') this.log.show();
        if (m.command === 'trust') await vscode.commands.executeCommand('workbench.trust.manage');
        if (m.command === 'telegram') await this.telegram.connect();
        return;
    }
  }

  private scheduleEmit(session?: ChatSession): void {
    if (this.closing) return;
    if (session) this.dirty.add(session);
    else for (const s of this.sessions) this.dirty.add(s);
    this.updateStatusItem();
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = undefined;
      for (const s of this.dirty) {
        this.emit(s);
        this.releaseIdle(s);
      }
      this.dirty.clear();
      this.telegram.notify();
    }, 50);
  }

  private emit(session: ChatSession): void {
    const title = this.tabTitle(session);
    if (session.panel && session.panel.title !== title) session.panel.title = title;
    if (session.webview) void session.webview.postMessage({ type: 'state', state: this.viewState(session) } satisfies ToWebview);
  }

  /**
   * A team tab's title (P01S01C03 D11): the chat's name, the user's own (P01S01C04) or its first message's, cut
   * short, then its status. A new chat keeps the usual title.
   */
  private tabTitle(session: ChatSession): string {
    const conv = session.orch.conversation;
    const name = truncate(chatName(conv, PANEL_TITLE), TAB_NAME_CHARS);
    const status = tabStatus(conv, session.orch.running);
    return status ? `${name} · ${t().host.tabStatus[status]}` : name;
  }

  private viewState(session: ChatSession): ViewState {
    const busy = session.orch.busyAgents();
    return {
      ...(session.chatMissing && { chatMissing: true }),
      ...(session.incomingDraft && { incomingDraft: session.incomingDraft }),
      conversation: session.orch.conversation,
      history: this.store.list().map((e) => this.owner(e.id)?.orch.running ? { ...e, running: true } : e),
      agents: AGENT_IDS.map((id) => ({
        id,
        label: AGENT_LABELS[id],
        installed: !!this.statuses[id]?.installed,
        enabled: this.isEnabled(id),
        version: this.statuses[id]?.version,
        error: this.statuses[id]?.error,
        limits: this.limits[id],
        busy: busy.has(id),
        models: this.modelChoices(id),
      })),
      running: session.orch.running,
      queue: session.queue.map((q) => q.text),
      prefs: session.prefs,
      workspace: vscode.workspace.workspaceFolders?.[0]?.name,
      trusted: vscode.workspace.isTrusted,
      locale: locale(),
      telegram: this.telegram.view(),
    };
  }

  // ---------- State ----------

  private updateLimits(agent: AgentId, l: AgentLimits): void {
    // Claude's stream may report one window at a time; keep the other. `null` (no such window) does replace.
    this.limits[agent] = { ...this.limits[agent], ...Object.fromEntries(Object.entries(l).filter(([, v]) => v !== undefined)) } as AgentLimits;
    void this.context.globalState.update('harness.limits', this.limits);
    this.scheduleEmit();
  }

  private setExhausted(agent: AgentId, exhausted: Exhaustion | null): void {
    this.limits[agent] = { ...(this.limits[agent] ?? { updatedAt: 0 }), exhausted };
    void this.context.globalState.update('harness.limits', this.limits);
    this.scheduleEmit();
  }

  private clearExhausted(agent: AgentId): void {
    if (this.limits[agent]?.exhausted) this.setExhausted(agent, null);
  }

  private isEnabled(id: AgentId): boolean {
    return vscode.workspace.getConfiguration('harness').get<boolean>(`agents.${id}.enabled`, true);
  }

  private available(): AgentId[] {
    return AGENT_IDS.filter((id) => this.isEnabled(id) && this.statuses[id]?.installed);
  }

  private cwd(): string {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? homedir();
  }

  private routerConfig(): RouterConfig {
    const cfg = vscode.workspace.getConfiguration('harness');
    return {
      classifier: cfg.get('routing.classifier', 'llm'),
      affinity: merged(cfg, 'routing.affinity'),
      models: merged(cfg, 'models'),
      strengths: merged(cfg, 'strengths'),
    };
  }

  private updateStatusItem(): void {
    const busy = AGENT_IDS.filter((a) => [...this.sessions].some((s) => s.orch.busyAgents().has(a))).map((a) => AGENT_LABELS[a]);
    this.statusItem.text = busy.length ? `$(sync~spin) ${busy.join(', ')}` : '$(organization) AI Team';
    this.statusItem.tooltip = busy.length ? t().host.statusBusy : t().host.statusIdle;
  }

  private async openFile(ref: string): Promise<void> {
    const m = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(ref.trim());
    const file = m?.[1] ?? ref;
    const line = m?.[2] ? Math.max(0, Number(m[2]) - 1) : undefined;
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    let uri: vscode.Uri | undefined = isAbsolute(file) ? vscode.Uri.file(file) : root && vscode.Uri.joinPath(root, file);
    if (uri && !(await exists(uri))) uri = undefined;
    if (!uri && !isAbsolute(file)) {
      const found = await vscode.workspace.findFiles(`**/${file.replace(/^\.?\//, '')}`, '**/node_modules/**', 1);
      uri = found[0];
    }
    if (!uri) return void vscode.window.showWarningMessage(t().host.fileNotFound(file));
    const selection = line !== undefined ? new vscode.Range(line, 0, line, 0) : undefined;
    await vscode.window.showTextDocument(uri, {
      preview: true,
      selection,
      viewColumn: [...this.sessions].some((s) => s.panel?.active) ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
    });
  }

  /**
   * Stops the agents and writes what is unsaved, once: `deactivate()` waits for it, and disposing (VS Code disposes
   * the subscriptions after `deactivate()`) gets the same promise instead of writing again.
   */
  shutdown(): Promise<void> {
    return (this.closing ??= (async () => {
      const last = this.target.kind === 'panel' && !this.target.panel ? this.target : this.sidebar;
      await Promise.all([...this.sessions].map((s) => s.shutdown()));
      await this.store.setLast(keptChat(last.orch.conversation) ? last.orch.conversation.id : undefined);
    })());
  }

  dispose(): void {
    void this.shutdown();
    clearTimeout(this.emitTimer);
    clearInterval(this.pollTimer);
    for (const d of this.disposables) d.dispose();
  }
}

/** `harness.language`, or VS Code's display language when it is `auto`. */
function applyLocale(): void {
  setLocale(resolveLocale(vscode.workspace.getConfiguration('harness').get('language'), vscode.env.language));
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

/** Object settings: user values deep-merged over defaults, so a partial override keeps the rest. */
function merged<T>(cfg: vscode.WorkspaceConfiguration, key: string): T {
  const i = cfg.inspect<object>(key);
  return [i?.globalValue, i?.workspaceValue, i?.workspaceFolderValue].reduce<object>((acc, v) => deepMerge(acc, v), i?.defaultValue ?? {}) as T;
}

function deepMerge(base: any, over: any): any {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over ?? base;
  const out: any = { ...(base ?? {}) };
  for (const [k, v] of Object.entries(over)) out[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge(out[k], v) : v;
  return out;
}
