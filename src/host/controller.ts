import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import * as vscode from 'vscode';
import { ClaudeAdapter } from '../core/agents/claude';
import { CodexAdapter } from '../core/agents/codex';
import { GeminiAdapter } from '../core/agents/gemini';
import { Orchestrator, newConversation } from '../core/orchestrator';
import type { Logger } from '../core/proc';
import { Router, type RouterConfig } from '../core/router';
import {
  AGENT_IDS,
  AGENT_LABELS,
  type AgentAdapter,
  type AgentId,
  type AgentLimits,
  type AgentStatus,
  type Conversation,
  type Exhaustion,
  type Prefs,
  type ViewState,
} from '../core/types';
import { locale, resolveLocale, setLocale, t } from '../i18n';
import type { ToHost, ToWebview } from '../protocol';
import { ConversationStore } from './store';
import { HistorySearch } from './historySearch';
import { manageHistory } from './historyActions';
import { renderHtml } from './html';
import { TelegramService } from './telegram/service';

const DEFAULT_PREFS: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'auto', autopilot: true };
/** Messages that start CLI runs; ignored in Restricted Mode. */
const RUNS_AGENTS = new Set<ToHost['type']>(['send', 'review', 'fix', 'rerun', 'debate', 'continueTeam']);
/** Quotas go stale when the CLIs are also used outside Harness, so they are re-read now and then (no model calls). */
const LIMITS_POLL_MS = 5 * 60_000;
const LIMITS_MIN_GAP_MS = 60_000;

export class Controller implements vscode.Disposable {
  private readonly adapters: Record<AgentId, AgentAdapter>;
  private readonly orch: Orchestrator;
  private readonly store: ConversationStore;
  private readonly search: HistorySearch;
  private readonly webviews = new Set<vscode.Webview>();
  private readonly statusItem: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private statuses: Partial<Record<AgentId, AgentStatus>> = {};
  /** What each CLI offers to pin, read once per detection. */
  private cliModels: Partial<Record<AgentId, string[]>> = {};
  private limits: Partial<Record<AgentId, AgentLimits>>;
  private limitsReadAt: Partial<Record<AgentId, number>> = {};
  private readonly pollTimer: NodeJS.Timeout;
  private prefs: Prefs;
  private queue: { text: string; prefs: Prefs }[] = [];
  private panel?: vscode.WebviewPanel;
  readonly telegram: TelegramService;
  private emitTimer?: NodeJS.Timeout;
  private readonly historyPages = { pinned: 1, recent: 1, archived: 1 };
  private saveTimer?: NodeJS.Timeout;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.LogOutputChannel,
    historyBase?: string,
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

    this.store = new ConversationStore(context, () => this.scheduleEmit(), () => void this.refreshShared(), historyBase);
    this.search = new HistorySearch(this.store);
    this.limits = context.globalState.get('harness.limits', {});
    this.prefs = { ...DEFAULT_PREFS, ...context.globalState.get<Partial<Prefs>>('harness.prefs', {}) };

    this.orch = new Orchestrator({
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
      onChange: () => this.scheduleEmit(),
      onSettled: (conv) => this.onSettled(conv),
      maxIterations: () => vscode.workspace.getConfiguration('harness').get<number>('team.maxIterations', 5),
      maxHandoffs: () => vscode.workspace.getConfiguration('harness').get<number>('team.maxHandoffs', 6),
      hasQueued: () => this.queue.length > 0,
    });

    // Telegram answers /status from the phone: keep the quota fresh while it is on, too.
    this.telegram = new TelegramService(context, logger, { state: () => this.viewState(), post: (m) => this.handle(m, true) }, () => this.scheduleEmit());

    this.pollTimer = setInterval(() => {
      if (this.webviews.size || this.telegram.view().state === 'on') void this.refreshLimits();
    }, LIMITS_POLL_MS);
    this.pollTimer.unref?.();

    this.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusItem.command = 'harness.chat.focus';
    this.updateStatusItem();
    this.statusItem.show();

    this.disposables.push(
      this.statusItem,
      vscode.window.onDidChangeWindowState(({ focused }) => { if (focused) void this.store.refresh(); }),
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
    await this.store.ready;
    const lastId = this.store.lastId();
    const last = lastId ? await this.store.load(lastId) : undefined;
    if (last && !this.orch.running && !this.orch.conversation.messages.length) this.orch.load(last, !!this.store.blocked(last));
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

  attach(webview: vscode.Webview): vscode.Disposable {
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')] };
    webview.html = renderHtml(webview, this.context.extensionUri, locale());
    this.webviews.add(webview);
    const sub = webview.onDidReceiveMessage((m: ToHost) => this.handle(m, false, webview).catch((e) => this.log.error(`handler: ${String(e)}`)));
    return new vscode.Disposable(() => {
      sub.dispose();
      this.search.close(webview);
      this.webviews.delete(webview);
    });
  }

  openInEditor(): void {
    if (this.panel) return this.panel.reveal();
    const panel = vscode.window.createWebviewPanel('harness.panel', 'AI Team', vscode.ViewColumn.Beside, { retainContextWhenHidden: true });
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'icon.svg');
    const detach = this.attach(panel.webview);
    panel.onDidDispose(() => {
      detach.dispose();
      this.panel = undefined;
    });
    this.panel = panel;
  }

