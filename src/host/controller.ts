import { geminiVariant } from '../core/geminiModels';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join } from 'node:path';
import * as vscode from 'vscode';
import { imagePreview, onAgentsHost, promptPath, saveAttachment } from '../core/attach';
import { IMAGE_FILE } from '../core/paths';
import { ClaudeAdapter } from '../core/agents/claude';
import { agentName, applyLookChange, type LookChange, type LookOwner, type Looks } from '../core/appearance';
import { CodexAdapter } from '../core/agents/codex';
import { GeminiAdapter } from '../core/agents/gemini';
import { Orchestrator, newConversation } from '../core/orchestrator';
import { readPanelMemory } from '../core/restore';
import type { Logger } from '../core/proc';
import { Router, type RouterConfig } from '../core/router';
import {
  AGENT_IDS,
  type AgentAdapter,
  type AgentId,
  type AgentLimits,
  type AgentStatus,
  type Autonomy,
  type Conversation,
  type Exhaustion,
  type Prefs,
  type ViewState,
} from '../core/types';
import { locale, resolveLocale, setLocale, t } from '../i18n';
import type { ToHost, ToWebview } from '../protocol';
import { LookStore } from './looks';
import { ConversationStore } from './store';
import { renderHtml } from './html';
import { TelegramService } from './telegram/service';

const DEFAULT_PREFS: Prefs = { mode: 'auto', profile: 'balanced', autonomy: 'auto', autopilot: true };
/** Messages that start CLI runs; ignored in Restricted Mode. */
const RUNS_AGENTS = new Set<ToHost['type']>(['send', 'review', 'fix', 'rerun', 'debate', 'continueTeam']);
/** Quotas go stale when the CLIs are also used outside Harness, so they are re-read now and then (no model calls). */
const LIMITS_POLL_MS = 5 * 60_000;
const LIMITS_MIN_GAP_MS = 60_000;
/** Whose look a webview message may change: an agent or the user. */
const isLookOwner = (x: unknown): x is LookOwner => x === 'user' || AGENT_IDS.includes(x as AgentId);
/** Pictures an agent's avatar can be. */
const AVATAR_TYPES = ['png', 'jpg', 'jpeg', 'gif', 'webp'];

export class Controller implements vscode.Disposable {
  private readonly adapters: Record<AgentId, AgentAdapter>;
  private readonly orch: Orchestrator;
  private readonly store: ConversationStore;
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
  /** The CEO's names, colors and pictures for the agents; `avatar` is a file name in `avatarDir`. */
  private readonly looks: LookStore;
  private readonly avatarDir: vscode.Uri;
  private emitTimer?: NodeJS.Timeout;
  private saveTimer?: NodeJS.Timeout;
  /** The settled chat waiting for `saveTimer`. */
  private pendingSave?: Conversation;
  /** Loading the chat the window was last on; a restored panel waits for it before picking its own. */
  private lastLoaded?: Promise<void>;
  private closing?: Promise<void>;
  /** Webviews restored with a chat that no longer exists: their draft was written for it. */
  private readonly chatMissing = new Set<vscode.Webview>();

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
    const router = new Router(() => this.routerConfig(), this.adapters, () => scratch, () => this.modelChoices('gemini'));