  newChat(): void {
    if (this.orch.running) this.orch.stop();
    this.queue = [];
    this.orch.load(newConversation());
    void this.store.setLast(undefined);
  }

  private replaceSnapshot(chat: Conversation): void {
    const blocked = !!this.store.blocked(chat);
    this.telegram.imported(chat.id, chat.messages.map(m => m.id));
    this.orch.load(chat, blocked);
  }

  private async refreshShared(): Promise<void> {
    const shared = this.store.shared;
    if (!shared) return;
    if (!this.orch.running && !shared.owns(this.orch.conversation.id)) {
      const chat = this.orch.conversation;
      const fresh = await this.store.updated(chat);
      if (this.orch.conversation !== chat || this.orch.running || shared.owns(chat.id)) return;
      if (fresh) this.replaceSnapshot(fresh);
      else if (this.orch.snapshot && !this.store.blocked(chat)) {
        this.replaceSnapshot(chat);
      }
    }
    this.scheduleEmit();
  }

  private async handle(m: ToHost, phone = false, view?: vscode.Webview): Promise<void> {
    if (m.type === 'searchHistory') return !phone && view ? this.search.start(view, m) : undefined;
    if (m.type === 'historyLocated') return !phone && view ? this.search.located(view, m.token) : undefined;
    if (m.type === 'openHistoryHit') {
      if (phone || !view) return;
      await this.search.open(view, m, () => this.orch.conversation.id === m.id ? this.orch.conversation : undefined, async saved => {
        if (this.orch.conversation.id !== saved.id) {
          if (this.orch.running) return;
          this.orch.load(saved, !!this.store.blocked(saved));
          await this.store.setLast(saved.id);
        }
        return view;
      });
      return this.scheduleEmit();
    }
    if (m.type === 'syncHistory') return this.store.refresh();
    if (m.type === 'historyAction') {
      if (phone) return;
      await manageHistory(this.store, m, {
        current: () => this.orch.conversation.id === m.id ? this.orch.conversation : undefined,
        replace: chat => this.replaceSnapshot(chat),
        deleted: () => { if (this.orch.conversation.id === m.id) this.newChat(); },
        closed: () => !!this.closing,
      });
      return this.scheduleEmit();
    }
    const shared = this.store.shared;
    if (!shared) return this.dispatch(m, phone);
    await this.store.ready;
    if (phone && m.type === 'openChat') {
      await shared.refresh();
      if (shared.reason(m.id) || !this.store.list().some(entry => entry.id === m.id)) return this.telegram.historyBusy();
    }
    const writing = RUNS_AGENTS.has(m.type) || m.type === 'retrySave' || m.type === 'stop' || m.type === 'unqueue';
    if (!writing) return this.dispatch(m, phone);
    const id = this.orch.conversation.id;
    return this.store.command(id, async started => {
      const chat = this.orch.conversation;
      const deny = () => {
        if (phone) return this.telegram.historyBusy();
        if (m.type === 'send') void view?.postMessage({ type: 'historyRejected', text: m.text } satisfies ToWebview);
        void vscode.window.showWarningMessage(t().host.shared[this.store.blocked(chat) ?? 'busy']);
        this.scheduleEmit();
      };
      if (this.closing || chat.id !== id) return deny();
      const dispatch = async (current = chat) => {
        const running = this.orch.running;
        const result = this.dispatch(m, phone);
        started();
        try { await result; }
        finally {
          // A fresh run can start while the previous writer is flushing. Its queued work needs the lease too.
          if (!running) {
            while (this.orch.conversation === current && this.orch.running) {
              await new Promise(resolve => setTimeout(resolve, 50));
            }
          }
          await this.store.drain();
        }
      };
      if (shared.holds(chat)) return shared.nested(chat, dispatch);
      if (m.type === 'stop' || m.type === 'unqueue') {
        if (this.store.blocked(chat)) return deny();
        return;
      }
      let entered = false;
      const ok = await this.store.use(chat, async latest => {
        if (this.closing || this.orch.conversation !== chat) return;
        if (latest !== chat || this.orch.snapshot) this.replaceSnapshot(latest);
        entered = true;
        await dispatch(latest);
      });
      if (!ok || !entered) return deny();
      this.scheduleEmit();
    }, phone && RUNS_AGENTS.has(m.type) ? e => this.log.error(`telegram: ${String(e)}`) : undefined);
  }