    this.store = new ConversationStore(context);
    this.limits = context.globalState.get('harness.limits', {});
    this.prefs = { ...DEFAULT_PREFS, ...context.globalState.get<Partial<Prefs>>('harness.prefs', {}) };
    this.avatarDir = vscode.Uri.joinPath(context.globalStorageUri, 'avatars');
    // Shared by every window; another window's change re-renders this one.
    this.looks = new LookStore(context.globalStorageUri.fsPath, context.globalState.get<Looks>('harness.looks'), () => this.emit());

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
      onRunStart: () => void this.store.save(this.orch.conversation).then(() => this.scheduleEmit()),
      maxIterations: () => vscode.workspace.getConfiguration('harness').get<number>('team.maxIterations', 5),
      maxHandoffs: () => vscode.workspace.getConfiguration('harness').get<number>('team.maxHandoffs', 6),
      discussionAutonomy: () => this.discussionAutonomy(),
      hasQueued: () => this.queue.length > 0,
    });

    // Telegram answers /status from the phone: keep the quota fresh while it is on, too.
    this.telegram = new TelegramService(context, logger, { state: () => this.viewState(), post: (m) => this.handle(m) }, () => this.scheduleEmit());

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
      if (last) this.orch.load(last);
    })());
  }

  /** Models the CEO can pin: the CLI's list plus whatever the tier table names. */
  private modelChoices(id: AgentId): string[] {
    const table = this.routerConfig().models[id] ?? {};
    const configured = Object.values(table).map((c) => c?.model).filter((m): m is string => !!m);
    const live = this.cliModels[id] ?? [];
    if (id === 'gemini' && live.length) return [...new Set([...live, ...configured.filter((m) => !geminiVariant(m))])];
    return [...new Set([...live, ...configured])];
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

  attach(webview: vscode.Webview, chatMissing = false): vscode.Disposable {
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist'), this.avatarDir] };
    webview.html = renderHtml(webview, this.context.extensionUri, locale());
    this.webviews.add(webview);
    if (chatMissing) this.chatMissing.add(webview);
    const sub = webview.onDidReceiveMessage((m: ToHost) =>
      (m.type === 'dropChatMissing' ? this.dropChatMissing(webview) : m.type === 'attach' ? this.attachFiles(webview, m) : m.type === 'preview' ? this.previews(webview, m.paths) : this.handle(m)).catch((e) =>
        this.log.error(`handler: ${String(e)}`),
      ),
    );
    return new vscode.Disposable(() => {
      sub.dispose();
      this.webviews.delete(webview);
      this.chatMissing.delete(webview);
    });
  }

  private async dropChatMissing(webview: vscode.Webview): Promise<void> {
    if (this.chatMissing.delete(webview)) this.scheduleEmit();
  }

  openInEditor(): void {
    if (this.panel) return this.panel.reveal();
    this.adoptPanel(vscode.window.createWebviewPanel('harness.panel', 'AI Team', vscode.ViewColumn.Beside, { retainContextWhenHidden: true }))();
  }

  /**
   * VS Code reopens the editor panel after a window reload, in its old place, with the state its webview saved.
   * The panel gets its webview only once it is on the right chat, so the first thing it shows is that chat.
   */
  async restorePanel(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
    // One panel for now: a second one (two restored at once) closes.
    if (this.panel) return panel.dispose();
    const connect = this.adoptPanel(panel);
    const memory = readPanelMemory(state);
    await this.loadLast();
    let missing = false;
    // A run started meanwhile (from the sidebar, Telegram) keeps its chat.
    const id = memory.conversationId;
    if (!this.orch.running && id !== this.orch.conversation.id) {
      // A chat that looked empty may have been saved already: its first run started just before the reload.
      const conv = id ? await this.store.load(id) : undefined;
      // Closed while waiting (for the last chat or this one): the chat on screen (the sidebar's) stays as it is.
      if (this.panel !== panel) return;
      if (conv) {
        if (!this.orch.running) {
          this.queue = [];
          this.orch.load(conv);
          await this.store.setLast(conv.id);
        }
      } else if (memory.newChat) {
        // Never saved: an unsent new chat comes back empty, with its draft.
        if (!this.orch.running && this.orch.conversation.messages.length) {
          this.queue = [];
          this.orch.load(newConversation());
          await this.store.setLast(undefined);
        }
      } else if (id) {
        missing = true;
      }
    }
    connect(missing);
  }

  /** Takes `panel` as the editor panel; the returned function gives it its webview (unless it was closed by then). */
  private adoptPanel(panel: vscode.WebviewPanel): (chatMissing?: boolean) => void {
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'icon.svg');
    let detach: vscode.Disposable | undefined;
    let closed = false;
    panel.onDidDispose(() => {
      closed = true;
      detach?.dispose();
      if (this.panel === panel) this.panel = undefined;
    });
    return (chatMissing = false) => {
      if (!closed) detach = this.attach(panel.webview, chatMissing);
    };
  }

  newChat(): void {
    if (this.orch.running) this.orch.stop();
    this.queue = [];
    this.orch.load(newConversation());
    void this.store.setLast(undefined);
  }

  /** Messages from the webview, and the same from Telegram. */
  private async handle(m: ToHost): Promise<void> {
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
      case 'newChat':
        return this.newChat();
      case 'openChat': {
        // Already on screen: reloading its saved copy would stop the run and drop what streamed since.
        if (m.id === this.orch.conversation.id) return;
        const conv = await this.store.load(m.id);
        if (!conv) return void vscode.window.showWarningMessage(t().host.chatNotFound);
        this.queue = [];
        this.orch.load(conv);
        return this.store.setLast(conv.id);
      }
      case 'deleteChat':
        await this.store.remove(m.id);
        if (this.orch.conversation.id === m.id) this.newChat();
        return this.scheduleEmit();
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
        return this.openLink(m.url);
      case 'copy':
        return vscode.env.clipboard.writeText(m.text);
      case 'discussionAutonomy': {
        // Write where the value comes from: a workspace value would hide a change to the user settings.
        const cfg = vscode.workspace.getConfiguration('harness');
        const where = cfg.inspect('brainstorm.autonomy')?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
        return cfg.update('brainstorm.autonomy', m.autonomy, where);
      }
      case 'look':
        return this.setLook(m.agent, m.change);
      case 'pickAvatar':
        return this.pickAvatar(m.agent);
      case 'resetLook':
        return this.resetLook(m.agent, m.part);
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

  /** Files dropped or pasted into the composer. Only the view that asked gets the paths: it puts them into its draft. */
  private async attachFiles(webview: vscode.Webview, m: Extract<ToHost, { type: 'attach' }>): Promise<void> {
    const cwd = this.cwd();
    const paths = new Set<string>();
    for (const u of vscode.workspace.isTrusted ? m.uris : []) {
      try {
        const uri = vscode.Uri.parse(u, true);
        if (onAgentsHost(uri.scheme, !!vscode.env.remoteName)) paths.add(promptPath(uri.fsPath, cwd));
      } catch {
        /* not a URI */
      }
    }
    for (const f of vscode.workspace.isTrusted ? m.files : []) {
      let file: string | undefined;
      try {
        file = saveAttachment(cwd, f.name, Buffer.from(f.data, 'base64'));
      } catch (e) {
        // A project that can't be written to: the other files and the answer below still go out.
        this.log.error(`attachment ${f.name}: ${String(e)}`);
      }
      if (file) paths.add(promptPath(file, cwd));
      else void vscode.window.showWarningMessage(t().host.attachSkipped(f.name));
    }
    // Always answer, even with nothing: the view holds its message back until its attachments have settled.
    const msg: ToWebview = { type: 'attached', paths: [...paths] };
    void webview.postMessage(msg);
  }

  /** Pictures for the view that asked. Every path gets an answer, so the view stops waiting for the ones without a picture. */
  private async previews(webview: vscode.Webview, paths: string[]): Promise<void> {
    const cwd = this.cwd();
    const items = paths.map((path) => ({ path, data: (vscode.workspace.isTrusted && imagePreview(path, cwd)) || '' }));
    const msg: ToWebview = { type: 'previews', items };
    void webview.postMessage(msg);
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
    for (const w of this.webviews) {
      const msg: ToWebview = { type: 'state', state: { ...this.viewState(w), looks: this.lookViews(w) } };
      void w.postMessage(msg);
    }
    this.telegram.notify();
  }

  // ---------- Agents' looks ----------

  /** Looks as a webview gets them: picture file names become URIs it may load. */
  private lookViews(w: vscode.Webview): Looks {
    return Object.fromEntries(
      Object.entries(this.looks.looks).map(([id, look]) => [
        id,
        look?.avatar ? { ...look, avatar: w.asWebviewUri(vscode.Uri.joinPath(this.avatarDir, look.avatar)).toString() } : look,
      ]),
    );
  }

  /** One change to a name, other names or color, applied to the latest look; what isn't a usable @name is dropped. */
  private async setLook(agent: LookOwner, change: LookChange): Promise<void> {
    if (!isLookOwner(agent)) return;
    await this.looks.update(agent, (look, all) => applyLookChange(agent, look, change ?? {}, all));
    this.emit();
  }

  /** The CEO picks a picture; Harness keeps its own copy, so moving or deleting the original changes nothing. */
  private async pickAvatar(agent: LookOwner): Promise<void> {
    if (!isLookOwner(agent)) return;
    const [file] = (await vscode.window.showOpenDialog({ canSelectMany: false, filters: { [t().looks.pictures]: AVATAR_TYPES } })) ?? [];
    const ext = file ? extname(file.fsPath).toLowerCase() : '';
    if (!file || !AVATAR_TYPES.includes(ext.slice(1))) return;
    const name = `${agent}-${Date.now()}${ext}`;
    await vscode.workspace.fs.createDirectory(this.avatarDir);
    await vscode.workspace.fs.copy(file, vscode.Uri.joinPath(this.avatarDir, name), { overwrite: true });
    let old: string | undefined;
    await this.looks.update(agent, (look) => {
      old = look.avatar;
      return { ...look, avatar: name };
    });
    await this.removeAvatar(old);
    this.emit();
  }

  /** Back to the CLI's name and look, or only drop the picture. */
  private async resetLook(agent: LookOwner, part?: 'avatar'): Promise<void> {
    if (!isLookOwner(agent)) return;
    let old: string | undefined;
    await this.looks.update(agent, ({ avatar, ...rest }) => {
      old = avatar;
      return part === 'avatar' ? rest : {};
    });
    await this.removeAvatar(old);
    this.emit();
  }

  private async removeAvatar(name: string | undefined): Promise<void> {
    if (!name) return;
    await vscode.workspace.fs.delete(vscode.Uri.joinPath(this.avatarDir, basename(name))).then(undefined, () => undefined);
  }

  /** The state for `webview` (a panel may carry a note of its own), or the shared one (Telegram). */
  private viewState(webview?: vscode.Webview): ViewState {
    const busy = this.orch.busyAgents();
    return {
      ...(webview && this.chatMissing.has(webview) ? { chatMissing: true } : {}),
      conversation: this.orch.conversation,
      history: this.store.list(),
      agents: AGENT_IDS.map((id) => ({
        id,
        label: agentName(id),
        installed: !!this.statuses[id]?.installed,
        enabled: this.isEnabled(id),
        version: this.statuses[id]?.version,
        error: this.statuses[id]?.error,
        limits: this.limits[id],
        busy: busy.has(id),
        models: this.modelChoices(id),
        efforts: this.adapters[id].modelEfforts?.(),
      })),
      running: this.orch.running,
      queue: this.queue.map((q) => q.text),
      prefs: this.prefs,
      workspace: vscode.workspace.workspaceFolders?.[0]?.name,
      trusted: vscode.workspace.isTrusted,
      locale: locale(),
      telegram: this.telegram.view(),
      discussionAutonomy: this.discussionAutonomy(),
    };
  }

  private discussionAutonomy(): Autonomy {
    const v = vscode.workspace.getConfiguration('harness').get<string>('brainstorm.autonomy', 'readonly');
    return v === 'auto' || v === 'full' ? v : 'readonly';
  }

  // ---------- State ----------

  private onSettled(conv: Conversation): void {
    // Runs stopped by shutdown() settle afterwards: it has written them already, and nothing new may start.
    if (this.closing) return;
    clearTimeout(this.saveTimer);
    this.pendingSave = conv;
    this.saveTimer = setTimeout(() => void this.flushSave().then(() => this.scheduleEmit()), 300);
    if (!this.orch.running && this.queue.length) {
      const next = this.queue.shift()!;
      void this.orch.send(next.text, next.prefs);
    }
  }

  /** Writes the settled chat now. It is the one the window reopens with only if the CEO is still on it. */
  private flushSave(): Promise<void> {
    clearTimeout(this.saveTimer);
    const conv = this.pendingSave;
    this.pendingSave = undefined;
    return conv ? this.store.save(conv, conv === this.orch.conversation) : Promise.resolve();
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
    const busy = [...this.orch.busyAgents()].map(agentName);
    this.statusItem.text = busy.length ? `$(sync~spin) ${busy.join(', ')}` : '$(organization) AI Team';
    this.statusItem.tooltip = busy.length ? t().host.statusBusy : t().host.statusIdle;
  }

  /** A web address opens in the browser; a markdown link to a file (`[plan](docs/plan.md#L12)`) opens in the editor. */
  private async openLink(url: string): Promise<void> {
    if (/^https?:\/\//i.test(url)) return void (await vscode.env.openExternal(vscode.Uri.parse(url)));
    // Other schemes (mailto:, command:, …) open nothing; `C:/…` is a Windows path, not a scheme.
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) && !/^[a-z]:[\\/]/i.test(url)) return;
    const [path, anchor = ''] = url.split('#');
    if (!path) return; // a heading in the same message
    let file = path;
    try {
      file = decodeURIComponent(path); // markdown-it percent-encodes spaces and non-ASCII names
    } catch {
      // a stray % stays as written
    }
    const line = /^L(\d+)/.exec(anchor)?.[1];
    return this.openFile(line ? `${file}:${line}` : file);
  }

  private async openFile(ref: string): Promise<void> {
    // path, path:line, path:line:col, path:line-line (a range opens at its first line)
    const m = /^(.*?)(?::(\d+)(?:-\d+)?(?::(\d+))?)?$/.exec(ref.trim());
    const file = m?.[1] ?? ref;
    const line = m?.[2] ? Math.max(0, Number(m[2]) - 1) : undefined;
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    // Without a folder open, agents work in the home folder, and that is what attachments are saved and named against.
    let uri: vscode.Uri | undefined = isAbsolute(file) ? vscode.Uri.file(file) : root ? vscode.Uri.joinPath(root, file) : vscode.Uri.file(join(this.cwd(), file));
    if (uri && !(await exists(uri))) uri = undefined;
    if (!uri && !isAbsolute(file)) {
      const found = await vscode.workspace.findFiles(`**/${file.replace(/^\.?\//, '')}`, '**/node_modules/**', 1);
      uri = found[0];
    }
    if (!uri) return void vscode.window.showWarningMessage(t().host.fileNotFound(file));
    // A picture opens in the image viewer: the text editor only says the file is binary.
    if (IMAGE_FILE.test(file)) return void (await vscode.commands.executeCommand('vscode.open', uri));
    const selection = line !== undefined ? new vscode.Range(line, 0, line, 0) : undefined;
    await vscode.window.showTextDocument(uri, {
      preview: true,
      selection,
      viewColumn: this.panel?.active ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
    });
  }

  /**
   * Stops the agents and writes what is unsaved, once: `deactivate()` waits for it, and disposing (VS Code disposes
   * the subscriptions after `deactivate()`) gets the same promise instead of writing again.
   */
  shutdown(): Promise<void> {
    return (this.closing ??= (async () => {
      this.queue = [];
      this.orch.stop();
      clearTimeout(this.saveTimer);
      const pending = this.pendingSave;
      this.pendingSave = undefined;
      // A chat left a moment ago still waits for its write; the one on screen is written last and reopens next time.
      if (pending && pending !== this.orch.conversation) await this.store.save(pending, false);
      await this.store.save(this.orch.conversation);
    })());
  }

  dispose(): void {
    void this.shutdown();
    clearTimeout(this.emitTimer);
    clearInterval(this.pollTimer);
    this.looks.dispose();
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