  private async dispatch(m: ToHost, phone = false): Promise<void> {
    if (!vscode.workspace.isTrusted && RUNS_AGENTS.has(m.type)) return this.emit();
    switch (m.type) {
      case 'ready':
        void this.refreshLimits();
        return this.emit();
      case 'send':
        this.setPrefs(m.prefs);
        if (!m.text.trim()) return;
        if (this.orch.running) {
          this.queue.push({ text: m.text, prefs: m.prefs });
          return this.scheduleEmit();
        }
        return this.orch.send(m.text, m.prefs);
      case 'stop':
        this.queue = [];
        return this.orch.stop();
      case 'prefs':
        return this.setPrefs(m.prefs);
      case 'moreHistory':
        this.historyPages[m.section === 'pinned' || m.section === 'archived' ? m.section : 'recent']++;
        return this.scheduleEmit();
      case 'retrySave':
        if (m.id === this.orch.conversation.id) await this.store.retry(this.orch.conversation);
        return;
      case 'newChat':
        return this.newChat();
      case 'openChat': {
        const conv = await this.store.load(m.id);
        if (!conv) return void vscode.window.showWarningMessage(t().host.chatNotFound);
        if (phone && this.store.blocked(conv)) return this.telegram.historyBusy();
        this.queue = [];
        this.orch.load(conv, !!this.store.blocked(conv));
        return this.store.setLast(conv.id);
      }
      case 'review':
        return this.orch.review(m.id, this.prefs);
      case 'fix':
        return this.orch.fix(m.id, this.prefs);
      case 'rerun':
        return this.orch.rerun(m.id, this.prefs, m.stronger);
      case 'debate':
        return this.orch.debate(m.round, this.prefs);
      case 'continueTeam':
        return this.orch.continueTeam(m.id, this.prefs);
      case 'unqueue':
        this.queue.splice(m.index, 1);
        return this.scheduleEmit();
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

  private scheduleEmit(): void {
    this.updateStatusItem();
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = undefined;
      this.emit();
    }, 50);
  }

  private emit(): void {
    const msg: ToWebview = { type: 'state', state: this.viewState(true) };
    for (const w of this.webviews) {
      const historyFocus = this.search.target(w, this.orch.conversation.id);
      void w.postMessage(historyFocus ? { ...msg, state: { ...msg.state, historyFocus } } : msg);
    }
    this.telegram.notify();
  }

  private viewState(desktop = false): ViewState {
    const busy = this.orch.busyAgents();
    const page = desktop ? this.store.page(this.historyPages) : { history: this.store.list().slice(0, 100) };
    return {
      conversation: this.orch.conversation,
      historyBlock: desktop ? this.store.blocked(this.orch.conversation) : undefined,
      historyProblem: desktop && this.store.shared?.problem,
      externalHistory: !desktop && !!this.store.blocked(this.orch.conversation),
      ...page,
      ...(desktop && this.orch.running && { historyRunning: [this.orch.conversation.id] }),
      saveStatus: desktop ? this.store.saveStatus(this.orch.conversation.id) : undefined,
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
      running: this.orch.running,
      queue: this.queue.map((q) => q.text),
      prefs: this.prefs,
      workspace: vscode.workspace.workspaceFolders?.[0]?.name,
      trusted: vscode.workspace.isTrusted,
      locale: locale(),
      telegram: this.telegram.view(),
    };
  }

  // ---------- State ----------

  private onSettled(conv: Conversation): void {
    if (this.store.shared) void this.store.save(conv, conv === this.orch.conversation).then(() => this.scheduleEmit());
    clearTimeout(this.saveTimer);
    if (!this.store.shared) this.saveTimer = setTimeout(() => void this.store.save(conv).then(() => this.scheduleEmit()), 300);
    if (!this.orch.running && this.queue.length) {
      const next = this.queue.shift()!;
      void this.orch.send(next.text, next.prefs);
    }
  }

  private setPrefs(p: Prefs): void {
    this.prefs = p;
    void this.context.globalState.update('harness.prefs', p);
    // Other views (a second panel, Telegram) follow the change.
    this.scheduleEmit();
  }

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
    // VS Code restarts the host on a first-root change. Keep in-flight jobs on their original root.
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
    const busy = [...this.orch.busyAgents()].map((a) => AGENT_LABELS[a]);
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
      viewColumn: this.panel?.active ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
    });
  }

  private closing?: Promise<void>;

  shutdown(): Promise<void> {
    return this.closing ??= (async () => {
      this.queue = [];
      this.orch.stop();
      await this.store.save(this.orch.conversation);
      await this.store.finish(this.orch.conversation.id);
      this.search.dispose();
      this.store.dispose();
    })();
  }

  dispose(): void {
    void this.shutdown();
    clearTimeout(this.emitTimer);
    clearTimeout(this.saveTimer);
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
